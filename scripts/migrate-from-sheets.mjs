#!/usr/bin/env node
// ============================================================
// CricTracker — Google Sheet -> Cloudflare D1 Migration & Parity Verifier
//
// Read-only dry run against live Google Sheet (tests into local in-memory D1):
//   node scripts/migrate-from-sheets.mjs --dry-run
//
// Live import into deployed Cloudflare Worker:
//   node scripts/migrate-from-sheets.mjs --target=https://your-worker.workers.dev --token=YOUR_ORGANIZER_TOKEN
// ============================================================

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import worker from '../worker/src/index.js';
import { createLocalD1 } from '../test/d1-shim.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function parseArgs(argv) {
  const args = { dryRun: false, source: '', target: '', token: '' };
  for (const a of argv.slice(2)) {
    if (a === '--dry-run') args.dryRun = true;
    else if (a.startsWith('--source=')) args.source = a.slice(9);
    else if (a.startsWith('--target=')) args.target = a.slice(9).replace(/\/+$/, '');
    else if (a.startsWith('--token=')) args.token = a.slice(8);
  }
  return args;
}

function readDefaultSourceUrl() {
  if (process.env.CRICKET_SOURCE_API_URL) return process.env.CRICKET_SOURCE_API_URL;
  const deployFile = path.resolve(__dirname, '../config.deploy.js');
  if (fs.existsSync(deployFile)) {
    const content = fs.readFileSync(deployFile, 'utf8');
    const m = content.match(/CRICKET_API_URL\s*=\s*['"]([^'"]+)['"]/);
    if (m) return m[1];
  }
  return '';
}

async function fetchJson(url, opts) {
  const res = await fetch(url, { redirect: 'follow', ...opts });
  const text = await res.text();
  try { return JSON.parse(text); }
  catch { throw new Error(`Non-JSON response (${res.status}) from ${url}: ${text.slice(0, 140)}`); }
}

async function exportFromAppsScript(sourceUrl) {
  console.log(`Reading live data (read-only) from: ${sourceUrl}`);
  const [matchesRes, playersRes] = await Promise.all([
    fetchJson(`${sourceUrl}?action=matches`),
    fetchJson(`${sourceUrl}?action=players`)
  ]);
  if (matchesRes.error) throw new Error('matches error: ' + matchesRes.error);
  if (playersRes.error) throw new Error('players error: ' + playersRes.error);

  const matchSummaries = matchesRes.matches || [];
  const players = playersRes.players || [];
  const matches = [];

  for (const summary of matchSummaries) {
    const detail = await fetchJson(`${sourceUrl}?action=match&id=${encodeURIComponent(summary.matchId)}`);
    if (detail.error || !detail.match) {
      throw new Error(`Failed to fetch match ${summary.matchId}: ${detail.error || 'missing'}`);
    }
    matches.push(detail.match);
  }

  return { players, matches, sourcePlayersStats: players };
}

function normalizeName(name) {
  return String(name || '').trim().toLowerCase();
}

function verifyParity(sourcePlayersStats, targetPlayersStats, sourceMatches, targetMatches) {
  const diffs = [];

  if (sourceMatches.length !== targetMatches.length) {
    diffs.push(`Match count mismatch: source=${sourceMatches.length}, target=${targetMatches.length}`);
  }
  const targetMatchMap = new Map(targetMatches.map(m => [m.matchId, m]));
  for (const sm of sourceMatches) {
    const tm = targetMatchMap.get(sm.matchId);
    if (!tm) {
      diffs.push(`Missing match ${sm.matchId}`);
      continue;
    }
    if (Number(sm.totalCost) !== Number(tm.totalCost)) {
      diffs.push(`Match ${sm.matchId} totalCost: source=${sm.totalCost}, target=${tm.totalCost}`);
    }
    if ((sm.players?.length || 0) !== tm.playerCount) {
      diffs.push(`Match ${sm.matchId} playerCount: source=${sm.players?.length || 0}, target=${tm.playerCount}`);
    }
    const srcPaid = (sm.players || []).filter(p => p.paid).length;
    if (srcPaid !== tm.paidCount) {
      diffs.push(`Match ${sm.matchId} paidCount: source=${srcPaid}, target=${tm.paidCount}`);
    }
  }

  // Merge source stats by lowercase name (mirrors frontend mergePlayerStats for legacy duplicates)
  const srcByName = new Map();
  for (const p of sourcePlayersStats) {
    const k = normalizeName(p.name);
    if (!k) continue;
    const prev = srcByName.get(k) || { name: p.name, matches: 0, totalOwed: 0, totalPaid: 0, outstanding: 0 };
    prev.matches += Number(p.matches) || 0;
    prev.totalOwed += Number(p.totalOwed) || 0;
    prev.totalPaid += Number(p.totalPaid) || 0;
    prev.outstanding += Number(p.outstanding) || 0;
    srcByName.set(k, prev);
  }

  const tgtByName = new Map(targetPlayersStats.map(p => [normalizeName(p.name), p]));
  for (const [k, sp] of srcByName.entries()) {
    const tp = tgtByName.get(k);
    if (!tp) {
      diffs.push(`Missing player in D1: ${sp.name}`);
      continue;
    }
    for (const field of ['matches', 'totalOwed', 'totalPaid', 'outstanding']) {
      if (Math.round(Number(sp[field]) * 100) !== Math.round(Number(tp[field]) * 100)) {
        diffs.push(`Player "${sp.name}" ${field}: source=${sp[field]}, target=${tp[field]}`);
      }
    }
  }

  return diffs;
}

async function main() {
  const args = parseArgs(process.argv);
  const sourceUrl = args.source || readDefaultSourceUrl();
  if (!sourceUrl) {
    console.error('ERROR: Provide --source=<APPS_SCRIPT_URL> or ensure config.deploy.js has CRICKET_API_URL');
    process.exit(1);
  }

  const { players, matches, sourcePlayersStats } = await exportFromAppsScript(sourceUrl);
  console.log(`Fetched ${matches.length} match(es) and ${players.length} roster player(s) from Google Sheet.`);

  if (args.dryRun || !args.target) {
    console.log('\nRunning local D1 dry-run import & balance parity verification...');
    const db = createLocalD1(':memory:');
    const env = {
      DB: db,
      ADMIN_USER: 'durga',
      ADMIN_PASSWORD: 'petals',
      SESSION_SECRET: 'dry-run-secret-0123456789',
      ADMIN_BYPASS: 'admin_009',
      BACKUP_KEY: 'dry-run-backup'
    };

    try {
      const loginRes = await worker.fetch(new Request('https://local.test/', {
        method: 'POST',
        body: JSON.stringify({ action: 'adminLogin', username: 'durga', password: 'petals' })
      }), env);
      const { token } = await loginRes.json();

      const impRes = await worker.fetch(new Request('https://local.test/', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        body: JSON.stringify({ action: 'importSnapshot', players, matches })
      }), env);
      const imp = await impRes.json();
      if (imp.error) throw new Error(imp.error);
      console.log('Import summary:', JSON.stringify(imp));

      const tgtPlayersRes = await worker.fetch(new Request('https://local.test/?action=players'), env);
      const tgtMatchesRes = await worker.fetch(new Request('https://local.test/?action=matches'), env);
      const tgtPlayers = (await tgtPlayersRes.json()).players || [];
      const tgtMatches = (await tgtMatchesRes.json()).matches || [];

      const diffs = verifyParity(sourcePlayersStats, tgtPlayers, matches, tgtMatches);
      if (diffs.length > 0) {
        console.error('\nPARITY DIFFS FOUND:');
        diffs.forEach(d => console.error('  - ' + d));
        process.exit(1);
      }
      console.log(`\nPARITY OK: 100% match across ${matches.length} match(es) and ${tgtPlayers.length} player(s) with 0 balance discrepancies.`);
    } finally {
      db.close();
    }
    return;
  }

  if (!args.token) {
    console.error('ERROR: Provide --token=<ORGANIZER_TOKEN> when importing to --target');
    process.exit(1);
  }

  console.log(`\nImporting snapshot into ${args.target}...`);
  const imp = await fetchJson(args.target, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain', Authorization: `Bearer ${args.token}` },
    body: JSON.stringify({ action: 'importSnapshot', players, matches })
  });
  if (imp.error) throw new Error(imp.error);
  console.log('Import summary:', JSON.stringify(imp));

  const [tgtPlayersRes, tgtMatchesRes] = await Promise.all([
    fetchJson(`${args.target}?action=players`),
    fetchJson(`${args.target}?action=matches`)
  ]);
  const diffs = verifyParity(sourcePlayersStats, tgtPlayersRes.players || [], matches, tgtMatchesRes.matches || []);
  if (diffs.length > 0) {
    console.error('\nPARITY DIFFS FOUND:');
    diffs.forEach(d => console.error('  - ' + d));
    process.exit(1);
  }
  console.log(`\nLIVE MIGRATION PARITY OK: 0 discrepancies across ${matches.length} match(es) and ${(tgtPlayersRes.players || []).length} player(s).`);
}

main().catch(err => {
  console.error('Migration failed:', err.message);
  process.exit(1);
});
