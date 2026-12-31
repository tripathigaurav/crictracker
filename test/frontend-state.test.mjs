// ============================================================
// CricTracker v2 — Frontend State Machine & Reminder Unit Tests
// Runs the actual app.js in a Node VM sandbox with lightweight DOM mocks.
// Run: npm run test:frontend
// ============================================================

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_JS_PATH = path.resolve(__dirname, '../app.js');

function loadAppSandbox() {
  const elements = new Map();

  function makeEl(id = '') {
    return {
      id,
      value: '',
      innerHTML: '',
      textContent: '',
      style: { display: '' },
      dataset: {},
      checked: false,
      open: false,
      classList: {
        _set: new Set(),
        add(c) { this._set.add(c); },
        remove(c) { this._set.delete(c); },
        toggle(c, v) { if (v === undefined) { if (this._set.has(c)) this._set.delete(c); else this._set.add(c); } else if (v) this._set.add(c); else this._set.delete(c); },
        contains(c) { return this._set.has(c); }
      },
      addEventListener() {},
      setAttribute() {},
      removeAttribute() {},
      close() { this.open = false; },
      showModal() { this.open = true; },
      querySelector() { return null; },
      querySelectorAll() { return []; }
    };
  }

  for (const id of [
    'total-cost', 'split-cost-section', 'reconcile-bar',
    'pay-tally-strip', 'pay-confirm-modal', 'share-modal', 'share-btn-remind'
  ]) {
    elements.set(id, makeEl(id));
  }
  const equalRadio = makeEl('radio-equal');
  const exactRadio = makeEl('radio-exact');

  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    URLSearchParams,
    Date,
    Math,
    JSON,
    Number,
    String,
    Array,
    Object,
    Set,
    Map,
    encodeURIComponent,
    decodeURIComponent,
    navigator: { userAgent: 'Mozilla/5.0' },
    location: { hash: '#/', origin: 'https://tripathigaurav.github.io', pathname: '/crictracker/' },
    window: null,
    history: { replaceState() {} },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    requestAnimationFrame: (fn) => fn(),
    document: {
      getElementById: (id) => elements.get(id) || null,
      querySelector: (sel) => {
        if (sel === 'input[name="split-mode"][value="equal"]') return equalRadio;
        if (sel === 'input[name="split-mode"][value="exact"]') return exactRadio;
        return null;
      },
      querySelectorAll: () => [],
      addEventListener() {},
      createElement: () => ({ textContent: '', innerHTML: '' })
    }
  };
  sandbox.window = sandbox;
  sandbox.window.addEventListener = () => {};
  sandbox.window.matchMedia = () => ({ matches: false });

  const code = fs.readFileSync(APP_JS_PATH, 'utf8');
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox, { filename: 'app.js' });
  return { sandbox, elements, equalRadio, exactRadio };
}

test('app.js loads cleanly and resets all match state on switch (no cost/split leak)', () => {
  const { sandbox, elements, equalRadio, exactRadio } = loadAppSandbox();

  // Simulate dirty state from Match A (exact split, unsaved cost, editing open)
  elements.get('total-cost').value = '1200';
  elements.get('split-cost-section').dataset.editing = 'true';
  exactRadio.checked = true;
  equalRadio.checked = false;
  elements.get('reconcile-bar').style.display = '';
  elements.get('reconcile-bar').innerHTML = '<div>stale</div>';

  vm.runInContext(`
    _lastPersistedCost = 1200;
    _costBlockedValue = 1200;
    _currentMatch = { matchId: 'matchA', totalCost: 1200, splitMode: 'exact' };
    _costSaveTimer = setTimeout(() => {}, 10000);
    resetMatchViewState();
  `, sandbox);

  assert.equal(elements.get('total-cost').value, '');
  assert.equal(elements.get('split-cost-section').dataset.editing, '');
  assert.equal(equalRadio.checked, true);
  assert.equal(elements.get('reconcile-bar').style.display, 'none');
  assert.equal(elements.get('reconcile-bar').innerHTML, '');
  assert.equal(vm.runInContext('_lastPersistedCost', sandbox), null);
  assert.equal(vm.runInContext('_costBlockedValue', sandbox), null);
  assert.equal(vm.runInContext('_costSaveTimer', sandbox), null);
  assert.equal(vm.runInContext('_currentMatch', sandbox), null);
});

test('3-state helpers work for both v2 Worker and legacy Apps Script payloads', () => {
  const { sandbox } = loadAppSandbox();

  // v2 match
  const v2Match = {
    matchId: 'm1',
    totalCost: 1200,
    splitMode: 'equal',
    players: [
      { name: 'Rahul', amountOwed: 300, paymentStatus: 'verified', verifiedPaid: 300, due: 0, paid: true },
      { name: 'Amit', amountOwed: 300, paymentStatus: 'claimed', verifiedPaid: 0, due: 300, claimedAmount: 300, paid: false },
      { name: 'Vikram', amountOwed: 300, paymentStatus: 'partial', verifiedPaid: 100, due: 200, paid: false },
      { name: 'Suresh', amountOwed: 300, paymentStatus: 'unpaid', verifiedPaid: 0, due: 300, paid: false, rejected: true }
    ]
  };
  assert.equal(sandbox.getPlayerPaymentStatus(v2Match, v2Match.players[0]), 'verified');
  assert.equal(sandbox.getPlayerPaymentStatus(v2Match, v2Match.players[1]), 'claimed');
  assert.equal(sandbox.getPlayerPaymentStatus(v2Match, v2Match.players[2]), 'partial');
  assert.equal(sandbox.getPlayerPaymentStatus(v2Match, v2Match.players[3]), 'unpaid');
  assert.equal(sandbox.getPlayerDue(v2Match, v2Match.players[2]), 200);

  // Legacy Apps Script match (no paymentStatus / due / verifiedPaid)
  const legacyMatch = {
    matchId: 'm2',
    totalCost: 600,
    splitMode: 'equal',
    players: [
      { name: 'A', amountOwed: 300, paid: true },
      { name: 'B', amountOwed: 300, paid: false }
    ]
  };
  assert.equal(sandbox.getPlayerPaymentStatus(legacyMatch, legacyMatch.players[0]), 'verified');
  assert.equal(sandbox.getPlayerPaymentStatus(legacyMatch, legacyMatch.players[1]), 'unpaid');
  assert.equal(sandbox.getPlayerDue(legacyMatch, legacyMatch.players[0]), 0);
  assert.equal(sandbox.getPlayerDue(legacyMatch, legacyMatch.players[1]), 300);
});

test('WhatsApp pending reminder excludes verified & claimed players and flags rejected claims', () => {
  const { sandbox } = loadAppSandbox();
  const match = {
    matchId: 'm_sep14',
    date: '2026-09-14',
    payTo: 'Gaurav',
    payToUPI: '9876543210',
    totalCost: 1200,
    splitMode: 'equal',
    players: [
      { name: 'Rahul', amountOwed: 300, paymentStatus: 'verified', verifiedPaid: 300, due: 0, paid: true },
      { name: 'Amit', amountOwed: 300, paymentStatus: 'claimed', verifiedPaid: 0, due: 300, claimedAmount: 300, paid: false },
      { name: 'Vikram', amountOwed: 300, paymentStatus: 'partial', verifiedPaid: 100, due: 200, paid: false },
      { name: 'Suresh', amountOwed: 300, paymentStatus: 'unpaid', verifiedPaid: 0, due: 300, paid: false, rejected: true }
    ]
  };

  const rem = sandbox.buildPendingReminderContent(match);
  assert.equal(rem.pendingCount, 2);
  assert.ok(!rem.msg.includes('Rahul'), 'should not remind confirmed player');
  assert.ok(!rem.msg.includes('Amit'), 'should not remind player awaiting bank check');
  assert.ok(rem.msg.includes('Vikram — ₹200'), 'should include partial balance due');
  assert.ok(rem.msg.includes('Suresh — ₹300 (not received yet — please recheck)'), 'should flag rejected claim gently');
  assert.ok(rem.msg.includes('9876543210'), 'should include collector UPI');
  assert.ok(rem.msg.includes('#/match/m_sep14'), 'should include player match link');

  const fullShare = sandbox.buildShareContent(match);
  assert.ok(fullShare.msg.includes('Confirmed (1)'));
  assert.ok(fullShare.msg.includes('Marked paid / checking (1)'));
  assert.ok(fullShare.msg.includes('Pending (2)'));

  const nudgeRejected = sandbox.buildSinglePlayerNudge(match, match.players[3]);
  assert.ok(nudgeRejected.includes('recheck'));
  const nudgeNormal = sandbox.buildSinglePlayerNudge(match, match.players[2]);
  assert.ok(nudgeNormal.includes('₹200'));
});

test('Stats filter & sort preserve active sort key and filter Has Dues accurately', () => {
  const { sandbox } = loadAppSandbox();
  const players = [
    { name: 'Zara', matches: 5, totalOwed: 1500, totalPaid: 1500, outstanding: 0 },
    { name: 'Amit', matches: 2, totalOwed: 600, totalPaid: 100, outstanding: 500 },
    { name: 'Rahul', matches: 8, totalOwed: 2400, totalPaid: 2200, outstanding: 200 }
  ];

  vm.runInContext(`_statsFilter = 'dues'; _statsSortKey = 'outstanding'; _statsSortAsc = false;`, sandbox);
  const res = sandbox.applyStatsSortAndFilter(players);
  assert.equal(res.length, 2);
  assert.equal(res[0].name, 'Amit');
  assert.equal(res[1].name, 'Rahul');

  vm.runInContext(`_statsFilter = 'all'; _statsSortKey = 'name'; _statsSortAsc = true;`, sandbox);
  const alpha = sandbox.applyStatsSortAndFilter(players);
  assert.deepEqual(Array.from(alpha.map(p => p.name)), ['Amit', 'Rahul', 'Zara']);

  vm.runInContext(`_statsSearchQuery = 'rah';`, sandbox);
  const searched = sandbox.applyStatsSortAndFilter(players);
  assert.deepEqual(Array.from(searched.map(p => p.name)), ['Rahul']);
});

test('organizer Stats cards render with dues, without crashing on odd names', () => {
  const { sandbox } = loadAppSandbox();
  vm.runInContext(`getAdminBypass = () => 'x'; escapeHtml = s => String(s);`, sandbox);
  const html = sandbox.renderStatCard({ name: "D'Souza", playerId: 'p1', matches: 2, totalOwed: 500, totalPaid: 0, outstanding: 500 });
  assert.ok(html.includes('data-stats-nudge="D&#39;Souza"'));
  assert.ok(html.includes('data-stats-due="500"'));
});

test('app ships no organizer credentials', () => {
  const { sandbox } = loadAppSandbox();
  const gate = sandbox.getAdminGateConfig();
  assert.equal(gate.user + gate.pass + gate.token, '');
});

test('adjusted share maths and WhatsApp text', () => {
  const { sandbox } = loadAppSandbox();
  const match = {
    matchId: 'm', date: '2026-12-31', payTo: 'Gaurav', totalCost: 4000, splitMode: 'equal', perPlayerCost: 423,
    players: [{ name: 'Half', amountOwed: 200, fixed: true, due: 200 },
      ...Array.from({ length: 9 }, (_, i) => ({ name: `P${i}`, amountOwed: 423, due: 423 }))]
  };
  assert.equal(sandbox.expectedPerPlayer(match), 423);
  assert.equal(sandbox.halfShare(match), 200);
  assert.equal(sandbox.getPlayerOwed(match, match.players[0]), 200);
  assert.equal(sandbox.isSplitStale(match), false);
  const share = sandbox.buildShareContent(match).msg;
  assert.ok(share.includes('₹423 per player'));
  assert.ok(share.includes('Different share: Half ₹200'));
});

test('Excel stats: totals, one column per match, and names cannot run as formulas', () => {
  const { sandbox } = loadAppSandbox();
  const csv = sandbox.buildStatsCsv({
    matches: [{ id: 'm3', date: '2026-12-31' }, { id: 'm2', date: '2026-12-31' }, { id: 'm1', date: '2026-12-24' }],
    players: [{ id: 'a', name: 'Duke' }, { id: 'b', name: '=1+1' }, { id: 'c', name: 'Singh, "R"' }],
    flatPayments: [
      { matchId: 'm1', playerId: 'a', amountOwed: 400, verifiedPaid: 400, due: 0 },
      { matchId: 'm3', playerId: 'a', amountOwed: 200, verifiedPaid: 0, due: 200 },
      { matchId: 'm2', playerId: 'b', amountOwed: 423, verifiedPaid: 0, claimedAmount: 400, due: 423 }
    ]
  });
  assert.deepEqual(csv.split('\r\n'), [
    'Player,Matches,Total share,Paid,Checking,Still due,2026-12-24,2026-12-31,2026-12-31 (2)',
    'Duke,2,600,400,0,200,400,,200',
    "'=1+1,1,423,0,400,23,,423,",
    '"Singh, ""R""",0,0,0,0,0,,,'
  ]);
});

test('money marked paid shows as Checking, not Due, and is not chased', () => {
  const { sandbox } = loadAppSandbox();
  vm.runInContext(`getAdminBypass = () => 'x'; escapeHtml = s => String(s);`, sandbox);
  const card = p => sandbox.renderStatCard({ name: 'Biplav', playerId: 'p', matches: 2, totalOwed: 507, totalPaid: 0, outstanding: 507, ...p });
  const some = card({ claimedTotal: 271 });
  assert.ok(some.includes('Checking') && some.includes('₹271') && some.includes('data-stats-due="236"'));
  assert.ok(!card({ claimedTotal: 507 }).includes('data-stats-nudge'));
  assert.ok(!card({ claimedTotal: 0 }).includes('Checking'));
});
