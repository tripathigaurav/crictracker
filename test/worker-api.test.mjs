// ============================================================
// CricTracker v2 — Comprehensive Worker + D1 Automated Test Suite
// Run: npm run test:worker
// ============================================================

import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../worker/src/index.js';
import { createLocalD1 } from './d1-shim.mjs';

function makeHarness() {
  const db = createLocalD1(':memory:');
  const env = {
    DB: db,
    ADMIN_USER: 'durga',
    ADMIN_PASSWORD: 'petals',
    SESSION_SECRET: 'test-secret-0123456789abcdef',
    ADMIN_BYPASS: 'admin_009',
    BACKUP_KEY: 'backup-secret-key',
    CORS_ORIGIN: '*'
  };

  async function get(action, params = {}, headers = {}) {
    const qs = new URLSearchParams({ action, ...params }).toString();
    const req = new Request(`https://api.test/?${qs}`, { method: 'GET', headers });
    const res = await worker.fetch(req, env);
    const json = await res.json();
    return { status: res.status, data: json };
  }

  async function post(body, token = null) {
    const headers = { 'Content-Type': 'text/plain' };
    if (token) headers.Authorization = `Bearer ${token}`;
    const req = new Request('https://api.test/', {
      method: 'POST',
      headers,
      body: JSON.stringify(body)
    });
    const res = await worker.fetch(req, env);
    const json = await res.json();
    return { status: res.status, data: json };
  }

  async function login() {
    const { data } = await post({ action: 'adminLogin', username: 'durga', password: 'petals' });
    assert.equal(data.success, true);
    assert.ok(data.token.startsWith('ct1.'));
    return data.token;
  }

  return { db, env, get, post, login };
}

test('health & CORS preflight', async () => {
  const { db, env, get } = makeHarness();
  try {
    const health = await get('health');
    assert.equal(health.status, 200);
    assert.equal(health.data.ok, true);
    assert.equal(health.data.apiVersion, 2);

    const opt = await worker.fetch(new Request('https://api.test/', { method: 'OPTIONS' }), env);
    assert.equal(opt.status, 204);
    assert.equal(opt.headers.get('Access-Control-Allow-Origin'), '*');
  } finally {
    db.close();
  }
});

test('server-side organizer login, HMAC token validation & unauthorized blocks', async () => {
  const { db, post, login } = makeHarness();
  try {
    const bad = await post({ action: 'adminLogin', username: 'durga', password: 'wrong' });
    assert.ok(bad.data.error);

    const token = await login();
    const valid = await post({ action: 'validateAdmin', token });
    assert.equal(valid.data.valid, true);

    const ci = await post({ action: 'adminLogin', username: 'DURGA', password: 'PETALS' });
    assert.equal(ci.data.success, true);

    const tampered = await post({ action: 'validateAdmin', token: token + 'x' });
    assert.equal(tampered.data.valid, false);

    const legacy = await post({ action: 'validateAdmin', token: 'admin_009' });
    assert.equal(legacy.data.valid, true);

    const noAuthCreate = await post({ action: 'createMatch', date: '2026-09-14', payTo: 'Gaurav', payToUPI: '9876543210' });
    assert.equal(noAuthCreate.status, 401);
    assert.ok(noAuthCreate.data.error);
  } finally {
    db.close();
  }
});

test('3-state payment workflow: Unpaid -> Claimed -> Verified, Withdraw & Reject', async () => {
  const { db, get, post, login } = makeHarness();
  try {
    const token = await login();

    const created = await post({
      action: 'createMatch',
      date: '2026-09-14',
      payTo: 'Gaurav',
      payToUPI: '9876543210',
      accentColor: 'blue'
    }, token);
    assert.equal(created.data.success, true);
    const matchId = created.data.matchId;

    const batch = await post({ action: 'checkInBatch', matchId, playerNames: ['Rahul', 'Amit', 'Vikram'] });
    assert.equal(batch.data.added, 3);

    const locked = await post({ action: 'lockMatch', matchId, totalCost: 900, splitMode: 'equal' }, token);
    assert.equal(locked.data.perPlayerCost, 300);
    assert.equal(locked.data.match.status, 'collecting');

    // Rahul marks paid with UPI note (no auth token required)
    const claim1 = await post({ action: 'claimPaid', matchId, playerName: 'Rahul', note: 'GPay 4821' });
    assert.equal(claim1.data.success, true);
    assert.equal(claim1.data.paymentStatus, 'claimed');
    assert.equal(claim1.data.paid, false);
    assert.equal(claim1.data.player.claimNote, 'GPay 4821');
    assert.equal(claim1.data.match.claimedCount, 1);
    assert.equal(claim1.data.match.paidCount, 0);

    // Duplicate identical claim is idempotent
    const claimDup = await post({ action: 'claimPaid', matchId, playerName: 'Rahul', note: 'GPay 4821' });
    assert.equal(claimDup.data.success, true);
    assert.equal(claimDup.data.paymentStatus, 'claimed');

    // Player cannot self-verify
    const badVerify = await post({ action: 'verifyPaid', matchId, playerName: 'Rahul' });
    assert.equal(badVerify.status, 403);

    // Amit claims, then withdraws accidental claim
    await post({ action: 'claimPaid', matchId, playerName: 'Amit' });
    const cancel = await post({ action: 'cancelClaim', matchId, playerName: 'Amit' });
    assert.equal(cancel.data.success, true);
    assert.equal(cancel.data.paymentStatus, 'unpaid');

    // Vikram falsely claims -> Organizer marks Not received
    await post({ action: 'claimPaid', matchId, playerName: 'Vikram', note: 'sent' });
    const reject = await post({ action: 'rejectClaim', matchId, playerName: 'Vikram', note: 'Not in bank yet' }, token);
    assert.equal(reject.data.success, true);
    assert.equal(reject.data.paymentStatus, 'unpaid');
    assert.equal(reject.data.player.rejected, true);
    assert.equal(reject.data.player.rejectedNote, 'Not in bank yet');

    // Player history reflects claimed / rejected states before confirmation
    const playersRes = await get('players');
    const rahulId = playersRes.data.players.find(p => p.name === 'Rahul').playerId;
    const histBefore = await get('playerHistory', { id: rahulId });
    assert.equal(histBefore.data.history[0].paymentStatus, 'claimed');
    assert.equal(histBefore.data.history[0].paid, false);

    // Organizer confirms Rahul -> Verified
    const verRahul = await post({ action: 'verifyPaid', matchId, playerName: 'Rahul' }, token);
    assert.equal(verRahul.data.paymentStatus, 'verified');
    assert.equal(verRahul.data.paid, true);
    assert.equal(verRahul.data.player.verifiedPaid, 300);

    // Rahul cannot cancel a verified payment
    const badCancel = await post({ action: 'cancelClaim', matchId, playerName: 'Rahul' });
    assert.ok(badCancel.data.error);

    // Amit & Vikram claim -> 1-tap Confirm All
    await post({ action: 'claimPaid', matchId, playerName: 'Amit' });
    await post({ action: 'claimPaid', matchId, playerName: 'Vikram' });
    const verAll = await post({ action: 'verifyAllClaimed', matchId }, token);
    assert.equal(verAll.data.verifiedCount, 2);
    assert.equal(verAll.data.match.paidCount, 3);
    assert.equal(verAll.data.match.status, 'settled');

    const stats = await get('players');
    const rahulStat = stats.data.players.find(p => p.name === 'Rahul');
    assert.equal(rahulStat.totalOwed, 300);
    assert.equal(rahulStat.totalPaid, 300);
    assert.equal(rahulStat.outstanding, 0);
  } finally {
    db.close();
  }
});

test('immutable ledger preserves verified money across split changes & partial payments', async () => {
  const { db, post, login } = makeHarness();
  try {
    const token = await login();
    const { data: created } = await post({
      action: 'createMatch',
      date: '2026-09-20',
      payTo: 'Gaurav',
      payToUPI: '9876543210'
    }, token);
    const matchId = created.matchId;

    await post({ action: 'checkInBatch', matchId, playerNames: ['Rahul', 'Amit'] });
    await post({ action: 'lockMatch', matchId, totalCost: 600, splitMode: 'equal' }, token); // ₹300 each

    // Partial payment: Amit pays ₹200 of ₹300 -> partial with ₹100 left
    const partialVerify = await post({ action: 'verifyPaid', matchId, playerName: 'Amit', amount: 200 }, token);
    assert.equal(partialVerify.data.player.paymentStatus, 'partial');
    assert.equal(partialVerify.data.player.verifiedPaid, 200);
    assert.equal(partialVerify.data.player.due, 100);

    // Organizer confirms Rahul paid full ₹300
    const v1 = await post({ action: 'verifyPaid', matchId, playerName: 'Rahul' }, token);
    assert.equal(v1.data.player.paymentStatus, 'verified');

    // Cost increases ₹600 -> ₹800 (₹400 each): Rahul keeps ₹300 verified and shows ₹100 due
    const raised = await post({ action: 'lockMatch', matchId, totalCost: 800, splitMode: 'equal' }, token);
    const rahulAfterRaise = raised.data.match.players.find(p => p.name === 'Rahul');
    assert.equal(rahulAfterRaise.amountOwed, 400);
    assert.equal(rahulAfterRaise.verifiedPaid, 300);
    assert.equal(rahulAfterRaise.due, 100);
    assert.equal(rahulAfterRaise.paymentStatus, 'partial');

    // Rahul pays remaining ₹100 -> verified
    await post({ action: 'claimPaid', matchId, playerName: 'Rahul' });
    const verRem = await post({ action: 'verifyPaid', matchId, playerName: 'Rahul' }, token);
    assert.equal(verRem.data.player.verifiedPaid, 400);
    assert.equal(verRem.data.player.paymentStatus, 'verified');

    // Late check-in drops share ₹400 -> ₹267: Rahul has ₹133 credit tracked
    // Once the cost is set, only the organizer can add players
    const stranger = await post({ action: 'checkIn', matchId, playerName: 'Suresh' });
    assert.match(stranger.data.error, /Ask the organizer/);
    const strangerBatch = await post({ action: 'checkInBatch', matchId, playerNames: ['Suresh'] });
    assert.match(strangerBatch.data.error, /Ask the organizer/);
    const late = await post({ action: 'checkIn', matchId, playerName: 'Suresh' }, token);
    const rahulAfterLate = late.data.match.players.find(p => p.name === 'Rahul');
    assert.equal(rahulAfterLate.amountOwed, 267);
    assert.equal(rahulAfterLate.verifiedPaid, 400);
    assert.equal(rahulAfterLate.credit, 133);

    // Cannot remove player with verified payment until reversed
    const badRemove = await post({ action: 'removePlayer', matchId, playerName: 'Rahul' }, token);
    assert.ok(badRemove.data.error);

    const rev = await post({ action: 'reversePayment', matchId, playerName: 'Rahul' }, token);
    assert.equal(rev.data.player.verifiedPaid, 0);
    assert.equal(rev.data.player.paymentStatus, 'unpaid');
  } finally {
    db.close();
  }
});

test('legacy markPaid wrapper routes player to claimed and organizer to verified', async () => {
  const { db, post, login } = makeHarness();
  try {
    const token = await login();
    const { data: created } = await post({
      action: 'createMatch',
      date: '2026-09-22',
      payTo: 'Gaurav',
      payToUPI: '9876543210'
    }, token);
    const matchId = created.matchId;

    await post({ action: 'checkInBatch', matchId, playerNames: ['P1', 'P2'] });
    await post({ action: 'lockMatch', matchId, totalCost: 400, splitMode: 'equal' }, token);

    // Unauthenticated markPaid -> claimed
    const playerMark = await post({ action: 'markPaid', matchId, playerName: 'P1', paid: true });
    assert.equal(playerMark.data.paymentStatus, 'claimed');
    assert.equal(playerMark.data.paid, false);

    // Authenticated markPaid -> verified
    const orgMark = await post({ action: 'markPaid', matchId, playerName: 'P2', paid: true }, token);
    assert.equal(orgMark.data.paymentStatus, 'verified');
    assert.equal(orgMark.data.paid, true);

    // Unauthenticated un-mark blocked
    const badUnmark = await post({ action: 'markPaid', matchId, playerName: 'P2', paid: false });
    assert.equal(badUnmark.status, 403);

    // Authenticated un-mark reverses
    const orgUnmark = await post({ action: 'markPaid', matchId, playerName: 'P2', paid: false }, token);
    assert.equal(orgUnmark.data.paymentStatus, 'unpaid');
    assert.equal(orgUnmark.data.paid, false);
  } finally {
    db.close();
  }
});

test('custom (exact) split mode, roster rename/delete & match deletion', async () => {
  const { db, get, post, login } = makeHarness();
  try {
    const token = await login();
    const { data: created } = await post({
      action: 'createMatch',
      date: '2026-09-21',
      payTo: 'Gaurav',
      payToUPI: 'gaurav@ybl'
    }, token);
    const matchId = created.matchId;

    await post({ action: 'checkInBatch', matchId, playerNames: ['Alice', 'Bob'] });
    const lockExact = await post({ action: 'lockMatch', matchId, totalCost: 500, splitMode: 'exact' }, token);
    assert.equal(lockExact.data.splitMode, 'exact');

    await post({ action: 'setPlayerAmount', matchId, playerName: 'Alice', amountOwed: 300 }, token);
    const setBob = await post({ action: 'setPlayerAmount', matchId, playerName: 'Bob', amountOwed: 200 }, token);
    assert.equal(setBob.data.assigned, 500);
    assert.equal(setBob.data.remaining, 0);

    const added = await post({ action: 'addPlayer', playerName: 'NewGuy' }, token);
    assert.equal(added.data.success, true);

    const ren = await post({ action: 'renamePlayer', playerId: added.data.playerId, newName: 'NewGuyRenamed' }, token);
    assert.equal(ren.data.success, true);

    const del = await post({ action: 'deletePlayer', playerId: added.data.playerId }, token);
    assert.equal(del.data.success, true);

    const playersRes = await get('players');
    const alice = playersRes.data.players.find(p => p.name === 'Alice');
    const delAlice = await post({ action: 'deletePlayer', playerId: alice.playerId }, token);
    assert.ok(delAlice.data.error);

    const delMatch = await post({ action: 'deleteMatch', matchId }, token);
    assert.equal(delMatch.data.success, true);
    const afterMatches = await get('matches');
    assert.equal(afterMatches.data.matches.length, 0);
  } finally {
    db.close();
  }
});

test('backup export authorization, snapshot import idempotency & balance parity', async () => {
  const { db, get, post, login } = makeHarness();
  try {
    const token = await login();

    const noAuth = await get('export');
    assert.equal(noAuth.status, 401);

    const snapshot = {
      players: [
        { playerId: 'p1', name: 'Rahul' },
        { playerId: 'p2', name: 'Amit' }
      ],
      matches: [
        {
          matchId: 'm_legacy_1',
          date: '2026-08-10',
          payTo: 'Gaurav',
          payToUPI: '9876543210',
          totalCost: 600,
          perPlayerCost: 300,
          splitMode: 'equal',
          players: [
            { name: 'Rahul', playerId: 'p1', amountOwed: 300, paid: true, paidTimestamp: '2026-08-10T12:00:00Z' },
            { name: 'Amit', playerId: 'p2', amountOwed: 300, paid: false, paidTimestamp: '' }
          ]
        }
      ]
    };

    const imp1 = await post({ action: 'importSnapshot', ...snapshot }, token);
    assert.equal(imp1.data.success, true);
    assert.equal(imp1.data.matchesImported, 1);
    assert.equal(imp1.data.eventsImported, 1);

    // Idempotent second run
    const imp2 = await post({ action: 'importSnapshot', ...snapshot }, token);
    assert.equal(imp2.data.matchesImported, 0);
    assert.equal(imp2.data.eventsImported, 0);

    const exp = await get('export', { key: 'backup-secret-key' });
    assert.equal(exp.status, 200);
    assert.equal(exp.data.matches.length, 1);
    assert.equal(exp.data.players.length, 2);
    assert.equal(exp.data.flatPayments.length, 2);
    assert.equal(exp.data.paymentEvents.length, 1);

    const m = await get('match', { id: 'm_legacy_1' });
    assert.equal(m.data.match.matchId, 'm_legacy_1');
    assert.equal(m.data.match.paidCount, 1);
    assert.equal(m.data.match.verifiedAmount, 300);
    assert.equal(m.data.match.dueAmount, 300);
  } finally {
    db.close();
  }
});

test('adjusted share: one player pays half, everyone else splits the rest', async () => {
  const { db, get, post, login } = makeHarness();
  try {
    const token = await login();
    const { data: created } = await post({ action: 'createMatch', date: '2026-12-31', payTo: 'Gaurav', payToUPI: 'g@ybl' }, token);
    const matchId = created.matchId;
    const names = Array.from({ length: 10 }, (_, i) => `P${i}`);
    await post({ action: 'checkInBatch', matchId, playerNames: names });
    await post({ action: 'lockMatch', matchId, totalCost: 4000 }, token);
    const load = async () => (await get('match', { id: matchId })).data.match;
    const owed = (m, n) => m.players.find(p => p.name === n).amountOwed;
    const set = (playerName, amountOwed, t = token) => post({ action: 'setPlayerAmount', matchId, playerName, amountOwed }, t);

    assert.ok((await set('P0', 200, null)).data.error, 'players cannot change amounts');

    await set('P0', 200);
    let m = await load();
    assert.equal(owed(m, 'P0'), 200);
    assert.equal(owed(m, 'P1'), 423);
    assert.equal(m.perPlayerCost, 423);
    assert.equal(m.players.find(p => p.name === 'P0').fixed, true);

    // Fixed amount survives a late player, a removal and a new total
    await post({ action: 'checkIn', matchId, playerName: 'Late' }, token);
    m = await load();
    assert.equal(owed(m, 'P0'), 200);
    assert.equal(owed(m, 'Late'), 380);
    await post({ action: 'removePlayer', matchId, playerName: 'Late' }, token);
    await post({ action: 'lockMatch', matchId, totalCost: 5000 }, token);
    m = await load();
    assert.equal(owed(m, 'P0'), 200);
    assert.equal(owed(m, 'P1'), 534);

    assert.match((await set('P1', 4900)).data.error, /more than/);
    assert.match((await post({ action: 'lockMatch', matchId, totalCost: 100 }, token)).data.error, /Lower or reset/);
    assert.equal((await get('matches')).data.matches[0].fixedCount, 1);

    // Someone who already paid the old amount shows only the difference
    await post({ action: 'verifyPaid', matchId, playerName: 'P2' }, token);
    await set('P3', 100);
    m = await load();
    const p2 = m.players.find(p => p.name === 'P2');
    assert.equal(p2.paymentStatus, 'partial');
    assert.equal(p2.due, m.perPlayerCost - 534);

    await set('P0', null);
    await set('P3', null);
    m = await load();
    assert.ok(m.players.every(p => !p.fixed && p.amountOwed === 500));
  } finally {
    db.close();
  }
});

test('bulk confirm across matches: organizer only, skips anything changed, never double counts', async () => {
  const { db, get, post, login } = makeHarness();
  try {
    const token = await login();
    const auth = { Authorization: `Bearer ${token}` };
    const names = Array.from({ length: 20 }, (_, i) => `P${String(i).padStart(2, '0')}`);
    const ids = [];
    for (const date of ['2026-12-30', '2026-12-31']) {
      const { data } = await post({ action: 'createMatch', date, payTo: 'Rajiv' }, token);
      ids.push(data.matchId);
      await post({ action: 'checkInBatch', matchId: data.matchId, playerNames: names });
      await post({ action: 'lockMatch', matchId: data.matchId, totalCost: 4000 }, token);
      for (const playerName of names) await post({ action: 'claimPaid', matchId: data.matchId, playerName });
    }
    assert.equal((await get('claims')).status, 401);
    const items = (await get('claims', {}, auth)).data.claims;
    assert.equal(items.length, 40);
    assert.equal((await post({ action: 'verifyClaims', items })).status, 403);

    const stats = async n => (await get('players')).data.players.find(p => p.name === n);
    assert.equal((await stats('P05')).claimedTotal, 400);

    // P00 withdraws one; P01 re-marks one with a different amount after the list was opened
    await post({ action: 'cancelClaim', matchId: ids[0], playerName: 'P00' });
    await post({ action: 'claimPaid', matchId: ids[0], playerName: 'P01', amount: 50 });

    const done = (await post({ action: 'verifyClaims', items }, token)).data;
    assert.deepEqual([done.confirmedCount, done.confirmedAmount, done.skippedCount], [38, 7600, 2]);
    assert.equal((await post({ action: 'verifyClaims', items }, token)).data.confirmedCount, 0);

    const p5 = await stats('P05');
    assert.deepEqual([p5.totalPaid, p5.claimedTotal, p5.outstanding], [400, 0, 0]);
    const left = (await get('claims', {}, auth)).data.claims;
    assert.deepEqual(left.map(c => [c.name, c.amount]), [['P01', 50]]);
  } finally {
    db.close();
  }
});
