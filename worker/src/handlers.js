// ============================================================
// CricTracker v2 — D1 API Handlers
// Atomic SQLite transactions, append-only payment ledger,
// 3-state Unpaid -> Claimed -> Verified workflow.
// ============================================================

import {
  verifyCredentials,
  issueOrganizerToken,
  verifyOrganizerToken,
  extractRequestToken,
  isOrganizerAuthorized,
  isMatchWriteAuthorized,
  isBackupAuthorized
} from './auth.js';
import {
  round2,
  normalizeSplitMode,
  computeEqualPerPlayer,
  computeSharedAmount,
  derivePlayerPaymentState,
  deriveMatchSummary
} from './ledger.js';

const MAX_NAME_LEN = 100;
const MAX_FIELD_LEN = 200;
const MAX_NOTE_LEN = 160;
const BULK_MAX = 50;

function sanitizeText(val, maxLen) {
  if (val === null || val === undefined) return '';
  let s = String(val).trim();
  if (maxLen && s.length > maxLen) s = s.slice(0, maxLen);
  return s;
}

function nowISO() {
  return new Date().toISOString();
}

function generateId() {
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  const rand = Array.from(bytes, b => b.toString(36).padStart(2, '0')).join('').slice(0, 8);
  return Date.now().toString(36) + rand;
}

function generateWriteToken() {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
}

async function getMatchRow(db, matchId) {
  return db.prepare('SELECT * FROM matches WHERE id = ?').bind(matchId).first();
}

async function getOrCreatePlayer(db, name) {
  const clean = sanitizeText(name, MAX_NAME_LEN);
  const lower = clean.toLowerCase();
  const existing = await db.prepare('SELECT id, name FROM players WHERE name_lower = ?').bind(lower).first();
  if (existing) return existing;
  const id = generateId();
  await db.prepare(
    'INSERT INTO players (id, name, name_lower, cricheroes_profile_id, created_at) VALUES (?, ?, ?, ?, ?)'
  ).bind(id, clean, lower, '', nowISO()).run();
  return { id, name: clean };
}

async function loadMatchDetail(db, matchId) {
  const matchRow = await getMatchRow(db, matchId);
  if (!matchRow) return null;

  const mpRes = await db.prepare(`
    SELECT mp.player_id, mp.amount_owed, mp.is_fixed, mp.created_at, p.name
    FROM match_players mp
    JOIN players p ON p.id = mp.player_id
    WHERE mp.match_id = ?
    ORDER BY p.name COLLATE NOCASE ASC
  `).bind(matchId).all();

  const evRes = await db.prepare(`
    SELECT id, match_id, player_id, event_type, amount, actor, note, created_at
    FROM payment_events
    WHERE match_id = ?
    ORDER BY created_at ASC, rowid ASC
  `).bind(matchId).all();

  const eventsByPlayer = new Map();
  for (const ev of evRes.results || []) {
    if (!eventsByPlayer.has(ev.player_id)) eventsByPlayer.set(ev.player_id, []);
    eventsByPlayer.get(ev.player_id).push(ev);
  }

  const totalCost = round2(matchRow.total_cost);
  const players = (mpRes.results || []).map(row => {
    const state = derivePlayerPaymentState(row.amount_owed, eventsByPlayer.get(row.player_id), totalCost);
    return {
      name: row.name,
      playerId: row.player_id,
      fixed: !!row.is_fixed,
      ...state
    };
  });

  const summary = deriveMatchSummary(totalCost, players);

  // Keep matches.status synchronized with derived state
  if (matchRow.status !== summary.status) {
    await db.prepare('UPDATE matches SET status = ? WHERE id = ?').bind(summary.status, matchId).run();
  }

  return {
    matchId: matchRow.id,
    date: matchRow.date,
    cricheroes: matchRow.cricheroes_url || '',
    totalCost,
    perPlayerCost: round2(matchRow.per_player_cost),
    payTo: matchRow.pay_to,
    payToUPI: matchRow.pay_to_upi || '',
    status: summary.status,
    requiresWriteToken: true,
    splitMode: normalizeSplitMode(matchRow.split_mode),
    accentColor: matchRow.accent_color || '',
    players,
    playerCount: summary.playerCount,
    paidCount: summary.paidCount,
    claimedCount: summary.claimedCount,
    partialCount: summary.partialCount,
    unpaidCount: summary.unpaidCount,
    paidAmount: summary.paidAmount,
    verifiedAmount: summary.verifiedAmount,
    claimedAmount: summary.claimedAmount,
    dueAmount: summary.dueAmount,
    creditAmount: summary.creditAmount
  };
}

async function getSplitRows(db, matchId) {
  const res = await db.prepare('SELECT player_id, amount_owed, is_fixed FROM match_players WHERE match_id = ?').bind(matchId).all();
  return res.results || [];
}

async function recomputeEqualSplit(db, matchId, totalCost) {
  const rows = await getSplitRows(db, matchId);
  const perPlayer = computeSharedAmount(totalCost, rows);

  const stmts = [
    db.prepare('UPDATE matches SET total_cost = ?, per_player_cost = ?, split_mode = ? WHERE id = ?')
      .bind(totalCost, perPlayer, 'equal', matchId)
  ];
  if (rows.length > 0) {
    stmts.push(
      db.prepare('UPDATE match_players SET amount_owed = ? WHERE match_id = ? AND is_fixed = 0')
        .bind(perPlayer, matchId)
    );
  }
  await db.batch(stmts);
  return { perPlayerCost: perPlayer, playerCount: rows.length };
}

async function findMatchPlayer(db, matchId, playerName, playerId) {
  if (playerId) {
    return db.prepare(`
      SELECT mp.player_id, mp.amount_owed, p.name
      FROM match_players mp
      JOIN players p ON p.id = mp.player_id
      WHERE mp.match_id = ? AND mp.player_id = ?
    `).bind(matchId, playerId).first();
  }
  const lower = sanitizeText(playerName, MAX_NAME_LEN).toLowerCase();
  if (!lower) return null;
  return db.prepare(`
    SELECT mp.player_id, mp.amount_owed, p.name
    FROM match_players mp
    JOIN players p ON p.id = mp.player_id
    WHERE mp.match_id = ? AND p.name_lower = ?
  `).bind(matchId, lower).first();
}

async function getPlayerEventsForMatch(db, matchId, playerId) {
  const res = await db.prepare(`
    SELECT id, match_id, player_id, event_type, amount, actor, note, created_at
    FROM payment_events
    WHERE match_id = ? AND player_id = ?
    ORDER BY created_at ASC, rowid ASC
  `).bind(matchId, playerId).all();
  return res.results || [];
}

// --- Read Handlers ---

export async function handleGetMatches(db) {
  const [matchesRes, mpRes, evRes] = await db.batch([
    db.prepare('SELECT * FROM matches ORDER BY date DESC, created_at DESC'),
    db.prepare('SELECT match_id, player_id, amount_owed, is_fixed FROM match_players'),
    db.prepare('SELECT match_id, player_id, event_type, amount, note, created_at FROM payment_events ORDER BY created_at ASC, rowid ASC')
  ]);

  const playersByMatch = new Map();
  for (const row of mpRes.results || []) {
    if (!playersByMatch.has(row.match_id)) playersByMatch.set(row.match_id, []);
    playersByMatch.get(row.match_id).push(row);
  }

  const eventsByKey = new Map();
  for (const ev of evRes.results || []) {
    const key = `${ev.match_id}::${ev.player_id}`;
    if (!eventsByKey.has(key)) eventsByKey.set(key, []);
    eventsByKey.get(key).push(ev);
  }

  const matches = (matchesRes.results || []).map(row => {
    const totalCost = round2(row.total_cost);
    const mpRows = playersByMatch.get(row.id) || [];
    const states = mpRows.map(mp =>
      derivePlayerPaymentState(mp.amount_owed, eventsByKey.get(`${row.id}::${mp.player_id}`), totalCost)
    );
    const summary = deriveMatchSummary(totalCost, states);

    return {
      matchId: row.id,
      date: row.date,
      cricheroes: row.cricheroes_url || '',
      totalCost,
      perPlayerCost: round2(row.per_player_cost),
      playerCount: summary.playerCount,
      fixedCount: mpRows.filter(mp => mp.is_fixed).length,
      payTo: row.pay_to,
      payToUPI: row.pay_to_upi || '',
      status: summary.status,
      paidCount: summary.paidCount,
      claimedCount: summary.claimedCount,
      partialCount: summary.partialCount,
      unpaidCount: summary.unpaidCount,
      paidAmount: summary.paidAmount,
      verifiedAmount: summary.verifiedAmount,
      claimedAmount: summary.claimedAmount,
      dueAmount: summary.dueAmount,
      splitMode: normalizeSplitMode(row.split_mode),
      accentColor: row.accent_color || ''
    };
  });

  return { matches, apiVersion: 2 };
}

export async function handleGetMatch(db, matchId) {
  if (!matchId) return { error: 'Missing matchId' };
  const match = await loadMatchDetail(db, matchId);
  if (!match) return { error: 'Match not found' };
  return { match, apiVersion: 2 };
}

export async function handleGetPlayers(db) {
  const [playersRes, mpRes, evRes] = await db.batch([
    db.prepare('SELECT id, name FROM players'),
    db.prepare(`
      SELECT mp.match_id, mp.player_id, mp.amount_owed, m.total_cost
      FROM match_players mp
      JOIN matches m ON m.id = mp.match_id
    `),
    db.prepare('SELECT match_id, player_id, event_type, amount, note, created_at FROM payment_events ORDER BY created_at ASC, rowid ASC')
  ]);

  const roster = new Map();
  for (const p of playersRes.results || []) {
    roster.set(p.id, {
      playerId: p.id,
      name: p.name,
      matches: 0,
      totalOwed: 0,
      totalPaid: 0,
      outstanding: 0,
      claimedTotal: 0,
      creditTotal: 0
    });
  }

  const eventsByKey = new Map();
  for (const ev of evRes.results || []) {
    const key = `${ev.match_id}::${ev.player_id}`;
    if (!eventsByKey.has(key)) eventsByKey.set(key, []);
    eventsByKey.get(key).push(ev);
  }

  for (const mp of mpRes.results || []) {
    const rec = roster.get(mp.player_id);
    if (!rec) continue;
    const state = derivePlayerPaymentState(mp.amount_owed, eventsByKey.get(`${mp.match_id}::${mp.player_id}`), mp.total_cost);
    rec.matches += 1;
    rec.totalOwed = round2(rec.totalOwed + state.amountOwed);
    rec.totalPaid = round2(rec.totalPaid + state.verifiedPaid);
    rec.outstanding = round2(rec.outstanding + state.due);
    if (state.paymentStatus === 'claimed') rec.claimedTotal = round2(rec.claimedTotal + Math.min(state.claimedAmount, state.due));
    rec.creditTotal = round2(rec.creditTotal + state.credit);
  }

  const players = Array.from(roster.values()).sort(
    (a, b) => b.matches - a.matches || a.name.localeCompare(b.name)
  );

  return { players, apiVersion: 2 };
}

export async function handleGetPlayerHistory(db, playerId) {
  if (!playerId) return { error: 'Missing player ID' };
  const player = await db.prepare('SELECT id, name FROM players WHERE id = ?').bind(playerId).first();
  if (!player) return { error: 'Player not found' };

  const [mpRes, evRes] = await db.batch([
    db.prepare(`
      SELECT mp.match_id, mp.amount_owed, m.date, m.pay_to, m.total_cost
      FROM match_players mp
      JOIN matches m ON m.id = mp.match_id
      WHERE mp.player_id = ?
      ORDER BY m.date DESC, m.created_at DESC
    `).bind(playerId),
    db.prepare(`
      SELECT match_id, player_id, event_type, amount, note, created_at
      FROM payment_events
      WHERE player_id = ?
      ORDER BY created_at ASC, rowid ASC
    `).bind(playerId)
  ]);

  const eventsByMatch = new Map();
  for (const ev of evRes.results || []) {
    if (!eventsByMatch.has(ev.match_id)) eventsByMatch.set(ev.match_id, []);
    eventsByMatch.get(ev.match_id).push(ev);
  }

  const history = (mpRes.results || []).map(row => {
    const state = derivePlayerPaymentState(row.amount_owed, eventsByMatch.get(row.match_id), row.total_cost);
    return {
      matchId: row.match_id,
      date: row.date || '',
      payTo: row.pay_to || '',
      amount: state.amountOwed,
      verifiedPaid: state.verifiedPaid,
      due: state.due,
      credit: state.credit,
      paymentStatus: state.paymentStatus,
      claimedAmount: state.claimedAmount,
      claimNote: state.claimNote,
      rejected: state.rejected,
      paid: state.paid,
      paidTimestamp: state.paidTimestamp
    };
  });

  return { playerId: player.id, name: player.name, history, apiVersion: 2 };
}

export async function handleExportBackup(db, key, token, env) {
  const allowed = isBackupAuthorized(key, env) || await isOrganizerAuthorized(token, env);
  if (!allowed) return { error: 'Backup authorization required', _status: 401 };

  const [matchesRes, playersRes, mpRes, evRes] = await db.batch([
    db.prepare('SELECT * FROM matches ORDER BY date DESC, created_at DESC'),
    db.prepare('SELECT * FROM players ORDER BY name COLLATE NOCASE ASC'),
    db.prepare(`
      SELECT mp.match_id, mp.player_id, p.name AS player_name, mp.amount_owed, mp.is_fixed, mp.created_at, m.total_cost
      FROM match_players mp
      JOIN players p ON p.id = mp.player_id
      JOIN matches m ON m.id = mp.match_id
      ORDER BY mp.match_id ASC, p.name COLLATE NOCASE ASC
    `),
    db.prepare(`
      SELECT pe.*, p.name AS player_name
      FROM payment_events pe
      JOIN players p ON p.id = pe.player_id
      ORDER BY pe.created_at ASC, pe.rowid ASC
    `)
  ]);

  const eventsByKey = new Map();
  for (const ev of evRes.results || []) {
    const k = `${ev.match_id}::${ev.player_id}`;
    if (!eventsByKey.has(k)) eventsByKey.set(k, []);
    eventsByKey.get(k).push(ev);
  }

  const flatPayments = (mpRes.results || []).map(row => {
    const state = derivePlayerPaymentState(row.amount_owed, eventsByKey.get(`${row.match_id}::${row.player_id}`), row.total_cost);
    return {
      matchId: row.match_id,
      playerId: row.player_id,
      playerName: row.player_name,
      amountOwed: state.amountOwed,
      fixed: !!row.is_fixed,
      verifiedPaid: state.verifiedPaid,
      due: state.due,
      paymentStatus: state.paymentStatus,
      claimedAmount: state.paymentStatus === 'claimed' ? Math.min(state.claimedAmount, state.due) : 0,
      paid: state.paid,
      paidTimestamp: state.paidTimestamp,
      claimNote: state.claimNote
    };
  });

  return {
    exportedAt: nowISO(),
    apiVersion: 2,
    matches: matchesRes.results || [],
    players: playersRes.results || [],
    flatPayments,
    paymentEvents: evRes.results || []
  };
}

// --- Auth Handlers ---

export async function handleAdminLogin(body, env) {
  const check = verifyCredentials(body.username, body.password, env);
  if (!check.ok) return { error: check.error };
  const token = await issueOrganizerToken(check.username, env);
  return { success: true, token, role: 'organizer', apiVersion: 2 };
}

export async function handleValidateAdmin(body, env) {
  const res = await verifyOrganizerToken(body.token, env);
  return { valid: res.valid, apiVersion: 2 };
}

// --- Match Mutation Handlers ---

export async function handleCreateMatch(db, body, request, env) {
  const token = extractRequestToken(body, request);
  if (!(await isOrganizerAuthorized(token, env))) {
    return { error: 'Organizer login required', _status: 401 };
  }

  const date = sanitizeText(body.date, 20) || nowISO().slice(0, 10);
  const payTo = sanitizeText(body.payTo, MAX_FIELD_LEN);
  const payToUPI = sanitizeText(body.payToUPI, MAX_FIELD_LEN);
  const accentColor = sanitizeText(body.accentColor || '', 20);
  if (!payTo) return { error: 'payTo is required' };

  const matchId = generateId();
  const writeToken = generateWriteToken();
  const createdAt = nowISO();

  await db.prepare(`
    INSERT INTO matches (id, date, cricheroes_url, total_cost, per_player_cost, pay_to, pay_to_upi, status, write_token, split_mode, accent_color, created_at)
    VALUES (?, ?, '', 0, 0, ?, ?, 'checkin', ?, 'equal', ?, ?)
  `).bind(matchId, date, payTo, payToUPI, writeToken, accentColor, createdAt).run();

  return { success: true, matchId, writeToken, apiVersion: 2 };
}

export async function handleCheckIn(db, body, request, env) {
  const matchId = sanitizeText(body.matchId, 64);
  const playerName = sanitizeText(body.playerName, MAX_NAME_LEN);
  if (!matchId || !playerName) return { error: 'Missing matchId or playerName' };

  const matchRow = await getMatchRow(db, matchId);
  if (!matchRow) return { error: 'Match not found' };
  if (round2(matchRow.total_cost) > 0 &&
      !(await isMatchWriteAuthorized(extractRequestToken(body, request), matchRow, env))) {
    return { error: 'The cost is already set. Ask the organizer to add players.', _status: 403 };
  }

  const player = await getOrCreatePlayer(db, playerName);
  const existing = await db.prepare(
    'SELECT 1 FROM match_players WHERE match_id = ? AND player_id = ?'
  ).bind(matchId, player.id).first();
  if (existing) return { error: 'Player already checked in' };

  const totalCost = round2(matchRow.total_cost);
  const splitMode = normalizeSplitMode(matchRow.split_mode);

  await db.prepare(
    'INSERT INTO match_players (match_id, player_id, amount_owed, created_at) VALUES (?, ?, 0, ?)'
  ).bind(matchId, player.id, nowISO()).run();

  if (totalCost > 0 && splitMode === 'equal') {
    await recomputeEqualSplit(db, matchId, totalCost);
  }

  const match = await loadMatchDetail(db, matchId);
  const assigned = match.players.reduce((s, p) => round2(s + p.amountOwed), 0);

  return {
    success: true,
    playerName: player.name,
    playerId: player.id,
    playerCount: match.playerCount,
    totalCost: match.totalCost,
    perPlayerCost: match.perPlayerCost,
    splitMode: match.splitMode,
    assigned,
    remaining: round2(match.totalCost - assigned),
    players: match.players,
    match,
    apiVersion: 2
  };
}

export async function handleCheckInBatch(db, body, request, env) {
  const matchId = sanitizeText(body.matchId, 64);
  const rawNames = body.playerNames;
  if (!matchId || !Array.isArray(rawNames) || rawNames.length === 0) {
    return { error: 'Missing matchId or playerNames' };
  }
  if (rawNames.length > BULK_MAX) return { error: `Batch too large (max ${BULK_MAX})` };

  const matchRow = await getMatchRow(db, matchId);
  if (!matchRow) return { error: 'Match not found' };
  if (round2(matchRow.total_cost) > 0 &&
      !(await isMatchWriteAuthorized(extractRequestToken(body, request), matchRow, env))) {
    return { error: 'The cost is already set. Ask the organizer to add players.', _status: 403 };
  }

  const existingRes = await db.prepare(
    'SELECT player_id FROM match_players WHERE match_id = ?'
  ).bind(matchId).all();
  const existingIds = new Set((existingRes.results || []).map(r => r.player_id));

  let added = 0;
  let skipped = 0;
  const ts = nowISO();
  const insertStmts = [];

  for (const raw of rawNames) {
    const clean = sanitizeText(raw, MAX_NAME_LEN);
    if (!clean) continue;
    const player = await getOrCreatePlayer(db, clean);
    if (existingIds.has(player.id)) {
      skipped++;
      continue;
    }
    existingIds.add(player.id);
    insertStmts.push(
      db.prepare('INSERT INTO match_players (match_id, player_id, amount_owed, created_at) VALUES (?, ?, 0, ?)')
        .bind(matchId, player.id, ts)
    );
    added++;
  }

  if (insertStmts.length > 0) {
    await db.batch(insertStmts);
    const totalCost = round2(matchRow.total_cost);
    const splitMode = normalizeSplitMode(matchRow.split_mode);
    if (totalCost > 0 && splitMode === 'equal') {
      await recomputeEqualSplit(db, matchId, totalCost);
    }
  }

  const match = await loadMatchDetail(db, matchId);
  const assigned = match.players.reduce((s, p) => round2(s + p.amountOwed), 0);

  return {
    success: true,
    added,
    skipped,
    splitMode: match.splitMode,
    totalCost: match.totalCost,
    perPlayerCost: match.perPlayerCost,
    playerCount: match.playerCount,
    assigned,
    remaining: round2(match.totalCost - assigned),
    players: match.players,
    match,
    apiVersion: 2
  };
}

export async function handleRemovePlayer(db, body, request, env) {
  const matchId = sanitizeText(body.matchId, 64);
  const playerName = sanitizeText(body.playerName, MAX_NAME_LEN);
  if (!matchId || !playerName) return { error: 'Missing matchId or playerName' };

  const matchRow = await getMatchRow(db, matchId);
  if (!matchRow) return { error: 'Match not found' };

  const token = extractRequestToken(body, request);
  if (!(await isMatchWriteAuthorized(token, matchRow, env))) {
    return { error: 'Invalid or missing write token', _status: 403 };
  }

  const mp = await findMatchPlayer(db, matchId, playerName, body.playerId);
  if (!mp) return { error: 'Player not found in this match' };

  const events = await getPlayerEventsForMatch(db, matchId, mp.player_id);
  const state = derivePlayerPaymentState(mp.amount_owed, events, matchRow.total_cost);
  if (state.verifiedPaid > 0) {
    return { error: 'Player has confirmed payment — reverse payment before removing' };
  }

  await db.batch([
    db.prepare('DELETE FROM payment_events WHERE match_id = ? AND player_id = ?').bind(matchId, mp.player_id),
    db.prepare('DELETE FROM match_players WHERE match_id = ? AND player_id = ?').bind(matchId, mp.player_id)
  ]);

  const totalCost = round2(matchRow.total_cost);
  const splitMode = normalizeSplitMode(matchRow.split_mode);
  if (totalCost > 0 && splitMode === 'equal') {
    await recomputeEqualSplit(db, matchId, totalCost);
  }

  const match = await loadMatchDetail(db, matchId);
  const assigned = match.players.reduce((s, p) => round2(s + p.amountOwed), 0);

  return {
    success: true,
    playerName: mp.name,
    playerCount: match.playerCount,
    totalCost: match.totalCost,
    perPlayerCost: match.perPlayerCost,
    splitMode: match.splitMode,
    assigned,
    remaining: round2(match.totalCost - assigned),
    players: match.players,
    match,
    apiVersion: 2
  };
}

export async function handleLockMatch(db, body, request, env) {
  const matchId = sanitizeText(body.matchId, 64);
  const totalCost = round2(Number(body.totalCost));
  if (!matchId || !totalCost || totalCost <= 0) {
    return { error: 'Missing matchId or invalid totalCost' };
  }

  const matchRow = await getMatchRow(db, matchId);
  if (!matchRow) return { error: 'Match not found' };

  const token = extractRequestToken(body, request);
  if (!(await isMatchWriteAuthorized(token, matchRow, env))) {
    return { error: 'Invalid or missing write token', _status: 403 };
  }

  const rows = await getSplitRows(db, matchId);
  if (rows.length === 0) return { error: 'No players checked in' };

  const splitMode = body.splitMode
    ? normalizeSplitMode(body.splitMode)
    : normalizeSplitMode(matchRow.split_mode);
  const perPlayer = computeEqualPerPlayer(totalCost, rows.length);

  if (splitMode === 'equal') {
    const fixedSum = round2(rows.reduce((s, r) => s + (r.is_fixed ? Number(r.amount_owed) || 0 : 0), 0));
    if (fixedSum > totalCost) {
      return { error: `Adjusted amounts already add up to ₹${fixedSum}. Lower or reset them first.` };
    }
    await recomputeEqualSplit(db, matchId, totalCost);
  } else {
    const currentAssigned = rows.reduce((s, r) => round2(s + (Number(r.amount_owed) || 0)), 0);
    const stmts = [
      db.prepare('UPDATE matches SET total_cost = ?, per_player_cost = ?, split_mode = ? WHERE id = ?')
        .bind(totalCost, perPlayer, 'exact', matchId)
    ];
    if (currentAssigned === 0) {
      stmts.push(
        db.prepare('UPDATE match_players SET amount_owed = ? WHERE match_id = ?')
          .bind(perPlayer, matchId)
      );
    }
    await db.batch(stmts);
  }

  const match = await loadMatchDetail(db, matchId);
  const assigned = match.players.reduce((s, p) => round2(s + p.amountOwed), 0);

  return {
    success: true,
    perPlayerCost: match.perPlayerCost,
    playerCount: match.playerCount,
    totalCost: match.totalCost,
    splitMode: match.splitMode,
    assigned,
    remaining: round2(match.totalCost - assigned),
    players: match.players,
    match,
    apiVersion: 2
  };
}

export async function handleSetPlayerAmount(db, body, request, env) {
  const matchId = sanitizeText(body.matchId, 64);
  const playerName = sanitizeText(body.playerName, MAX_NAME_LEN);
  // amountOwed: null puts the player back on the shared amount
  const reset = body.amountOwed === null;
  const rawAmt = reset ? 0 : Number(body.amountOwed);
  if (!matchId || !playerName) return { error: 'Missing matchId or playerName' };
  if (Number.isNaN(rawAmt) || rawAmt < 0) return { error: 'Invalid amount' };

  const matchRow = await getMatchRow(db, matchId);
  if (!matchRow) return { error: 'Match not found' };

  const token = extractRequestToken(body, request);
  if (!(await isMatchWriteAuthorized(token, matchRow, env))) {
    return { error: 'Invalid or missing write token', _status: 403 };
  }

  const totalCost = round2(matchRow.total_cost);
  if (totalCost <= 0) return { error: 'Set total cost first' };
  const equalSplit = normalizeSplitMode(matchRow.split_mode) === 'equal';
  if (reset && !equalSplit) return { error: 'Invalid amount' };

  const mp = await findMatchPlayer(db, matchId, playerName, body.playerId);
  if (!mp) return { error: 'Player not found in this match' };

  const rounded = round2(rawAmt);
  if (equalSplit && !reset) {
    const rows = await getSplitRows(db, matchId);
    const otherFixed = rows.reduce((s, r) =>
      s + (r.is_fixed && r.player_id !== mp.player_id ? Number(r.amount_owed) || 0 : 0), 0);
    if (round2(otherFixed + rounded) > totalCost) {
      return { error: `That is more than the ₹${totalCost} total` };
    }
  }

  await db.prepare(
    'UPDATE match_players SET amount_owed = ?, is_fixed = ? WHERE match_id = ? AND player_id = ?'
  ).bind(rounded, equalSplit && !reset ? 1 : 0, matchId, mp.player_id).run();
  if (equalSplit) await recomputeEqualSplit(db, matchId, totalCost);

  const match = await loadMatchDetail(db, matchId);
  const assigned = match.players.reduce((s, p) => round2(s + p.amountOwed), 0);

  return {
    success: true,
    playerName: mp.name,
    amountOwed: match.players.find(p => p.playerId === mp.player_id).amountOwed,
    assigned,
    remaining: round2(match.totalCost - assigned),
    totalCost: match.totalCost,
    perPlayerCost: match.perPlayerCost,
    splitMode: match.splitMode,
    players: match.players,
    match,
    apiVersion: 2
  };
}

// --- 3-State Payment Ledger Handlers ---

export async function handleClaimPaid(db, body) {
  const matchId = sanitizeText(body.matchId, 64);
  const playerName = sanitizeText(body.playerName, MAX_NAME_LEN);
  const note = sanitizeText(body.note || '', MAX_NOTE_LEN);
  if (!matchId || !playerName) return { error: 'Missing matchId or playerName' };

  const matchRow = await getMatchRow(db, matchId);
  if (!matchRow) return { error: 'Match not found' };
  if (round2(matchRow.total_cost) <= 0) return { error: 'Match cost not set yet' };

  const mp = await findMatchPlayer(db, matchId, playerName, body.playerId);
  if (!mp) return { error: 'Player not found in this match' };

  const events = await getPlayerEventsForMatch(db, matchId, mp.player_id);
  const state = derivePlayerPaymentState(mp.amount_owed, events, matchRow.total_cost);
  if (state.paymentStatus === 'verified') {
    return { error: 'Payment is already confirmed' };
  }

  const reqAmount = body.amount !== undefined && body.amount !== null && body.amount !== ''
    ? round2(Number(body.amount))
    : state.due;
  if (Number.isNaN(reqAmount) || reqAmount <= 0) {
    return { error: 'No balance due to mark paid' };
  }

  // Idempotent update: if already claimed with same amount & note, return cleanly
  if (state.paymentStatus === 'claimed' && state.claimedAmount === reqAmount && state.claimNote === note) {
    const match = await loadMatchDetail(db, matchId);
    const player = match.players.find(p => p.playerId === mp.player_id);
    return { success: true, player, match, paymentStatus: player.paymentStatus, apiVersion: 2 };
  }

  await db.prepare(`
    INSERT INTO payment_events (id, match_id, player_id, event_type, amount, actor, note, created_at)
    VALUES (?, ?, ?, 'claimed', ?, 'player', ?, ?)
  `).bind(generateId(), matchId, mp.player_id, reqAmount, note, nowISO()).run();

  const match = await loadMatchDetail(db, matchId);
  const player = match.players.find(p => p.playerId === mp.player_id);
  return {
    success: true,
    playerName: mp.name,
    paymentStatus: player.paymentStatus,
    paid: player.paid,
    amountOwed: player.amountOwed,
    player,
    match,
    apiVersion: 2
  };
}

export async function handleCancelClaim(db, body) {
  const matchId = sanitizeText(body.matchId, 64);
  const playerName = sanitizeText(body.playerName, MAX_NAME_LEN);
  if (!matchId || !playerName) return { error: 'Missing matchId or playerName' };

  const matchRow = await getMatchRow(db, matchId);
  if (!matchRow) return { error: 'Match not found' };

  const mp = await findMatchPlayer(db, matchId, playerName, body.playerId);
  if (!mp) return { error: 'Player not found in this match' };

  const events = await getPlayerEventsForMatch(db, matchId, mp.player_id);
  const state = derivePlayerPaymentState(mp.amount_owed, events, matchRow.total_cost);
  if (state.paymentStatus === 'verified') {
    return { error: 'Payment is already confirmed — ask organizer to adjust' };
  }
  if (state.paymentStatus !== 'claimed') {
    return { error: 'No pending claim to withdraw' };
  }

  await db.prepare(`
    INSERT INTO payment_events (id, match_id, player_id, event_type, amount, actor, note, created_at)
    VALUES (?, ?, ?, 'claim_cancelled', 0, 'player', '', ?)
  `).bind(generateId(), matchId, mp.player_id, nowISO()).run();

  const match = await loadMatchDetail(db, matchId);
  const player = match.players.find(p => p.playerId === mp.player_id);
  return { success: true, playerName: mp.name, paymentStatus: player.paymentStatus, player, match, apiVersion: 2 };
}

export async function handleVerifyPaid(db, body, request, env) {
  const matchId = sanitizeText(body.matchId, 64);
  const playerName = sanitizeText(body.playerName, MAX_NAME_LEN);
  const note = sanitizeText(body.note || '', MAX_NOTE_LEN);
  if (!matchId || !playerName) return { error: 'Missing matchId or playerName' };

  const matchRow = await getMatchRow(db, matchId);
  if (!matchRow) return { error: 'Match not found' };
  if (round2(matchRow.total_cost) <= 0) return { error: 'Match cost not set yet' };

  const token = extractRequestToken(body, request);
  if (!(await isMatchWriteAuthorized(token, matchRow, env))) {
    return { error: 'Only organizer can confirm payments', _status: 403 };
  }

  const mp = await findMatchPlayer(db, matchId, playerName, body.playerId);
  if (!mp) return { error: 'Player not found in this match' };

  const events = await getPlayerEventsForMatch(db, matchId, mp.player_id);
  const state = derivePlayerPaymentState(mp.amount_owed, events, matchRow.total_cost);

  const defaultAmt = state.claimedAmount > 0 ? state.claimedAmount : state.due;
  const amount = body.amount !== undefined && body.amount !== null && body.amount !== ''
    ? round2(Number(body.amount))
    : defaultAmt;

  if (Number.isNaN(amount) || amount <= 0) {
    if (state.paymentStatus === 'verified') {
      const match = await loadMatchDetail(db, matchId);
      const player = match.players.find(p => p.playerId === mp.player_id);
      return { success: true, playerName: mp.name, paid: true, paymentStatus: 'verified', amountOwed: player.amountOwed, player, match, apiVersion: 2 };
    }
    return { error: 'Invalid payment amount' };
  }

  const eventType = state.paymentStatus === 'claimed' ? 'verified' : 'manual_paid';
  const finalNote = note || state.claimNote || '';

  await db.prepare(`
    INSERT INTO payment_events (id, match_id, player_id, event_type, amount, actor, note, created_at)
    VALUES (?, ?, ?, ?, ?, 'organizer', ?, ?)
  `).bind(generateId(), matchId, mp.player_id, eventType, amount, finalNote, nowISO()).run();

  const match = await loadMatchDetail(db, matchId);
  const player = match.players.find(p => p.playerId === mp.player_id);
  return {
    success: true,
    playerName: mp.name,
    paid: player.paid,
    paymentStatus: player.paymentStatus,
    amountOwed: player.amountOwed,
    player,
    match,
    apiVersion: 2
  };
}

export async function handleVerifyAllClaimed(db, body, request, env) {
  const matchId = sanitizeText(body.matchId, 64);
  if (!matchId) return { error: 'Missing matchId' };

  const matchRow = await getMatchRow(db, matchId);
  if (!matchRow) return { error: 'Match not found' };

  const token = extractRequestToken(body, request);
  if (!(await isMatchWriteAuthorized(token, matchRow, env))) {
    return { error: 'Only organizer can confirm payments', _status: 403 };
  }

  const detail = await loadMatchDetail(db, matchId);
  const claimedPlayers = detail.players.filter(p => p.paymentStatus === 'claimed');
  if (claimedPlayers.length === 0) {
    return { success: true, verifiedCount: 0, match: detail, apiVersion: 2 };
  }

  const ts = nowISO();
  const stmts = claimedPlayers.map(p =>
    db.prepare(`
      INSERT INTO payment_events (id, match_id, player_id, event_type, amount, actor, note, created_at)
      VALUES (?, ?, ?, 'verified', ?, 'organizer', ?, ?)
    `).bind(generateId(), matchId, p.playerId, p.claimedAmount || p.due, p.claimNote || '', ts)
  );
  await db.batch(stmts);

  const updated = await loadMatchDetail(db, matchId);
  return { success: true, verifiedCount: claimedPlayers.length, match: updated, apiVersion: 2 };
}

// Every payment marked paid but not yet confirmed, across all matches
async function loadOpenClaims(db) {
  const [mpRes, evRes] = await db.batch([
    db.prepare(`
      SELECT mp.match_id, mp.player_id, mp.amount_owed, p.name, m.date, m.pay_to, m.total_cost
      FROM match_players mp
      JOIN players p ON p.id = mp.player_id
      JOIN matches m ON m.id = mp.match_id
      WHERE m.total_cost > 0
      ORDER BY m.date DESC, m.created_at DESC, p.name COLLATE NOCASE ASC
    `),
    db.prepare('SELECT match_id, player_id, event_type, amount, note, created_at FROM payment_events ORDER BY created_at ASC, rowid ASC')
  ]);
  const events = new Map();
  for (const ev of evRes.results || []) {
    const key = `${ev.match_id}::${ev.player_id}`;
    if (!events.has(key)) events.set(key, []);
    events.get(key).push(ev);
  }
  const claims = [];
  for (const row of mpRes.results || []) {
    const state = derivePlayerPaymentState(row.amount_owed, events.get(`${row.match_id}::${row.player_id}`), row.total_cost);
    if (state.paymentStatus !== 'claimed') continue;
    claims.push({
      matchId: row.match_id,
      playerId: row.player_id,
      name: row.name,
      date: row.date,
      payTo: row.pay_to,
      amount: state.claimedAmount,
      note: state.claimNote,
      claimTimestamp: state.claimTimestamp
    });
  }
  return claims;
}

export async function handleGetClaims(db, token, env) {
  if (!(await isOrganizerAuthorized(token, env))) return { error: 'Organizer login required', _status: 401 };
  return { claims: await loadOpenClaims(db), apiVersion: 2 };
}

// Confirms only what the organizer saw: anything withdrawn or changed since is skipped
export async function handleVerifyClaims(db, body, request, env) {
  if (!(await isOrganizerAuthorized(extractRequestToken(body, request), env))) {
    return { error: 'Only organizer can confirm payments', _status: 403 };
  }
  const items = Array.isArray(body.items) ? body.items : [];
  if (!items.length) return { error: 'Nothing selected' };

  const key = c => `${c?.matchId}::${c?.playerId}::${round2(c?.amount)}::${c?.claimTimestamp}`;
  const wanted = new Set(items.map(key));
  const confirmed = (await loadOpenClaims(db)).filter(c => wanted.has(key(c)));

  const ts = nowISO();
  const stmts = [];
  for (let i = 0; i < confirmed.length; i += 15) { // D1 allows 100 values per statement
    const chunk = confirmed.slice(i, i + 15);
    stmts.push(db.prepare(`
      INSERT INTO payment_events (id, match_id, player_id, event_type, amount, actor, note, created_at)
      VALUES ${chunk.map(() => "(?, ?, ?, 'verified', ?, 'organizer', ?, ?)").join(', ')}
    `).bind(...chunk.flatMap(c => [generateId(), c.matchId, c.playerId, c.amount, c.note || '', ts])));
  }
  if (stmts.length) await db.batch(stmts);

  return {
    success: true,
    confirmedCount: confirmed.length,
    confirmedAmount: round2(confirmed.reduce((s, c) => s + c.amount, 0)),
    skippedCount: wanted.size - confirmed.length,
    apiVersion: 2
  };
}

export async function handleRejectClaim(db, body, request, env) {
  const matchId = sanitizeText(body.matchId, 64);
  const playerName = sanitizeText(body.playerName, MAX_NAME_LEN);
  const note = sanitizeText(body.note || 'Not received in bank', MAX_NOTE_LEN);
  if (!matchId || !playerName) return { error: 'Missing matchId or playerName' };

  const matchRow = await getMatchRow(db, matchId);
  if (!matchRow) return { error: 'Match not found' };

  const token = extractRequestToken(body, request);
  if (!(await isMatchWriteAuthorized(token, matchRow, env))) {
    return { error: 'Only organizer can reject claims', _status: 403 };
  }

  const mp = await findMatchPlayer(db, matchId, playerName, body.playerId);
  if (!mp) return { error: 'Player not found in this match' };

  const events = await getPlayerEventsForMatch(db, matchId, mp.player_id);
  const state = derivePlayerPaymentState(mp.amount_owed, events, matchRow.total_cost);
  if (state.paymentStatus !== 'claimed') {
    return { error: 'No pending claim to mark as not received' };
  }

  await db.prepare(`
    INSERT INTO payment_events (id, match_id, player_id, event_type, amount, actor, note, created_at)
    VALUES (?, ?, ?, 'rejected', 0, 'organizer', ?, ?)
  `).bind(generateId(), matchId, mp.player_id, note, nowISO()).run();

  const match = await loadMatchDetail(db, matchId);
  const player = match.players.find(p => p.playerId === mp.player_id);
  return { success: true, playerName: mp.name, paymentStatus: player.paymentStatus, player, match, apiVersion: 2 };
}

export async function handleReversePayment(db, body, request, env) {
  const matchId = sanitizeText(body.matchId, 64);
  const playerName = sanitizeText(body.playerName, MAX_NAME_LEN);
  const note = sanitizeText(body.note || 'Reversed by organizer', MAX_NOTE_LEN);
  if (!matchId || !playerName) return { error: 'Missing matchId or playerName' };

  const matchRow = await getMatchRow(db, matchId);
  if (!matchRow) return { error: 'Match not found' };

  const token = extractRequestToken(body, request);
  if (!(await isMatchWriteAuthorized(token, matchRow, env))) {
    return { error: 'Only organizer can reverse payments', _status: 403 };
  }

  const mp = await findMatchPlayer(db, matchId, playerName, body.playerId);
  if (!mp) return { error: 'Player not found in this match' };

  const events = await getPlayerEventsForMatch(db, matchId, mp.player_id);
  const state = derivePlayerPaymentState(mp.amount_owed, events, matchRow.total_cost);

  if (state.verifiedPaid <= 0 && state.paymentStatus === 'claimed') {
    return handleCancelClaim(db, body);
  }
  if (state.verifiedPaid <= 0) {
    return { error: 'No confirmed payment to reverse' };
  }

  const reverseAmt = body.amount !== undefined && body.amount !== null && body.amount !== ''
    ? round2(Math.min(state.verifiedPaid, Math.max(0, Number(body.amount))))
    : state.verifiedPaid;

  await db.prepare(`
    INSERT INTO payment_events (id, match_id, player_id, event_type, amount, actor, note, created_at)
    VALUES (?, ?, ?, 'adjustment', ?, 'organizer', ?, ?)
  `).bind(generateId(), matchId, mp.player_id, -reverseAmt, note, nowISO()).run();

  const match = await loadMatchDetail(db, matchId);
  const player = match.players.find(p => p.playerId === mp.player_id);
  return {
    success: true,
    playerName: mp.name,
    paid: player.paid,
    paymentStatus: player.paymentStatus,
    amountOwed: player.amountOwed,
    player,
    match,
    apiVersion: 2
  };
}

// Backward-compatible wrapper for legacy markPaid callers
export async function handleMarkPaid(db, body, request, env) {
  const paid = body.paid !== false;
  const matchId = sanitizeText(body.matchId, 64);
  const matchRow = await getMatchRow(db, matchId);
  if (!matchRow) return { error: 'Match not found' };

  const token = extractRequestToken(body, request);
  const authorized = await isMatchWriteAuthorized(token, matchRow, env);

  if (paid) {
    if (authorized) return handleVerifyPaid(db, body, request, env);
    return handleClaimPaid(db, body);
  }
  if (!authorized) return { error: 'Only match admin can un-mark a payment', _status: 403 };
  return handleReversePayment(db, body, request, env);
}

// --- Delete Match & Roster Management ---

export async function handleDeleteMatch(db, body, request, env) {
  const matchId = sanitizeText(body.matchId, 64);
  if (!matchId) return { error: 'matchId required' };

  const matchRow = await getMatchRow(db, matchId);
  if (!matchRow) return { error: 'Match not found' };

  const token = extractRequestToken(body, request);
  if (!(await isMatchWriteAuthorized(token, matchRow, env))) {
    return { error: 'Invalid or missing write token', _status: 403 };
  }

  await db.batch([
    db.prepare('DELETE FROM payment_events WHERE match_id = ?').bind(matchId),
    db.prepare('DELETE FROM match_players WHERE match_id = ?').bind(matchId),
    db.prepare('DELETE FROM matches WHERE id = ?').bind(matchId)
  ]);

  return { success: true, apiVersion: 2 };
}

export async function handleAddPlayer(db, body, request, env) {
  const token = extractRequestToken(body, request);
  if (!(await isOrganizerAuthorized(token, env))) {
    return { error: 'Organizer login required', _status: 401 };
  }

  const playerName = sanitizeText(body.playerName, MAX_NAME_LEN);
  if (!playerName) return { error: 'Player name is required' };

  const existing = await db.prepare('SELECT id FROM players WHERE name_lower = ?')
    .bind(playerName.toLowerCase()).first();
  if (existing) return { error: 'Player already exists' };

  const playerId = generateId();
  await db.prepare(
    'INSERT INTO players (id, name, name_lower, cricheroes_profile_id, created_at) VALUES (?, ?, ?, ?, ?)'
  ).bind(playerId, playerName, playerName.toLowerCase(), '', nowISO()).run();

  return { success: true, playerId, playerName, apiVersion: 2 };
}

export async function handleRenamePlayer(db, body, request, env) {
  const token = extractRequestToken(body, request);
  if (!(await isOrganizerAuthorized(token, env))) {
    return { error: 'Admin access required', _status: 403 };
  }

  const newName = sanitizeText(body.newName, MAX_NAME_LEN);
  if (!newName) return { error: 'New name is required' };

  const playerId = sanitizeText(body.playerId, 64);
  let target = null;
  if (playerId) {
    target = await db.prepare('SELECT id, name FROM players WHERE id = ?').bind(playerId).first();
  } else if (body.oldName) {
    target = await db.prepare('SELECT id, name FROM players WHERE name_lower = ?')
      .bind(sanitizeText(body.oldName, MAX_NAME_LEN).toLowerCase()).first();
  } else {
    return { error: 'playerId or oldName is required' };
  }
  if (!target) return { error: 'Player not found' };

  const conflict = await db.prepare('SELECT id FROM players WHERE name_lower = ? AND id != ?')
    .bind(newName.toLowerCase(), target.id).first();
  if (conflict) return { error: 'Another player already has that name' };

  await db.prepare('UPDATE players SET name = ?, name_lower = ? WHERE id = ?')
    .bind(newName, newName.toLowerCase(), target.id).run();

  const countRow = await db.prepare('SELECT COUNT(*) AS cnt FROM match_players WHERE player_id = ?')
    .bind(target.id).first();

  return { success: true, updated: Number(countRow?.cnt || 0), apiVersion: 2 };
}

export async function handleDeletePlayer(db, body, request, env) {
  const token = extractRequestToken(body, request);
  if (!(await isOrganizerAuthorized(token, env))) {
    return { error: 'Admin access required', _status: 403 };
  }

  const playerId = sanitizeText(body.playerId, 64);
  if (!playerId) return { error: 'playerId is required' };

  const existing = await db.prepare('SELECT id FROM players WHERE id = ?').bind(playerId).first();
  if (!existing) return { error: 'Player not found' };

  const historyRow = await db.prepare('SELECT 1 FROM match_players WHERE player_id = ? LIMIT 1')
    .bind(playerId).first();
  if (historyRow) {
    return { error: 'Player has match history — remove from individual matches first' };
  }

  await db.prepare('DELETE FROM players WHERE id = ?').bind(playerId).run();
  return { success: true, apiVersion: 2 };
}

// --- Idempotent Migration Import (Organizer-only) ---

export async function handleImportSnapshot(db, body, request, env) {
  const token = extractRequestToken(body, request);
  if (!(await isOrganizerAuthorized(token, env))) {
    return { error: 'Organizer login required', _status: 401 };
  }

  const players = Array.isArray(body.players) ? body.players : [];
  const matches = Array.isArray(body.matches) ? body.matches : [];
  const ts = nowISO();

  let playersImported = 0;
  let matchesImported = 0;
  let entriesImported = 0;
  let eventsImported = 0;

  // Map normalized name -> playerId so legacy rows without IDs resolve cleanly
  const nameToId = new Map();
  const existingPlayers = await db.prepare('SELECT id, name_lower FROM players').all();
  for (const r of existingPlayers.results || []) nameToId.set(r.name_lower, r.id);

  for (const p of players) {
    const clean = sanitizeText(p.name, MAX_NAME_LEN);
    if (!clean) continue;
    const lower = clean.toLowerCase();
    if (nameToId.has(lower)) continue;
    const id = sanitizeText(p.playerId || p.id, 64) || generateId();
    await db.prepare(
      'INSERT OR IGNORE INTO players (id, name, name_lower, cricheroes_profile_id, created_at) VALUES (?, ?, ?, ?, ?)'
    ).bind(id, clean, lower, sanitizeText(p.profileId || '', 64), ts).run();
    nameToId.set(lower, id);
    playersImported++;
  }

  for (const m of matches) {
    const matchId = sanitizeText(m.matchId || m.id, 64);
    if (!matchId) continue;

    const existingMatch = await getMatchRow(db, matchId);
    if (!existingMatch) {
      const totalCost = round2(Number(m.totalCost) || 0);
      const perPlayer = round2(Number(m.perPlayerCost) || 0);
      const splitMode = normalizeSplitMode(m.splitMode);
      const writeToken = sanitizeText(m.writeToken, 64) || generateWriteToken();
      await db.prepare(`
        INSERT INTO matches (id, date, cricheroes_url, total_cost, per_player_cost, pay_to, pay_to_upi, status, write_token, split_mode, accent_color, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).bind(
        matchId,
        sanitizeText(m.date, 20) || ts.slice(0, 10),
        sanitizeText(m.cricheroes || '', MAX_FIELD_LEN),
        totalCost,
        perPlayer,
        sanitizeText(m.payTo || 'Organizer', MAX_FIELD_LEN),
        sanitizeText(m.payToUPI || '', MAX_FIELD_LEN),
        'checkin',
        writeToken,
        splitMode,
        sanitizeText(m.accentColor || '', 20),
        ts
      ).run();
      matchesImported++;
    }

    for (const mp of m.players || []) {
      const cleanName = sanitizeText(mp.name, MAX_NAME_LEN);
      if (!cleanName) continue;
      const lower = cleanName.toLowerCase();
      let pid = nameToId.get(lower);
      if (!pid) {
        pid = sanitizeText(mp.playerId, 64) || generateId();
        await db.prepare(
          'INSERT OR IGNORE INTO players (id, name, name_lower, cricheroes_profile_id, created_at) VALUES (?, ?, ?, ?, ?)'
        ).bind(pid, cleanName, lower, '', ts).run();
        nameToId.set(lower, pid);
        playersImported++;
      }

      const owed = round2(Number(mp.amountOwed) || 0);
      const existingEntry = await db.prepare(
        'SELECT 1 FROM match_players WHERE match_id = ? AND player_id = ?'
      ).bind(matchId, pid).first();
      if (!existingEntry) {
        await db.prepare(
          'INSERT INTO match_players (match_id, player_id, amount_owed, created_at, is_fixed) VALUES (?, ?, ?, ?, ?)'
        ).bind(matchId, pid, owed, ts, mp.fixed ? 1 : 0).run();
        entriesImported++;
      }

      if (mp.paid && owed > 0) {
        const existingEv = await db.prepare(
          'SELECT 1 FROM payment_events WHERE match_id = ? AND player_id = ? AND event_type IN (\'verified\', \'manual_paid\') LIMIT 1'
        ).bind(matchId, pid).first();
        if (!existingEv) {
          await db.prepare(`
            INSERT INTO payment_events (id, match_id, player_id, event_type, amount, actor, note, created_at)
            VALUES (?, ?, ?, 'verified', ?, 'migration', 'Imported from Google Sheet', ?)
          `).bind(generateId(), matchId, pid, owed, mp.paidTimestamp || ts).run();
          eventsImported++;
        }
      }
    }

    // Recompute and persist derived match status
    await loadMatchDetail(db, matchId);
  }

  return {
    success: true,
    playersImported,
    matchesImported,
    entriesImported,
    eventsImported,
    apiVersion: 2
  };
}
