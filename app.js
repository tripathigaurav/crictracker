// ============================================================
// CricTracker — Frontend App
// ============================================================

const APP_VERSION = '2.5.0';

function haptic(pattern) {
  try { if (navigator.vibrate) navigator.vibrate(pattern); } catch (e) {}
}
const HAPTIC = { tick: 10, confirm: 30, success: [50, 30, 50] };

let _appBusyDepth = 0;

function setAppBusy(active, message = 'Loading…') {
  const overlay = document.getElementById('app-busy');
  const text = document.getElementById('app-busy-text');
  const app = document.getElementById('app');
  if (!overlay) return;
  if (active) {
    _appBusyDepth++;
    if (text) text.textContent = message;
    overlay.hidden = false;
    overlay.setAttribute('aria-busy', 'true');
    app?.classList.add('app-is-busy');
  } else {
    _appBusyDepth = Math.max(0, _appBusyDepth - 1);
    if (_appBusyDepth === 0) {
      overlay.hidden = true;
      overlay.setAttribute('aria-busy', 'false');
      app?.classList.remove('app-is-busy');
    }
  }
}

function clearAppBusy() {
  _appBusyDepth = 0;
  const overlay = document.getElementById('app-busy');
  const app = document.getElementById('app');
  if (overlay) {
    overlay.hidden = true;
    overlay.setAttribute('aria-busy', 'false');
  }
  app?.classList.remove('app-is-busy');
}

async function withBusy(message, fn) {
  setAppBusy(true, message);
  try {
    return await fn();
  } finally {
    setAppBusy(false);
  }
}

function setBtnBusy(btn, active, busyText, idleText) {
  if (!btn) return;
  btn.disabled = active;
  if (busyText && idleText) btn.textContent = active ? busyText : idleText;
}

const API_URL = (typeof CRICKET_API_URL !== 'undefined') ? CRICKET_API_URL : '';
const WRITE_ACTIONS = new Set([
  'createMatch', 'checkIn', 'checkInBatch', 'removePlayer', 'lockMatch', 'deleteMatch',
  'setPlayerAmount', 'renamePlayer', 'deletePlayer', 'addPlayer',
  'verifyPaid', 'verifyAllClaimed', 'verifyClaims', 'rejectClaim', 'reversePayment'
]);
const UPI_VPA_RE = /^[\w.\-]{2,}@[a-z]{2,}$/i;
const UPI_PHONE_RE = /^\d{10}$/;

function isValidPayInput(raw) {
  const value = raw.trim();
  return UPI_VPA_RE.test(value) || UPI_PHONE_RE.test(value);
}

// --- State ---
let _apiV2 = false;
let _homeFilter = 'all';
let _statsFilter = 'all';
let _payConfirmTarget = null;
let currentMatchId = null;
let _currentMatch = null;
let _costSaveTimer = null;
let _lastPersistedCost = null;
let _costBlockedValue = null;
let _loadGeneration = 0;
let _knownPlayers = [];
let _knownPlayersPromise = null;
let _suggestionIndex = -1;
let _payToSuggestionIndex = -1;
let _writeToken = null;
let _canWrite = true;
const _markPaidPending = new Set();
let _checkInPending = false;
const _pickerSelectedMatch = new Set();
const _pickerSelectedNew = new Set();
let _cloneSourceId = null;
let _returnTo = null;
let _matchListCache = null;
let _matchListCacheTime = 0;
const MATCH_LIST_CACHE_MS = 15000;
let _warmMatchesPromise = null;
let _playersCacheTime = 0;
const PLAYERS_CACHE_MS = 30000;
const _matchDetailCache = {};
const MATCH_DETAIL_CACHE_MS = 15000;
const PAID_UNDO_TOAST_MS = 8000;
const IS_MOBILE = /Android|iPhone|iPad|iPod/i.test(navigator.userAgent);

function debounce(fn, ms) {
  let timer;
  return (...args) => {
    clearTimeout(timer);
    timer = setTimeout(() => fn(...args), ms);
  };
}

function writeTokenKey(matchId) {
  return 'w_' + matchId;
}

function getWriteToken(matchId) {
  if (!matchId) return null;
  if (_writeToken && currentMatchId === matchId) return _writeToken;
  try {
    return localStorage.getItem(writeTokenKey(matchId))
      || sessionStorage.getItem(writeTokenKey(matchId))
      || null;
  } catch (e) {
    return null;
  }
}

const ADMIN_BYPASS_KEY = 'admin_bypass';

// Signed-in organizers can look at the app as a player without signing out
const PLAYER_VIEW_KEY = 'view_as_player';

function isPlayerViewForced() {
  try { return localStorage.getItem(PLAYER_VIEW_KEY) === '1'; } catch (e) { return false; }
}

function setPlayerViewForced(on) {
  try {
    if (on) localStorage.setItem(PLAYER_VIEW_KEY, '1');
    else localStorage.removeItem(PLAYER_VIEW_KEY);
  } catch (e) {}
}

function refreshAfterModeChange() {
  updateModeBadge();
  updateAdminButton();
  const hash = window.location.hash || '#/';
  if (hash === '#/new' && !getAdminBypass()) return navigate('#/');
  if (currentMatchId) {
    const section = document.getElementById('split-cost-section');
    if (section) section.dataset.editing = '';
    loadMatch(currentMatchId, { silent: true });
  } else if (hash === '#/stats') {
    loadStats();
  }
}

function switchToOrganizer() {
  if (isPlayerViewForced()) {
    setPlayerViewForced(false);
    if (getAdminBypass()) {
      refreshAfterModeChange();
      showToast('Organizer view');
      return;
    }
  }
  openAdminModal();
}

function switchToPlayer() {
  setPlayerViewForced(true);
  closeAdminModal();
  refreshAfterModeChange();
  showToast('Player view. Tap Player at the top to switch back');
}

function storeAdminBypass(token) {
  if (!token) return;
  setPlayerViewForced(false);
  try {
    localStorage.setItem(ADMIN_BYPASS_KEY, token);
  } catch (e) {}
  try {
    sessionStorage.setItem(ADMIN_BYPASS_KEY, token);
  } catch (e) {}
}

function clearAdminBypass() {
  setPlayerViewForced(false);
  try {
    localStorage.removeItem(ADMIN_BYPASS_KEY);
  } catch (e) {}
  try {
    sessionStorage.removeItem(ADMIN_BYPASS_KEY);
  } catch (e) {}
}

function getAdminBypass() {
  if (isPlayerViewForced()) return null;
  try {
    return localStorage.getItem(ADMIN_BYPASS_KEY)
      || sessionStorage.getItem(ADMIN_BYPASS_KEY)
      || null;
  } catch (e) {
    try {
      return sessionStorage.getItem(ADMIN_BYPASS_KEY) || null;
    } catch (e2) {
      return null;
    }
  }
}

function updateAdminButton() {
  const isOrganizer = !!getAdminBypass();
  const show = (id, on) => {
    const el = document.getElementById(id);
    if (el) el.style.display = on ? '' : 'none';
  };
  show('btn-admin', isOrganizer);
  show('readonly-pill', !isOrganizer);
  show('home-organizer-link', !isOrganizer);
  show('btn-info-organizer', !isOrganizer);
  show('btn-export-backup', isOrganizer);
  document.body?.classList.toggle('is-organizer', isOrganizer);

  const sub = document.getElementById('home-hero-sub');
  if (sub) {
    sub.textContent = isOrganizer
      ? 'Create matches, split the cost, confirm payments'
      : 'Tap a match to check in or mark your payment';
  }
  updateStatsAddPlayerVisibility();
  updateNewMatchFabVisibility();
}

function getOrganizerUrl() {
  return `${window.location.origin}${window.location.pathname}#/organizer`;
}

async function copyOrganizerLink() {
  try {
    await navigator.clipboard.writeText(getOrganizerUrl());
    showToast('Organizer link copied! It still asks for the password');
  } catch (e) {
    showToast('Could not copy link', 'error');
  }
}

// --- "Which player am I?" (remembered on this device) ---
const MY_NAME_KEY = 'my_player_name';

function getMyName() {
  try { return localStorage.getItem(MY_NAME_KEY) || ''; } catch (e) { return ''; }
}

function setMyName(name) {
  try {
    if (name) localStorage.setItem(MY_NAME_KEY, name);
    else localStorage.removeItem(MY_NAME_KEY);
  } catch (e) {}
  if (_currentMatch) {
    renderMeCard(_currentMatch);
    renderPlayerList(_currentMatch);
  }
}

function isMe(name) {
  const mine = normalizePlayerKey(getMyName());
  return !!mine && normalizePlayerKey(name) === mine;
}

function renderMeCard(match) {
  const card = document.getElementById('me-card');
  if (!card) return;
  if (_canWrite || !match) {
    card.style.display = 'none';
    card.innerHTML = '';
    return;
  }
  card.style.display = '';

  const players = match.players || [];
  const myName = getMyName();
  const me = players.find(p => isMe(p.name));

  if (!me && !myName) {
    const chips = [...players]
      .sort((x, y) => x.name.localeCompare(y.name))
      .map(p => `<button type="button" class="picker-chip" data-me-pick="${escapeAttr(p.name)}">${escapeHtml(p.name)}</button>`)
      .join('');
    card.innerHTML = `
      <div class="me-title">${players.length ? 'Which one is you?' : 'Playing this match?'}</div>
      <div class="me-sub">${players.length ? 'Tap your name to see your share. This phone will remember it.' : 'Add your name to check in.'}</div>
      ${chips ? `<div class="me-chips">${chips}</div>` : ''}
      ${match.totalCost > 0
        ? '<div class="me-sub me-note">Not on the list? Ask the organizer to add you.</div>'
        : `<button type="button" class="me-link" data-me-action="add">${players.length ? "I'm not on the list" : 'Add my name'}</button>`}`;
    return;
  }

  const change = '<button type="button" class="me-link" data-me-action="change">Not you?</button>';
  if (!me && match.totalCost > 0) {
    card.innerHTML = `
      <div class="me-title">Hi ${escapeHtml(myName)}</div>
      <div class="me-sub">You're not on this match. Ask the organizer to add you.</div>
      ${change}`;
    return;
  }
  if (!me) {
    card.innerHTML = `
      <div class="me-title">Hi ${escapeHtml(myName)}</div>
      <div class="me-sub">You're not checked in for this match.</div>
      <button type="button" class="btn btn-primary btn-block" data-me-action="checkin">Check me in</button>
      ${change}`;
    return;
  }

  let sub, action = '';
  const status = getPlayerPaymentStatus(match, me);
  if (!match.totalCost) {
    sub = "You're checked in. The organizer hasn't set the cost yet.";
  } else if (status === 'verified') {
    sub = `₹${getPlayerOwed(match, me)} paid and confirmed. You're all set.`;
  } else if (status === 'claimed') {
    sub = `You marked ₹${me.claimedAmount || getPlayerDue(match, me)} as paid. Waiting for the organizer to confirm.`;
    action = '<button type="button" class="btn btn-secondary btn-block" data-me-action="pay">Undo, I haven\'t paid</button>';
  } else {
    const due = getPlayerDue(match, me);
    sub = me.rejected
      ? `The organizer couldn't find your ₹${due}. Please check and mark it again.`
      : status === 'partial'
        ? `₹${getPlayerVerifiedPaid(match, me)} confirmed, ₹${due} left to pay.`
        : `Your share is ₹${due}. Pay first, then tap below.`;
    action = `<button type="button" class="btn btn-primary btn-block" data-me-action="pay">I've paid ₹${due}</button>`;
  }
  card.innerHTML = `
    <div class="me-title">Hi ${escapeHtml(me.name)}</div>
    <div class="me-sub">${escapeHtml(sub)}</div>
    ${action}
    ${change}`;
}

function showPlayerCheckin() {
  const block = document.getElementById('checkin-block');
  if (!block) return;
  block.dataset.open = 'true';
  updateCheckinVisibility(_currentMatch);
  block.scrollIntoView({ behavior: 'smooth', block: 'center' });
  document.getElementById('checkin-name')?.focus();
}

// Once the cost is set, players only need the check-in box if they ask for it
function updateCheckinVisibility(match) {
  const block = document.getElementById('checkin-block');
  if (!block) return;
  const show = _canWrite || !(match?.totalCost > 0);
  block.style.display = show ? '' : 'none';
}

async function handleMeCardClick(e) {
  const pick = e.target.closest('[data-me-pick]');
  if (pick) return setMyName(pick.dataset.mePick);
  const btn = e.target.closest('[data-me-action]');
  if (!btn || !_currentMatch) return;
  const action = btn.dataset.meAction;
  if (action === 'change') return setMyName('');
  if (action === 'add') return showPlayerCheckin();
  if (action === 'checkin') {
    const input = document.getElementById('checkin-name');
    if (input) input.value = getMyName();
    return handleCheckIn();
  }
  if (action === 'pay') {
    const me = _currentMatch.players.find(p => isMe(p.name));
    if (me) handlePlayerRowTap(null, me.name);
  }
}

function updateStatsAddPlayerVisibility() {
  const el = document.getElementById('stats-add-player');
  if (el) el.style.display = getAdminBypass() ? '' : 'none';
}

function updateNewMatchFabVisibility() {
  const fab = document.getElementById('fab-new-match');
  if (fab) fab.style.display = getAdminBypass() ? '' : 'none';
}

function openAdminModal() {
  const modal = document.getElementById('admin-modal');
  const form = document.getElementById('admin-login-form');
  const loggedIn = document.getElementById('admin-logged-in');
  if (!modal) return;

  const isAdmin = !!getAdminBypass();
  if (form) form.style.display = isAdmin ? 'none' : '';
  if (loggedIn) loggedIn.style.display = isAdmin ? '' : 'none';

  if (!isAdmin) {
    const userInput = document.getElementById('admin-username');
    const passInput = document.getElementById('admin-password');
    if (userInput) userInput.value = '';
    if (passInput) passInput.value = '';
    clearAdminLoginError();
  }

  if (!modal.open) modal.showModal();
  if (!isAdmin) {
    const userInput = document.getElementById('admin-username');
    if (userInput) setTimeout(() => userInput.focus(), 50);
  }
}

function closeAdminModal() {
  const modal = document.getElementById('admin-modal');
  if (modal && modal.open) modal.close();
}

function showAdminLoginError(msg) {
  const el = document.getElementById('admin-login-error');
  if (el) {
    el.textContent = msg;
    el.style.display = msg ? '' : 'none';
  }
  if (msg) showToast(msg, 'error');
}

function clearAdminLoginError() {
  showAdminLoginError('');
  const userInput = document.getElementById('admin-username');
  const passInput = document.getElementById('admin-password');
  if (userInput) userInput.classList.remove('input-error');
  if (passInput) passInput.classList.remove('input-error');
}

// Only legacy Apps Script configs define these. With the Worker, sign-in is checked on the server.
function getAdminGateConfig() {
  return {
    user: (typeof CRICKET_ADMIN_USER !== 'undefined' && CRICKET_ADMIN_USER) || '',
    pass: (typeof CRICKET_ADMIN_PASSWORD !== 'undefined' && CRICKET_ADMIN_PASSWORD) || '',
    token: (typeof CRICKET_ADMIN_TOKEN !== 'undefined' && CRICKET_ADMIN_TOKEN) || ''
  };
}

function finishAdminLogin(token) {
  storeAdminBypass(token);
  updateModeBadge();
  updateAdminButton();
  haptic(HAPTIC.success);
  showToast('Organizer mode on — stays signed in on this device');
  closeAdminModal();
  if (currentMatchId) loadMatch(currentMatchId, { silent: true });
  else if (document.getElementById('view-stats')?.style.display !== 'none') loadStats();
}

async function submitAdminLogin() {
  const userInput = document.getElementById('admin-username');
  const passInput = document.getElementById('admin-password');
  const btn = document.getElementById('admin-login-btn');
  if (!userInput || !passInput || !btn) return;

  const username = userInput.value.trim();
  const password = passInput.value;
  clearAdminLoginError();

  if (!username && !password) {
    return showAdminLoginError('Enter username and password');
  }
  if (!username) {
    userInput.classList.add('input-error');
    return showAdminLoginError('Enter your username');
  }
  if (!password) {
    passInput.classList.add('input-error');
    return showAdminLoginError('Enter your password');
  }

  setBtnBusy(btn, true, 'Logging in…', 'Log in');
  setAppBusy(true, 'Logging in…');

  const gate = getAdminGateConfig();
  function endLoginBusy() {
    setAppBusy(false);
    setBtnBusy(btn, false, 'Logging in…', 'Log in');
  }

  const userOk = !!gate.user && username.toLowerCase() === gate.user.toLowerCase();
  const passOk = !!gate.pass && password.toLowerCase() === gate.pass.toLowerCase();

  function failLogin(message, highlight = 'both') {
    endLoginBusy();
    if (highlight === 'user' || highlight === 'both') userInput.classList.add('input-error');
    if (highlight === 'pass' || highlight === 'both') passInput.classList.add('input-error');
    showAdminLoginError(message);
  }

  try {
    // Try server-side adminLogin first (Cloudflare Worker v2 issues signed HMAC token)
    const serverLogin = await api('adminLogin', { username, password }, 'POST', { silent: true });
    if (serverLogin.success && serverLogin.token) {
      endLoginBusy();
      finishAdminLogin(serverLogin.token);
      return;
    }
    if (serverLogin.error && /Invalid username or password/i.test(serverLogin.error)) {
      return failLogin('Wrong username or password — organizers only', 'both');
    }

    // Fallback for legacy Apps Script deployments that lack adminLogin
    if (userOk && passOk) {
      const check = await api('validateAdmin', { token: gate.token }, 'POST');
      if (check.error) {
        return failLogin('Network error — check connection and try again', 'both');
      }
      if (check.valid) {
        endLoginBusy();
        finishAdminLogin(gate.token);
        return;
      }
      return failLogin('Credentials OK but server rejected login — contact admin', 'both');
    }

    if (!userOk && passOk) {
      return failLogin('Wrong username — check spelling (organizers only)', 'user');
    }
    if (userOk && !passOk) {
      return failLogin('Wrong password — check spelling and try again', 'pass');
    }

    const direct = await api('validateAdmin', { token: password }, 'POST');
    if (direct.valid && userOk) {
      endLoginBusy();
      finishAdminLogin(password);
      return;
    }

    if (serverLogin.error && !serverLogin.error.includes('Unknown action')) {
      return failLogin(serverLogin.error, 'both');
    }
    return failLogin('Wrong username or password — organizers only', 'both');
  } catch (e) {
    failLogin('Network error — try again', 'both');
  }
}

function logoutAdmin() {
  if (!confirm('Log out of organizer mode?\n\nYou can sign in again with your organizer link.')) {
    return;
  }
  clearAdminBypass();
  updateModeBadge();
  updateAdminButton();
  closeAdminModal();
  showToast('Signed out — you are now in player view');
  const hash = window.location.hash || '#/';
  if (hash === '#/stats' || hash === '#/new') {
    navigate('#/');
    return;
  }
  if (currentMatchId) loadMatch(currentMatchId, { silent: true });
}

function hasWriteAccess() {
  return !!getAdminBypass();
}

function getAuthToken(matchId) {
  return getWriteToken(matchId) || getAdminBypass();
}

/** Undo uses admin bypass already accepted by validateWriteToken on the live server — no Code.gs deploy. */
function getUndoAuthToken(matchId) {
  return getAdminBypass() || getAuthToken(matchId) || getAdminGateConfig().token || null;
}

function storeWriteToken(matchId, token) {
  if (!matchId || !token) return;
  _writeToken = token;
  try {
    localStorage.setItem(writeTokenKey(matchId), token);
    sessionStorage.setItem(writeTokenKey(matchId), token);
  } catch (e) {}
}

function buildMatchHash(matchId) {
  const id = encodeURIComponent(matchId);
  const w = getWriteToken(matchId);
  return w ? `#/match/${id}?w=${encodeURIComponent(w)}` : `#/match/${id}`;
}

function parseMatchRoute(hash) {
  const rest = (hash || '').replace(/^#\/match\//, '');
  const [idPart, query] = rest.split('?');
  const matchId = decodeURIComponent((idPart || '').split('#')[0]).replace(/\/+$/, '');
  let writeToken = null;
  let adminBypass = null;
  if (query) {
    const qs = new URLSearchParams(query);
    writeToken = qs.get('w');
    adminBypass = qs.get('a');
  }
  return { matchId, writeToken, adminBypass };
}

// --- API Helper ---
async function api(action, params = {}, method = 'GET', opts = {}) {
  if (!API_URL || API_URL.includes('YOUR_APPS_SCRIPT')) {
    return { error: 'Backend not configured. Copy config.example.js to config.js and set your Apps Script URL.' };
  }
  try {
    let payload = { ...params };
    const authToken = payload.writeToken
      || (payload.matchId ? getAuthToken(payload.matchId) : null)
      || getAdminBypass();
    if (method === 'POST' && WRITE_ACTIONS.has(action) && authToken) {
      payload.writeToken = authToken;
    }
    let resp;
    if (method === 'GET') {
      const qs = new URLSearchParams({ action, ...payload }).toString();
      const headers = {};
      if (opts.auth && authToken) headers.Authorization = `Bearer ${authToken}`;
      resp = await fetch(`${API_URL}?${qs}`, { redirect: 'follow', headers });
    } else {
      const headers = { 'Content-Type': 'text/plain' };
      if (WRITE_ACTIONS.has(action) && authToken) {
        headers.Authorization = `Bearer ${authToken}`;
      }
      resp = await fetch(API_URL, {
        method: 'POST',
        redirect: 'follow',
        headers,
        body: JSON.stringify({ action, ...payload })
      });
    }
    const text = await resp.text();
    try {
      const parsed = JSON.parse(text);
      if (parsed && parsed.apiVersion === 2) _apiV2 = true;
      return parsed;
    }
    catch (e) { return { error: 'Server returned invalid response' }; }
  } catch (err) {
    console.error('API error:', err);
    if (!opts.silent) showToast('Network error. Please try again.', 'error');
    return { error: err.message };
  }
}

// --- Routing ---
function navigate(hash) {
  window.location.hash = hash;
}

function goBack() {
  navigate(_returnTo || '#/');
}

function goHome() {
  navigate('#/');
}

function setPageTitle(text) {
  const el = document.getElementById('page-title-text');
  if (el) el.textContent = text;
}

function todayISO() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function warmApiContainer() {
  if (!API_URL || API_URL.includes('YOUR_APPS_SCRIPT')) return Promise.resolve();
  if (_matchListCache && Date.now() - _matchListCacheTime < MATCH_LIST_CACHE_MS) {
    return Promise.resolve();
  }
  if (_warmMatchesPromise) return _warmMatchesPromise;
  _warmMatchesPromise = (async () => {
    try {
      const resp = await fetch(`${API_URL}?action=matches`, { redirect: 'follow' });
      const data = JSON.parse(await resp.text());
      if (data.matches) {
        _matchListCache = data.matches;
        _matchListCacheTime = Date.now();
      }
    } catch (e) {}
    finally {
      _warmMatchesPromise = null;
    }
  })();
  return _warmMatchesPromise;
}

function initSplash() {
  warmApiContainer();

  const splash = document.getElementById('splash');
  const app = document.getElementById('app');
  if (!splash) {
    if (app) app.classList.add('app-ready');
    return;
  }

  try {
    if (sessionStorage.getItem('splash_seen')) {
      splash.remove();
      app.classList.add('app-ready');
      return;
    }
  } catch (e) {}

  if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
    try { sessionStorage.setItem('splash_seen', '1'); } catch (e) {}
    splash.remove();
    app.classList.add('app-ready');
    return;
  }

  const minMs = 500;
  const maxMs = 2500;
  const start = Date.now();
  let finished = false;

  function finish() {
    if (finished) return;
    finished = true;
    const wait = Math.max(0, minMs - (Date.now() - start));
    setTimeout(() => {
      try { sessionStorage.setItem('splash_seen', '1'); } catch (e) {}
      splash.classList.add('splash-exit');
      app.classList.add('app-ready');
      const removeSplash = () => { if (splash.parentNode) splash.remove(); };
      splash.addEventListener('transitionend', removeSplash, { once: true });
      setTimeout(removeSplash, 450);
    }, wait);
  }

  if (document.readyState === 'complete') {
    finish();
  } else {
    window.addEventListener('load', finish, { once: true });
  }
  setTimeout(finish, maxMs);
}

function updateModeBadge() {
  const badge = document.getElementById('mode-badge');
  if (!badge) return;

  const isGlobalAdmin = !!getAdminBypass();

  if (isGlobalAdmin) {
    badge.style.display = 'none';
    updateAdminButton();
    return;
  }

  badge.style.display = 'none';
  updateAdminButton();
}

function resetMatchViewState() {
  clearTimeout(_costSaveTimer);
  _costSaveTimer = null;
  _lastPersistedCost = null;
  _costBlockedValue = null;
  _currentMatch = null;
  const costInput = document.getElementById('total-cost');
  if (costInput) {
    costInput.value = '';
    costInput.oninput = null;
    costInput.onblur = null;
  }
  const splitSection = document.getElementById('split-cost-section');
  if (splitSection) splitSection.dataset.editing = '';
  const equalRadio = document.querySelector('input[name="split-mode"][value="equal"]');
  if (equalRadio) equalRadio.checked = true;
  const reconcileBar = document.getElementById('reconcile-bar');
  if (reconcileBar) { reconcileBar.style.display = 'none'; reconcileBar.innerHTML = ''; }
  const tallyStrip = document.getElementById('pay-tally-strip');
  if (tallyStrip) { tallyStrip.style.display = 'none'; tallyStrip.innerHTML = ''; }
  const meCard = document.getElementById('me-card');
  if (meCard) { meCard.style.display = 'none'; meCard.innerHTML = ''; }
  const checkinBlock = document.getElementById('checkin-block');
  if (checkinBlock) checkinBlock.dataset.open = '';
  closePayConfirmModal();
}

async function handleRoute() {
  closeInfoModal();
  closeShareMenu();
  closePayConfirmModal();
  clearTimeout(_costSaveTimer);
  _costSaveTimer = null;
  _loadGeneration++;

  const hash = window.location.hash || '#/';

  // Admin token validation — runs before any view transition
  if (hash.startsWith('#/admin_')) {
    const token = hash.replace(/^#\//, '');
    const check = await api('validateAdmin', { token }, 'POST');
    if (check.valid) {
      storeAdminBypass(token);
      updateModeBadge();
      showToast('Admin mode on — open any match');
    } else {
      showToast('Invalid admin token', 'error');
    }
    navigate('#/');
    return;
  }

  const applyRoute = () => {
    clearAppBusy();
    if (!hash.startsWith('#/match/')) {
      currentMatchId = null;
      _returnTo = null;
    }
    const views = document.querySelectorAll('.view');
    views.forEach(v => { v.style.display = 'none'; v.classList.remove('view-enter'); });

    const backBtn = document.getElementById('btn-back');
    const statsBtn = document.getElementById('btn-stats');

    backBtn.style.display = 'none';
    statsBtn.style.display = '';
    setPageTitle('CricTracker');

    hideSuggestions();
    updateModeBadge();

    let activeView;
    if (hash === '#/' || hash === '#' || hash === '') {
      activeView = document.getElementById('view-home');
      activeView.style.display = '';
      loadMatches();
    } else if (hash === '#/organizer') {
      activeView = document.getElementById('view-home');
      activeView.style.display = '';
      loadMatches();
      history.replaceState(null, '', '#/');
      if (getAdminBypass()) showToast('You are already signed in as organizer');
      else switchToOrganizer();
    } else if (hash === '#/new') {
      if (!getAdminBypass()) {
        showToast('Only organizers can do this — sign in first', 'error');
        activeView = document.getElementById('view-home');
        activeView.style.display = '';
        loadMatches();
        history.replaceState(null, '', '#/');
      } else {
        activeView = document.getElementById('view-new');
        activeView.style.display = '';
        backBtn.style.display = '';
        setPageTitle('New Match');
        document.getElementById('match-date').value = todayISO();
        document.getElementById('pay-to').value = '';
        document.getElementById('pay-upi').value = '';
        hidePayToSuggestions();
        const costField = document.getElementById('new-match-cost');
        if (costField) costField.value = '';
        const accentPicker = document.getElementById('accent-picker');
        if (accentPicker) {
          accentPicker.querySelectorAll('.accent-swatch').forEach(s => s.classList.remove('active'));
          accentPicker.querySelector('[data-color=""]')?.classList.add('active');
        }
        _pickerSelectedNew.clear();
        renderNewMatchPickerTags();
        const cloneId = _cloneSourceId;
        _cloneSourceId = null;
        if (cloneId) {
          document.getElementById('btn-repeat-match').style.display = 'none';
          window.scrollTo(0, 0); // Clone sits low on the page; the date is at the top
          prefillFromMatch(cloneId);
        } else {
          ensureKnownPlayers();
          updateRepeatMatchButton();
        }
      }
    } else if (hash.startsWith('#/match/')) {
      resetMatchViewState();
      activeView = document.getElementById('view-match');
      activeView.style.display = '';
      backBtn.style.display = '';
      setPageTitle('Match');
      const route = parseMatchRoute(hash);
      currentMatchId = route.matchId;
      if (route.adminBypass) storeAdminBypass(route.adminBypass);
      if (route.writeToken) {
        storeWriteToken(route.matchId, route.writeToken);
      } else if (!getAdminBypass()) {
        const stored = getWriteToken(route.matchId);
        if (stored) history.replaceState(null, '', buildMatchHash(route.matchId));
      }
      loadMatch(currentMatchId);
    } else if (hash === '#/stats') {
      activeView = document.getElementById('view-stats');
      activeView.style.display = '';
      backBtn.style.display = '';
      statsBtn.style.display = 'none';
      setPageTitle('Player Stats');
      loadStats();
    } else {
      activeView = document.getElementById('view-home');
      activeView.style.display = '';
      loadMatches();
    }

    if (activeView) {
      requestAnimationFrame(() => activeView.classList.add('view-enter'));
    }
  };

  if (document.startViewTransition) {
    document.startViewTransition(applyRoute);
  } else {
    applyRoute();
  }
}

window.addEventListener('hashchange', handleRoute);
window.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden' && _costSaveTimer) {
    clearTimeout(_costSaveTimer);
    _costSaveTimer = null;
    saveCost();
  }
});
function applyAppVersion() {
  const label = `v${APP_VERSION}`;
  const infoVer = document.getElementById('info-version');
  const creditVer = document.getElementById('credit-version');
  if (infoVer) infoVer.textContent = label;
  if (creditVer) creditVer.textContent = label;
}

function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) return;
  navigator.serviceWorker.register(`./sw.js?v=${encodeURIComponent(APP_VERSION)}`).catch(() => {});
}

window.addEventListener('DOMContentLoaded', () => {
  applyAppVersion();
  registerServiceWorker();
  setupEventDelegation();
  setupCheckinInput();
  setupPayToInput();
  initCheckinTabBar();
  initSplash();
  updateAdminButton();
  handleRoute();

  // iOS Safari back-forward cache: refresh organizer/FAB state after swipe-back
  window.addEventListener('pageshow', (e) => {
    if (e.persisted) updateAdminButton();
  });

  const adminPassword = document.getElementById('admin-password');
  if (adminPassword) {
    adminPassword.addEventListener('input', clearAdminLoginError);
    adminPassword.addEventListener('keydown', e => {
      if (e.key === 'Enter') { e.preventDefault(); submitAdminLogin(); }
    });
  }
  const adminUsername = document.getElementById('admin-username');
  if (adminUsername) adminUsername.addEventListener('input', clearAdminLoginError);
  if (adminUsername) adminUsername.addEventListener('keydown', e => {
    if (e.key === 'Enter') {
      e.preventDefault();
      const pass = document.getElementById('admin-password');
      if (pass) pass.focus();
    }
  });

  const renameInput = document.getElementById('rename-input');
  if (renameInput) renameInput.addEventListener('keydown', e => {
    if (e.key === 'Enter') { e.preventDefault(); confirmRenamePlayer(); }
  });

  const addPlayerInput = document.getElementById('add-player-input');
  if (addPlayerInput) addPlayerInput.addEventListener('keydown', e => {
    if (e.key === 'Enter') { e.preventDefault(); submitAddPlayer(); }
    if (e.key === 'Escape') { e.preventDefault(); toggleAddPlayerForm(); }
  });

  const payConfirmNote = document.getElementById('pay-confirm-note');
  if (payConfirmNote) payConfirmNote.addEventListener('keydown', e => {
    if (e.key === 'Enter') { e.preventDefault(); submitPayConfirm(); }
  });

  // Native <dialog> handles Escape via 'cancel' event; add backdrop click-to-close
  document.querySelectorAll('dialog.modal-dialog').forEach(dialog => {
    dialog.addEventListener('click', e => {
      if (e.target === dialog) dialog.close();
    });
  });

  // Accent color picker
  const accentPicker = document.getElementById('accent-picker');
  if (accentPicker) {
    accentPicker.addEventListener('click', e => {
      const swatch = e.target.closest('.accent-swatch');
      if (!swatch) return;
      accentPicker.querySelectorAll('.accent-swatch').forEach(s => s.classList.remove('active'));
      swatch.classList.add('active');
    });
  }
});

// --- Event Delegation (replaces inline onclick for security) ---
function setupEventDelegation() {
  document.getElementById('me-card')?.addEventListener('click', handleMeCardClick);

  const reconcileBar = document.getElementById('reconcile-bar');
  if (reconcileBar) {
    reconcileBar.addEventListener('click', (e) => {
      if (e.target.closest('[data-rec-confirm-all]')) {
        handleVerifyAllClaimed();
        return;
      }
      const confirmBtn = e.target.closest('[data-rec-confirm]');
      if (confirmBtn) {
        verifyPlayerPayment(null, confirmBtn.dataset.recConfirm);
        return;
      }
      const rejectBtn = e.target.closest('[data-rec-reject]');
      if (rejectBtn) {
        rejectPlayerClaim(rejectBtn.dataset.recReject);
      }
    });
  }

  const playerList = document.getElementById('player-list');
  if (playerList) {
    playerList.addEventListener('click', (e) => {
      const nudgeBtn = e.target.closest('.btn-nudge-player');
      if (nudgeBtn) {
        e.stopPropagation();
        if (nudgeBtn.dataset.nudgePlayer) nudgeSinglePlayer(nudgeBtn.dataset.nudgePlayer);
        return;
      }

      const nameSpan = e.target.closest('.player-name-editable');
      if (nameSpan && nameSpan.dataset.renameName) {
        openRenameModal(nameSpan.dataset.renameName, nameSpan.dataset.renameId || '');
        return;
      }

      const item = e.target.closest('.player-item');
      if (!item) return;

      const removeBtn = e.target.closest('.player-remove');
      if (removeBtn) {
        e.stopPropagation();
        const name = removeBtn.dataset.playerName;
        if (name) handleRemovePlayer(name);
        return;
      }

      const shareBtn = e.target.closest('[data-share-action]');
      if (shareBtn) {
        e.stopPropagation();
        const value = shareBtn.dataset.shareAction === 'half' ? halfShare(_currentMatch) : null;
        handlePlayerAmountChange(shareBtn.dataset.playerName, value);
        return;
      }

      if (e.target.closest('.player-amount-input, .player-amount-edit-wrap')) return;

      if (item.dataset.canToggle === 'true') {
        const name = item.dataset.playerName;
        if (name) handlePlayerRowTap(item, name);
      }
    });

    playerList.addEventListener('change', (e) => {
      const input = e.target.closest('.player-amount-input');
      if (!input?.dataset.playerName) return;
      e.stopPropagation();
      handlePlayerAmountChange(input.dataset.playerName, input.value, input);
    });

    playerList.addEventListener('keydown', (e) => {
      if (e.target.closest('.player-amount-input') && e.key === 'Enter') {
        e.preventDefault();
        e.target.blur();
      }
    });
  }

  document.querySelectorAll('input[name="split-mode"]').forEach(radio => {
    radio.addEventListener('change', () => {
      if (radio.checked) handleSplitModeChange(radio.value);
    });
  });

  const matchList = document.getElementById('match-list');
  if (matchList) {
    matchList.addEventListener('click', (e) => {
      const cloneBtn = e.target.closest('[data-clone-match]');
      if (cloneBtn) return cloneMatch(cloneBtn.dataset.cloneMatch);
      const card = e.target.closest('.match-card');
      if (card && card.dataset.matchId) {
        navigate(buildMatchHash(card.dataset.matchId));
      }
    });
  }

  const statsWrap = document.getElementById('stats-table-wrap');
  if (statsWrap) {
    statsWrap.addEventListener('click', (e) => {
      if (e.target.closest('a.history-row')) {
        _returnTo = '#/stats';
        return;
      }
      const nudge = e.target.closest('[data-stats-nudge]');
      if (nudge) {
        nudgeStatsDuePlayer(nudge.dataset.statsNudge, nudge.dataset.statsDue);
        return;
      }
      const expandBtn = e.target.closest('.stat-expand-btn');
      if (expandBtn) {
        const card = expandBtn.closest('.stat-card');
        if (card) togglePlayerHistory(expandBtn.dataset.playerId, card);
        return;
      }
      const btn = e.target.closest('[data-rename-name]');
      if (btn) openRenameModal(btn.dataset.renameName, btn.dataset.renameId || '');
    });
  }

  const pickerList = document.getElementById('picker-list');
  if (pickerList) {
    pickerList.addEventListener('click', handlePickerListClick);
  }
}

// --- Check-in Input Setup ---
function setupCheckinInput() {
  const input = document.getElementById('checkin-name');
  if (!input) return;

  input.addEventListener('keydown', (e) => {
    const dropdown = document.getElementById('checkin-suggestions');
    const items = dropdown ? dropdown.querySelectorAll('.suggestion-item') : [];

    if (e.key === 'ArrowDown') {
      e.preventDefault();
      _suggestionIndex = Math.min(_suggestionIndex + 1, items.length - 1);
      updateSuggestionHighlight(items);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      _suggestionIndex = Math.max(_suggestionIndex - 1, -1);
      updateSuggestionHighlight(items);
    } else if (e.key === 'Enter') {
      if (_suggestionIndex >= 0 && items[_suggestionIndex]) {
        e.preventDefault();
        const name = items[_suggestionIndex].dataset.name;
        input.value = name;
        hideSuggestions();
        handleCheckIn();
      } else {
        handleCheckIn();
      }
    } else if (e.key === 'Escape') {
      hideSuggestions();
    }
  });

  const debouncedSuggest = debounce(async () => {
    const q = input.value.trim();
    if (!q) return hideSuggestions();
    await ensureKnownPlayers();
    showSuggestions(q);
  }, 120);

  input.addEventListener('input', () => debouncedSuggest());

  input.addEventListener('focus', () => {
    ensureKnownPlayers().then(() => {
      const q = input.value.trim();
      if (q) showSuggestions(q);
    });
  });

  input.addEventListener('blur', () => {
    setTimeout(hideSuggestions, 200);
  });
}

function setupPayToInput() {
  const input = document.getElementById('pay-to');
  if (!input) return;

  input.addEventListener('keydown', (e) => {
    const dropdown = document.getElementById('payto-suggestions');
    const items = dropdown ? dropdown.querySelectorAll('.suggestion-item') : [];

    if (e.key === 'ArrowDown') {
      e.preventDefault();
      _payToSuggestionIndex = Math.min(_payToSuggestionIndex + 1, items.length - 1);
      updateSuggestionHighlight(items, _payToSuggestionIndex);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      _payToSuggestionIndex = Math.max(_payToSuggestionIndex - 1, -1);
      updateSuggestionHighlight(items, _payToSuggestionIndex);
    } else if (e.key === 'Enter' && _payToSuggestionIndex >= 0 && items[_payToSuggestionIndex]) {
      e.preventDefault();
      input.value = items[_payToSuggestionIndex].dataset.name;
      hidePayToSuggestions();
    } else if (e.key === 'Escape') {
      hidePayToSuggestions();
    }
  });

  const debouncedSuggest = debounce(async () => {
    const q = input.value.trim();
    if (!q) return hidePayToSuggestions();
    await ensureKnownPlayers();
    showPayToSuggestions(q);
  }, 120);

  input.addEventListener('input', () => debouncedSuggest());

  input.addEventListener('focus', () => {
    ensureKnownPlayers().then(() => {
      const q = input.value.trim();
      if (q) showPayToSuggestions(q);
    });
  });

  input.addEventListener('blur', () => {
    setTimeout(hidePayToSuggestions, 200);
  });
}

function nameMatchesQuery(name, queryLower) {
  const n = name.toLowerCase();
  if (queryLower.length < 2) return n.startsWith(queryLower);
  return n.startsWith(queryLower) || n.includes(queryLower);
}

function showSuggestions(query) {
  const dropdown = document.getElementById('checkin-suggestions');
  if (!dropdown || !query || query.length < 1) {
    hideSuggestions();
    return;
  }

  const currentPlayers = (_currentMatch?.players || []).map(p => p.name.toLowerCase());
  const queryLower = query.toLowerCase();
  const matches = _knownPlayers
    .filter(p => nameMatchesQuery(p.name, queryLower) && !currentPlayers.includes(p.name.toLowerCase()))
    .sort((a, b) => b.matches - a.matches || a.name.localeCompare(b.name))
    .slice(0, 6);

  if (matches.length === 0) {
    hideSuggestions();
    return;
  }

  _suggestionIndex = -1;
  dropdown.innerHTML = matches.map(p =>
    `<div class="suggestion-item" data-name="${escapeAttr(p.name)}">` +
    `${escapeHtml(p.name)}` +
    `<span class="suggestion-games">${p.matches} game${p.matches !== 1 ? 's' : ''}</span>` +
    `</div>`
  ).join('');
  dropdown.style.display = '';

  dropdown.querySelectorAll('.suggestion-item').forEach(item => {
    item.addEventListener('mousedown', (e) => {
      e.preventDefault();
      const input = document.getElementById('checkin-name');
      input.value = item.dataset.name;
      hideSuggestions();
      handleCheckIn();
    });
  });
}

function hideSuggestions() {
  const dropdown = document.getElementById('checkin-suggestions');
  if (dropdown) {
    dropdown.style.display = 'none';
    dropdown.innerHTML = '';
  }
  _suggestionIndex = -1;
}

function showPayToSuggestions(query) {
  const dropdown = document.getElementById('payto-suggestions');
  if (!dropdown || !query) {
    hidePayToSuggestions();
    return;
  }

  const queryLower = query.toLowerCase();
  const matches = _knownPlayers
    .filter(p => nameMatchesQuery(p.name, queryLower))
    .sort((a, b) => b.matches - a.matches || a.name.localeCompare(b.name))
    .slice(0, 6);

  if (!matches.length) {
    hidePayToSuggestions();
    return;
  }

  _payToSuggestionIndex = -1;
  dropdown.innerHTML = matches.map(p =>
    `<div class="suggestion-item" data-name="${escapeAttr(p.name)}">` +
    `${escapeHtml(p.name)}` +
    `<span class="suggestion-games">${p.matches} game${p.matches !== 1 ? 's' : ''}</span>` +
    `</div>`
  ).join('');
  dropdown.style.display = '';

  dropdown.querySelectorAll('.suggestion-item').forEach(item => {
    item.addEventListener('mousedown', (e) => {
      e.preventDefault();
      const payInput = document.getElementById('pay-to');
      if (payInput) payInput.value = item.dataset.name;
      hidePayToSuggestions();
    });
  });
}

function hidePayToSuggestions() {
  const dropdown = document.getElementById('payto-suggestions');
  if (dropdown) {
    dropdown.style.display = 'none';
    dropdown.innerHTML = '';
  }
  _payToSuggestionIndex = -1;
}

function updateSuggestionHighlight(items, activeIndex = _suggestionIndex) {
  items.forEach((item, i) => {
    item.classList.toggle('active', i === activeIndex);
  });
}

// --- Fetch Known Players for Autocomplete ---
async function ensureKnownPlayers(force = false) {
  const cacheFresh = _knownPlayers.length > 0 &&
    (Date.now() - _playersCacheTime < PLAYERS_CACHE_MS);
  if (cacheFresh && !force) return;
  if (_knownPlayersPromise && !force) return _knownPlayersPromise;

  _knownPlayersPromise = (async () => {
    const data = await api('players', {}, 'GET', { silent: true });
    if (data.players && Array.isArray(data.players)) {
      _knownPlayers = mergePlayerStats(data.players);
      _playersCacheTime = Date.now();
    }
    refreshOpenPickerModal();
  })();

  try {
    await _knownPlayersPromise;
  } finally {
    _knownPlayersPromise = null;
  }
}

async function fetchKnownPlayers(force = false) {
  return ensureKnownPlayers(force);
}

function normalizePlayerKey(name) {
  return (name || '').toLowerCase().replace(/\s*\(\d+\)$/, '').replace(/\s+/g, ' ').trim();
}

function addKnownPlayerName(name) {
  const key = normalizePlayerKey(name);
  const existing = _knownPlayers.find(p => normalizePlayerKey(p.name) === key);
  if (existing) {
    existing.matches += 1;
    return;
  }
  _knownPlayers.push({ name, playerId: '', matches: 1, totalOwed: 0, totalPaid: 0, outstanding: 0 });
}

// --- Match List ---
function skeletonCards(count) {
  return Array.from({ length: count }, () =>
    `<div class="skeleton-card">
      <div class="skeleton-line w60"></div>
      <div class="skeleton-line w40 h8"></div>
      <div class="skeleton-line w80 h20"></div>
    </div>`
  ).join('');
}

function invalidateMatchListCache(matchId) {
  _matchListCache = null;
  _matchListCacheTime = 0;
  if (matchId) invalidateMatchDetailCache(matchId);
}

function invalidateMatchDetailCache(matchId) {
  if (matchId) delete _matchDetailCache[matchId];
  else Object.keys(_matchDetailCache).forEach(k => delete _matchDetailCache[k]);
}

function invalidatePlayersCache() {
  _playersCacheTime = 0;
}

function matchListFingerprint(matches) {
  return (matches || []).map(m => `${m.matchId}:${m.totalCost || 0}:${m.playerCount || 0}:${m.paidCount || 0}:${m.claimedCount || 0}`).join('|');
}

function setHomeFilter(filter) {
  _homeFilter = filter || 'all';
  document.querySelectorAll('[data-home-filter]').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.homeFilter === _homeFilter);
  });
  const listEl = document.getElementById('match-list');
  const emptyEl = document.getElementById('no-matches');
  if (_matchListCache && listEl && emptyEl) {
    renderMatchList(_matchListCache, listEl, emptyEl);
  }
}

function updateRepeatMatchButton() {
  const btn = document.getElementById('btn-repeat-match');
  if (!btn) return;
  if (_matchListCache && _matchListCache.length > 0) {
    btn.style.display = '';
    return;
  }
  btn.style.display = 'none';
  warmApiContainer().then(() => {
    if (_matchListCache && _matchListCache.length > 0) btn.style.display = '';
  });
}

function prefillFromLastMatch() {
  if (_matchListCache?.length) return prefillFromMatch(_matchListCache[0].matchId);
}

function cloneMatch(matchId) {
  if (!matchId) return;
  if (!getAdminBypass()) return showToast('Organizer login required', 'error');
  _cloneSourceId = matchId;
  navigate('#/new');
}

// Copies players, collector, UPI and colour. Cost, payments and adjusted shares stay with the old match.
async function prefillFromMatch(matchId) {
  const gen = _loadGeneration;
  setAppBusy(true, 'Copying match…');
  try {
    await ensureKnownPlayers();
    const { match, error } = await api('match', { id: matchId }, 'GET', { silent: true });
    if (_loadGeneration !== gen) return;
    if (!match) return showToast(error || 'Could not copy that match', 'error');

    document.getElementById('pay-to').value = match.payTo || '';
    document.getElementById('pay-upi').value = match.payToUPI || '';
    document.querySelectorAll('#accent-picker .accent-swatch').forEach(el => {
      el.classList.toggle('active', (el.dataset.color || '') === (match.accentColor || ''));
    });
    _pickerSelectedNew.clear();
    (match.players || []).forEach(p => {
      addKnownPlayerName(p.name);
      _pickerSelectedNew.add(normalizePlayerKey(p.name));
    });
    renderNewMatchPickerTags();
    showToast(`Copied from ${formatDate(match.date)}. Check the date, then create.`);
  } finally {
    if (_loadGeneration === gen) setAppBusy(false);
  }
}

async function loadMatches(force = false) {
  const gen = _loadGeneration;
  const listEl = document.getElementById('match-list');
  const emptyEl = document.getElementById('no-matches');
  const hasCache = !!_matchListCache;
  const cacheFresh = hasCache && (Date.now() - _matchListCacheTime < MATCH_LIST_CACHE_MS);

  if (hasCache) {
    renderMatchList(_matchListCache, listEl, emptyEl);
  } else {
    listEl.innerHTML = skeletonCards(3);
    emptyEl.style.display = 'none';
  }

  if (!force && cacheFresh) return;

  if (!force && !hasCache) await warmApiContainer();
  if (!force && _matchListCache) {
    renderMatchList(_matchListCache, listEl, emptyEl);
    if (Date.now() - _matchListCacheTime < MATCH_LIST_CACHE_MS) return;
  }

  const prevFp = hasCache ? matchListFingerprint(_matchListCache) : '';
  const data = await api('matches');
  if (_loadGeneration !== gen) return;

  if (!data.error && data.matches) {
    _matchListCache = data.matches;
    _matchListCacheTime = Date.now();
    if (matchListFingerprint(data.matches) !== prevFp) {
      renderMatchList(data.matches, listEl, emptyEl);
    }
    return;
  }

  if (data.error) {
    if (hasCache) {
      showToast('Could not refresh match list', 'error');
      return;
    }
    listEl.innerHTML = `<div class="empty-state"><p>${escapeHtml(data.error)}</p></div>`;
  }
}

function renderMatchList(matches, listEl, emptyEl) {
  renderChecksBanner(matches);
  const filterBar = document.getElementById('home-filter-bar');
  if (matches.length === 0) {
    if (filterBar) filterBar.style.display = 'none';
    listEl.innerHTML = '';
    emptyEl.style.display = '';
    return;
  }
  emptyEl.style.display = 'none';
  if (filterBar) filterBar.style.display = matches.length >= 2 ? '' : 'none';

  const visible = matches.filter(m => {
    const isSettled = m.totalCost > 0 && m.playerCount > 0 && m.paidCount === m.playerCount;
    if (_homeFilter === 'open') return !isSettled;
    if (_homeFilter === 'settled') return isSettled;
    return true;
  });

  if (visible.length === 0) {
    listEl.innerHTML = `<div class="empty-state" style="padding:36px 20px"><p>No ${_homeFilter} matches</p></div>`;
    return;
  }

  // Group by date
  const groups = {};
  visible.forEach(m => {
    const dateKey = m.date || 'Unknown';
    if (!groups[dateKey]) groups[dateKey] = [];
    groups[dateKey].push(m);
  });

  let html = '';
  let cardIndex = 0;
  Object.entries(groups).forEach(([dateKey, group]) => {
    html += `<div class="date-group">`;
    html += `<div class="date-group-header">📅 ${formatDate(dateKey)}</div>`;
    group.forEach(m => {
      const hasCost = m.totalCost > 0;
      const pct = m.playerCount > 0 ? Math.round((m.paidCount / m.playerCount) * 100) : 0;
      const allPaid = hasCost && m.paidCount === m.playerCount && m.playerCount > 0;
      const isPartial = hasCost && m.paidCount > 0 && !allPaid;
      const isCheckin = !hasCost && m.playerCount > 0;
      const isEmpty = m.playerCount === 0;
      const claimedCount = Number(m.claimedCount) || 0;

      let stateClass = '';
      if (allPaid) stateClass = 'card-all-paid';
      else if (isPartial) stateClass = 'card-partial';
      else if (isCheckin) stateClass = 'card-checkin';
      else if (isEmpty) stateClass = 'card-empty';

      const circumference = 2 * Math.PI * 13;
      const dashoffset = circumference - (pct / 100) * circumference;

      const isExact = m.splitMode === 'exact';
      const adjusted = m.fixedCount || 0;
      const perPlayer = !hasCost || !m.playerCount ? 0
        : adjusted ? m.perPlayerCost : Math.ceil(m.totalCost / m.playerCount);
      const verifyPill = (claimedCount > 0 && !allPaid)
        ? `<span class="match-card-verify-pill">${claimedCount} to check</span>`
        : '';
      const statusBadge = allPaid
        ? `<span class="match-card-settled">All settled</span>`
        : hasCost
          ? `<span class="match-card-status status-locked">${m.paidCount > 0 || m.paidAmount > 0 ? 'Collecting' : 'Awaiting payment'}</span>${verifyPill}`
          : isCheckin
            ? `<span class="match-card-status status-checkin">${m.playerCount} at crease</span>`
            : `<span class="match-card-status status-checkin">Awaiting players</span>`;

      const splitLabel = isExact || (adjusted && !perPlayer)
        ? 'Custom split'
        : `₹${perPlayer}/player${adjusted ? ` · ${adjusted} adjusted` : ''}`;
      const cardMeta = hasCost
        ? `${escapeHtml(m.payTo || '—')} · ${splitLabel} · ${m.paidCount}/${m.playerCount} confirmed`
        : `${escapeHtml(m.payTo || '—')} · ${m.playerCount} player${m.playerCount !== 1 ? 's' : ''}`;

      const accentAttr = m.accentColor ? ` data-accent="${escapeAttr(m.accentColor)}"` : '';
      html += `
        <div class="match-card ${stateClass}" data-match-id="${escapeAttr(m.matchId)}"${accentAttr} style="animation-delay:${cardIndex * 50}ms">
          <div class="match-card-emoji" aria-hidden="true">${allPaid ? '🏆' : hasCost ? (m.paidCount > 0 ? '💸' : '⏳') : isCheckin ? '🏏' : '🆕'}</div>
          <div class="match-card-body">
            <div class="match-card-top">
              <span class="match-card-cost">${hasCost ? '<span class="match-card-cost-prefix">₹</span>' + m.totalCost : '<span class="text-muted" style="font-size:14px">No cost yet</span>'}</span>
              <span>${statusBadge}</span>
            </div>
            <div class="match-card-submeta">${cardMeta}</div>
            <div class="match-card-bottom">
              ${hasCost && !allPaid && m.playerCount > 0 ? `
              <svg class="progress-ring" viewBox="0 0 32 32">
                <circle class="progress-ring-bg" cx="16" cy="16" r="13"/>
                <circle class="progress-ring-fill" cx="16" cy="16" r="13" stroke-dasharray="${circumference}" stroke-dashoffset="${dashoffset}"/>
              </svg>
              <span class="match-card-progress">
                <span class="progress-bar"><span class="progress-fill" style="width:${pct}%"></span></span>
                <span class="progress-label">${m.paidAmount > 0 ? '₹' + m.paidAmount + ' confirmed' : (claimedCount > 0 ? claimedCount + ' marked paid · tap to check' : 'No payments yet')}</span>
              </span>` : allPaid ? `
              <span class="match-card-meta" style="color:var(--paid)">All settled · ₹${m.totalCost}</span>` : !hasCost ? `
              <span class="match-card-meta">Tap to check in players</span>` : ''}
              <button type="button" class="btn-share btn-card-clone organizer-only" data-clone-match="${escapeAttr(m.matchId)}" aria-label="Clone match from ${escapeAttr(formatDate(m.date))}"><svg viewBox="0 0 24 24" aria-hidden="true"><use href="#i-copy"/></svg>Clone</button>
            </div>
          </div>
        </div>`;
      cardIndex++;
    });
    html += `</div>`;
  });

  listEl.innerHTML = html;
}

// --- Create Match ---
function getSelectedAccent() {
  const active = document.querySelector('.accent-swatch.active');
  return active ? active.dataset.color : '';
}

async function handleCreateMatch(btn) {
  if (!getAdminBypass()) return showToast('Only organizers can do this — sign in first', 'error');

  const date = document.getElementById('match-date').value;
  const payToRaw = document.getElementById('pay-upi').value.trim();
  const upfrontCost = Number(document.getElementById('new-match-cost')?.value) || 0;
  const accentColor = getSelectedAccent();

  if (!date) return showToast('Please select a date', 'error');
  const payTo = document.getElementById('pay-to').value.trim();
  if (!payTo) return showToast('Please enter who collects payment', 'error');
  if (!payToRaw) return showToast('Please enter a UPI ID or phone number', 'error');
  if (!isValidPayInput(payToRaw)) {
    return showToast('Enter a 10-digit phone or UPI ID (e.g. 9876543210 or name@ybl)', 'error');
  }
  const payToUPI = payToRaw.trim();

  setAppBusy(true, 'Creating match…');
  setBtnBusy(btn, true, 'Creating…', 'Create Match');
  try {
    const data = await api('createMatch', {
      date, payTo, payToUPI, accentColor
    }, 'POST');

    if (data.error) {
      showToast(data.error, 'error');
      return;
    }

    if (upfrontCost > 0 && data.matchId) {
      try { localStorage.setItem('pending_cost_' + data.matchId, String(upfrontCost)); } catch (e) {}
    }

    if (data.writeToken) storeWriteToken(data.matchId, data.writeToken);
    invalidateMatchListCache();

    let batchWarning = '';
    if (_pickerSelectedNew.size > 0 && data.matchId) {
      const pickedNames = _knownPlayers
        .filter(p => _pickerSelectedNew.has(normalizePlayerKey(p.name)))
        .map(p => p.name);
      if (pickedNames.length) {
        setAppBusy(true, `Adding ${pickedNames.length} player${pickedNames.length === 1 ? '' : 's'}…`);
        const batchRes = await api('checkInBatch', { matchId: data.matchId, playerNames: pickedNames }, 'POST');
        if (batchRes?.error) {
          batchWarning = `Match created, but adding players failed: ${batchRes.error}`;
        } else {
          pickedNames.forEach(addKnownPlayerName);
        }
      }
      _pickerSelectedNew.clear();
    }

    if (batchWarning) showToast(batchWarning, 'error', 4500);
    else showToast('Match created!');
    const adminQuery = data.writeToken ? `?w=${encodeURIComponent(data.writeToken)}` : '';
    navigate(`#/match/${encodeURIComponent(data.matchId)}${adminQuery}`);
  } catch (e) {
    showToast('Could not create match — try again', 'error');
  } finally {
    setAppBusy(false);
    setBtnBusy(btn, false, 'Creating…', 'Create Match');
  }
}

// --- Load Match Detail ---
function skeletonPlayers(count) {
  return Array.from({ length: count }, () =>
    `<div class="skeleton-player">
      <div class="skeleton-circle"></div>
      <div class="skeleton-line w60" style="margin-bottom:0;flex:1"></div>
    </div>`
  ).join('');
}

async function loadMatch(matchId, options = {}) {
  const silent = options.silent === true;
  const force = options.force === true;
  if (!silent) {
    switchCheckinTab('type');
    _pickerSelectedMatch.clear();
  }
  const gen = _loadGeneration;
  const loading = document.getElementById('match-loading');
  const body = document.getElementById('match-body');

  const cached = _matchDetailCache[matchId];
  const cacheFresh = cached && (Date.now() - cached.time < MATCH_DETAIL_CACHE_MS);
  if (!force && cacheFresh) {
    applyMatchData(cached.match, matchId);
    if (!silent) {
      loading.style.display = 'none';
      body.style.display = '';
    }
    return;
  }

  if (!silent) {
    loading.style.display = '';
    body.style.display = 'none';
  }

  const data = await api('match', { id: matchId });

  if (_loadGeneration !== gen) return;

  if (data.error) {
    if (!silent) {
      loading.style.display = '';
      loading.textContent = data.error;
    } else {
      showToast(data.error, 'error');
    }
    return;
  }

  if (!silent) {
    loading.style.display = 'none';
    body.style.display = '';
  }

  let match = data.match;
  if (isSplitStale(match)) {
    match = await resyncSplitIfStale(match, matchId);
    if (_loadGeneration !== gen) return;
  }

  applyMatchData(match, matchId);
}

function applyMatchData(match, matchId) {
  _currentMatch = match;
  if (matchId) _matchDetailCache[matchId] = { match, time: Date.now() };

  // Apply per-match accent color
  const viewMatch = document.getElementById('view-match');
  if (viewMatch) {
    if (match.accentColor) viewMatch.setAttribute('data-accent', match.accentColor);
    else viewMatch.removeAttribute('data-accent');
  }

  _canWrite = hasWriteAccess();
  applyReadOnlyUI();
  updateModeBadge();

  setPageTitle(formatDate(match.date));

  const payBar = document.getElementById('payment-info-bar');
  const isExact = isExactSplit(match);
  const perPlayerDisplay = expectedPerPlayer(match) || match.perPlayerCost;
  const adjusted = fixedPlayers(match).length;
  const varies = isExact || (adjusted > 0 && !sharingPlayers(match).length);
  if (match.totalCost > 0 && match.payTo) {
    payBar.style.display = '';
    const playerCount = match.players.length;
    const labelEl = document.querySelector('.pay-amount-label');
    if (labelEl) {
      labelEl.textContent = varies
        ? `Custom split · ₹${match.totalCost} total`
        : adjusted ? `Usual share · ₹${match.totalCost} total` : (playerCount > 0
          ? `Per player · ₹${match.totalCost} ÷ ${playerCount}`
          : 'Per player');
    }
    document.getElementById('pay-amount-display').innerHTML = varies
      ? '<span class="pay-amount-sub">Amounts vary per player</span>'
      : `<span class="pay-amount-prefix">₹</span>${perPlayerDisplay}`;

    const payToInfo = document.getElementById('pay-to-info');
    if (payToInfo) {
      payToInfo.innerHTML = `Pay to <strong>${escapeHtml(match.payTo)}</strong>${match.payToUPI ? ' (' + escapeHtml(match.payToUPI) + ')' : ''}`;
    }

    const copyBtn = document.getElementById('btn-copy-upi');
    if (copyBtn) copyBtn.style.display = match.payToUPI ? '' : 'none';

    const upiLink = document.getElementById('upi-link');
    let showUpiLink = false;
    if (upiLink) {
      if (match.payToUPI && IS_MOBILE && !isExact) {
        const upiTn = encodeURIComponent('Cricket ' + formatDate(match.date));
        // With adjusted shares, only pre-fill an amount when we know who is paying
        const me = !_canWrite && match.players.find(p => isMe(p.name));
        const upiAmount = adjusted ? (me ? getPlayerDue(match, me) : 0) : perPlayerDisplay;
        const amountParam = upiAmount > 0 ? `&am=${upiAmount}` : '';
        upiLink.href = `upi://pay?pa=${encodeURIComponent(match.payToUPI)}${amountParam}&cu=INR&tn=${upiTn}`;
        upiLink.style.display = '';
        showUpiLink = true;
      } else {
        upiLink.style.display = 'none';
      }
    }
    payBar.classList.toggle('compact', !match.payToUPI && !showUpiLink);
  } else {
    payBar.style.display = 'none';
    const labelEl = document.querySelector('.pay-amount-label');
    if (labelEl) labelEl.textContent = 'Per Player';
  }

  const costInput = document.getElementById('total-cost');
  if (match.totalCost > 0) {
    costInput.value = match.totalCost;
    _lastPersistedCost = match.totalCost;
  } else {
    _lastPersistedCost = null;
    costInput.value = '';
    try {
      const pending = localStorage.getItem('pending_cost_' + matchId);
      if (pending) {
        costInput.value = pending;
        if (match.players.length > 0) {
          setTimeout(() => {
            if (currentMatchId !== matchId) return;
            const pendingCheck = localStorage.getItem('pending_cost_' + matchId);
            if (pendingCheck) {
              localStorage.removeItem('pending_cost_' + matchId);
              saveCost();
            }
          }, 100);
        }
      }
    } catch (e) {}
  }
  updateSplitPreview();
  updateCostSectionUI(match);
  updateSplitModeUI(match);
  updateSplitAssignmentBar(match);
  updateSplitDoneButton(match);
  renderPayTallyStrip(match);
  renderReconcileBar(match);

  const badge = document.getElementById('player-count-badge');
  if (badge) {
    badge.textContent = match.players.length > 0 ? match.players.length : '';
    badge.style.display = match.players.length > 0 ? '' : 'none';
  }

  renderMeCard(match);
  updateCheckinVisibility(match);
  renderPlayerList(match);
  updateSummary(match);

  if (_canWrite) {
    costInput.oninput = () => {
      _costBlockedValue = null;
      updateSplitPreview();
      clearTimeout(_costSaveTimer);
      _costSaveTimer = setTimeout(() => {
        _costSaveTimer = null;
        saveCost();
      }, 1500);
    };
    costInput.onblur = () => {
      if (_costSaveTimer) { clearTimeout(_costSaveTimer); _costSaveTimer = null; saveCost(); }
    };
  } else {
    costInput.oninput = null;
    costInput.onblur = null;
  }
}

function updateCostSectionUI(match) {
  const section = document.getElementById('split-cost-section');
  const editBtn = document.getElementById('btn-edit-cost');
  if (!section) return;

  if (match.totalCost > 0) {
    section.style.display = section.dataset.editing === 'true' ? '' : 'none';
    if (editBtn) editBtn.style.display = (_canWrite && section.style.display === 'none') ? '' : 'none';
  } else {
    section.style.display = _canWrite ? '' : 'none';
    section.dataset.editing = '';
    if (editBtn) editBtn.style.display = 'none';
  }
}

function isSplitEditing() {
  const section = document.getElementById('split-cost-section');
  return section?.dataset.editing === 'true';
}

function setSplitEditing(on) {
  const section = document.getElementById('split-cost-section');
  if (!section) return;
  section.dataset.editing = on ? 'true' : '';
  if (_currentMatch) {
    updateCostSectionUI(_currentMatch);
    updateSplitModeUI(_currentMatch);
    updateSplitAssignmentBar(_currentMatch);
    updateSplitDoneButton(_currentMatch);
    renderPlayerList(_currentMatch);
  }
}

function toggleCostEdit() {
  const section = document.getElementById('split-cost-section');
  const editBtn = document.getElementById('btn-edit-cost');
  if (!section) return;
  setSplitEditing(true);
  section.style.display = '';
  if (editBtn) editBtn.style.display = 'none';

  const splitRow = document.getElementById('split-mode-row');
  const target = splitRow && splitRow.style.display !== 'none' ? splitRow : section;
  target.scrollIntoView({ behavior: 'smooth', block: 'center' });
  target.classList.add('split-edit-highlight');
  setTimeout(() => target.classList.remove('split-edit-highlight'), 2200);

  const costInput = document.getElementById('total-cost');
  if (costInput && target === section) costInput.focus();
}

function finishSplitEdit() {
  if (!_currentMatch) return;
  if (isExactSplit(_currentMatch)) {
    const left = _currentMatch.totalCost - sumPlayerAmounts(_currentMatch);
    if (left > 0) {
      showToast(`₹${left} still unassigned — balance before Done`, 'error');
      return;
    }
    if (left < 0) {
      showToast(`₹${-left} over assigned — fix amounts first`, 'error');
      return;
    }
  }
  const uncovered = _currentMatch.totalCost - sumPlayerAmounts(_currentMatch);
  if (!isExactSplit(_currentMatch) && !sharingPlayers(_currentMatch).length && uncovered > 0) {
    showToast(`₹${uncovered} not covered. Reset someone or raise an amount`, 'error');
    return;
  }
  setSplitEditing(false);
  document.getElementById('payment-info-bar')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  showToast('Split saved');
}

function updateSplitDoneButton(match) {
  const btn = document.getElementById('btn-split-done');
  if (!btn) return;
  btn.style.display = (_canWrite && match?.totalCost > 0 && isSplitEditing()) ? '' : 'none';
}

function applyReadOnlyUI() {
  const hint = document.getElementById('match-access-hint');
  if (hint) {
    if (getAdminBypass()) {
      hint.textContent = 'Organizer view — tap a player to confirm their payment';
      hint.className = 'match-access-hint hint-admin';
      hint.style.display = '';
    } else {
      hint.style.display = 'none';
    }
  }

  const costInput = document.getElementById('total-cost');
  if (costInput) {
    costInput.readOnly = !_canWrite;
    costInput.classList.toggle('input-readonly', !_canWrite);
  }

  const checkinRow = document.querySelector('.checkin-form');
  if (checkinRow) checkinRow.style.display = '';

  const actionsRow = document.querySelector('.match-actions-row');
  if (actionsRow) {
    const deleteBtn = actionsRow.querySelector('.btn-delete-match');
    if (deleteBtn) deleteBtn.style.display = _canWrite ? '' : 'none';
  }

  if (_currentMatch) updateCostSectionUI(_currentMatch);
}

function handleCopyUPI() {
  if (!_currentMatch?.payToUPI) return;
  let text = _currentMatch.payToUPI;
  if (!isExactSplit(_currentMatch) && !fixedPlayers(_currentMatch).length) {
    const per = expectedPerPlayer(_currentMatch) || _currentMatch.perPlayerCost;
    text += `\nPay ₹${per} for Cricket ${formatDate(_currentMatch.date)}`;
  } else {
    text += `\nCricket ${formatDate(_currentMatch.date)} — see match for your amount`;
  }
  try {
    navigator.clipboard.writeText(text);
    showToast('UPI ID copied!');
  } catch (e) {
    showToast('Could not copy', 'error');
  }
}

function isExactSplit(match) {
  return match?.splitMode === 'exact';
}

function getSelectedSplitMode() {
  const checked = document.querySelector('input[name="split-mode"]:checked');
  return checked ? checked.value : 'equal';
}

function sumPlayerAmounts(match) {
  return (match?.players || []).reduce((s, p) => s + (Number(p.amountOwed) || 0), 0);
}

// "Fixed" players pay the amount the organizer set; everyone else splits the rest
function sharingPlayers(match) {
  return (match?.players || []).filter(p => !p.fixed);
}

function fixedPlayers(match) {
  return isExactSplit(match) ? [] : (match?.players || []).filter(p => p.fixed);
}

function getPlayerOwed(match, player) {
  if (isExactSplit(match) || player.fixed) return Number(player.amountOwed) || 0;
  return expectedPerPlayer(match) || player.amountOwed || 0;
}

function expectedPerPlayer(match) {
  const sharing = sharingPlayers(match);
  if (!match?.totalCost || !sharing.length) return 0;
  const left = match.totalCost - sumPlayerAmounts({ players: match.players.filter(p => p.fixed) });
  return Math.max(0, Math.ceil(left / sharing.length));
}

function halfShare(match) {
  if (!match?.totalCost || !match.players?.length) return 0;
  return Math.ceil(Math.ceil(match.totalCost / match.players.length) / 2);
}

function isSplitStale(match) {
  if (isExactSplit(match)) return false;
  const sharing = sharingPlayers(match);
  if (!match?.totalCost || !sharing.length) return false;
  const expected = expectedPerPlayer(match);
  if (match.perPlayerCost !== expected) return true;
  return sharing.some(p => p.amountOwed !== expected);
}

function applyExpectedSplit(match) {
  const per = expectedPerPlayer(match);
  if (!per) return match;
  match.perPlayerCost = per;
  sharingPlayers(match).forEach(p => { p.amountOwed = per; });
  return match;
}

function applyServerMatchData(match, data) {
  if (!data) return match;
  if (data.totalCost) match.totalCost = data.totalCost;
  if (data.splitMode) match.splitMode = data.splitMode;
  if (typeof data.perPlayerCost === 'number') match.perPlayerCost = data.perPlayerCost;
  if (data.players) match.players = data.players;
  return match;
}

function applyServerSplit(match, data) {
  if (isExactSplit(match) || data?.splitMode === 'exact' || data?.players) {
    return applyServerMatchData(match, data);
  }
  if (!data?.perPlayerCost) return match;
  if (data.totalCost) match.totalCost = data.totalCost;
  match.perPlayerCost = data.perPlayerCost;
  sharingPlayers(match).forEach(p => { p.amountOwed = data.perPlayerCost; });
  return match;
}

async function resyncSplitIfStale(match, matchId) {
  if (!isSplitStale(match)) return match;

  const canWrite = hasWriteAccess();
  const localFix = () => applyExpectedSplit({
    ...match,
    players: match.players.map(p => ({ ...p }))
  });

  if (!canWrite) return localFix();

  const lock = await api('lockMatch', { matchId, totalCost: match.totalCost }, 'POST');
  if (!lock.success) return localFix();

  return applyServerSplit({
    ...match,
    players: match.players.map(p => ({ ...p }))
  }, lock);
}

function updateSplitModeUI(match) {
  const row = document.getElementById('split-mode-row');
  if (!row) return;
  const show = _canWrite && isExactSplit(match) && (match?.players?.length || 0) > 0 && match?.totalCost > 0 && isSplitEditing();
  row.style.display = show ? '' : 'none';
  if (!show) return;
  const mode = match.splitMode || 'equal';
  const radio = row.querySelector(`input[name="split-mode"][value="${mode}"]`);
  if (radio) radio.checked = true;
}

function updateSplitAssignmentBar(match) {
  const bar = document.getElementById('split-balance-bar');
  if (!bar) return;
  if (!match.totalCost || !isSplitEditing() || !_canWrite || !match.players?.length) {
    bar.style.display = 'none';
    return;
  }
  if (!isExactSplit(match)) {
    const fixed = fixedPlayers(match);
    const sharing = sharingPlayers(match).length;
    const uncovered = match.totalCost - sumPlayerAmounts({ players: fixed });
    let tone = 'balanced';
    let text = `${fixed.length} adjusted · other ${sharing} pay ₹${expectedPerPlayer(match)} each`;
    if (!fixed.length) {
      tone = '';
      text = 'Tap Half or type an amount for anyone paying less. The others share the rest.';
    } else if (!sharing && uncovered > 0) {
      tone = 'unbalanced';
      text = `₹${uncovered} not covered. Reset someone or raise an amount.`;
    } else if (!sharing) {
      text = `All ${fixed.length} amounts add up ✓`;
    }
    bar.style.display = '';
    bar.className = `split-balance-bar ${tone}`.trim();
    bar.textContent = text;
    return;
  }
  const assigned = sumPlayerAmounts(match);
  const total = match.totalCost;
  const left = total - assigned;
  bar.style.display = '';
  if (left === 0) {
    bar.className = 'split-balance-bar balanced';
    bar.textContent = `₹${assigned} assigned of ₹${total} ✓ balanced`;
  } else if (left > 0) {
    bar.className = 'split-balance-bar unbalanced';
    bar.textContent = `₹${assigned} of ₹${total} — ₹${left} left to assign`;
  } else {
    bar.className = 'split-balance-bar unbalanced';
    bar.textContent = `₹${assigned} of ₹${total} — ₹${-left} over assigned`;
  }
}

async function handleSplitModeChange(newMode) {
  if (!_canWrite || !_currentMatch) return;
  const prev = _currentMatch.splitMode || 'equal';
  if (newMode === prev) return;
  if (prev === 'exact' && newMode === 'equal') {
    if (!confirm('Switch to equal split? Each player will owe the same amount.')) {
      const revert = document.querySelector(`input[name="split-mode"][value="${prev}"]`);
      if (revert) revert.checked = true;
      return;
    }
  }
  const totalCost = _currentMatch.totalCost || Number(document.getElementById('total-cost')?.value);
  if (!totalCost) return;
  setAppBusy(true, 'Updating split…');
  try {
    const data = await api('lockMatch', { matchId: currentMatchId, totalCost, splitMode: newMode }, 'POST');
    if (data.error) {
      showToast(data.error, 'error');
      const revert = document.querySelector(`input[name="split-mode"][value="${prev}"]`);
      if (revert) revert.checked = true;
      return;
    }
    applyServerMatchData(_currentMatch, data);
    setSplitEditing(newMode === 'exact');
    applyMatchData(_currentMatch, currentMatchId);
    invalidateMatchListCache(currentMatchId);
  } finally {
    setAppBusy(false);
  }
}

async function handlePlayerAmountChange(playerName, rawValue, inputEl) {
  if (!_canWrite || !_currentMatch) return;
  const reset = rawValue === null;
  const amount = reset ? null : Math.round(Number(rawValue) * 100) / 100;
  if (!reset && (String(rawValue).trim() === '' || isNaN(amount) || amount < 0)) {
    showToast('Invalid amount', 'error');
    const p = _currentMatch.players.find(pl => pl.name.toLowerCase() === playerName.toLowerCase());
    if (p && inputEl) inputEl.value = getPlayerOwed(_currentMatch, p);
    return;
  }
  const matchId = currentMatchId;
  setAppBusy(true, 'Saving amount…');
  try {
    const data = await api('setPlayerAmount', { matchId, playerName, amountOwed: amount }, 'POST');
    if (matchId !== currentMatchId) return;
    if (data.error) {
      showToast(data.error, 'error');
      renderPlayerList(_currentMatch);
      return;
    }
    applyServerMatchData(_currentMatch, data);
    applyMatchData(_currentMatch, matchId);
    invalidateMatchListCache(matchId);
    invalidatePlayersCache();
  } finally {
    setAppBusy(false);
  }
}

function updateSplitPreview() {
  const preview = document.getElementById('split-preview');
  if (!preview) return;

  // Pay banner already shows per-player when cost is saved
  if (_currentMatch?.totalCost > 0) {
    preview.textContent = '';
    preview.style.display = 'none';
    return;
  }

  const costInput = document.getElementById('total-cost');
  const cost = Number(costInput.value);
  const count = _currentMatch ? _currentMatch.players.length : 0;
  const isExact = getSelectedSplitMode() === 'exact';

  if (cost > 0 && count > 0 && isExact) {
    preview.textContent = 'Set each player\'s amount after saving the total';
    preview.style.display = '';
  } else if (cost > 0 && count > 0) {
    preview.innerHTML = `Each batter owes <strong>₹${Math.ceil(cost / count)}</strong> (₹${cost} ÷ ${count})`;
    preview.style.display = '';
  } else if (cost > 0) {
    preview.textContent = 'Add players to see the split';
    preview.style.display = '';
  } else {
    preview.textContent = '';
    preview.style.display = 'none';
  }
}

async function saveCost() {
  if (!_canWrite) return;
  const cost = Number(document.getElementById('total-cost').value);
  if (!cost || cost <= 0 || !_currentMatch) return;
  if (cost === _lastPersistedCost) return;
  if (cost === _costBlockedValue) return;
  const splitMode = getSelectedSplitMode();
  setAppBusy(true, 'Saving cost…');
  try {
    const data = await api('lockMatch', { matchId: currentMatchId, totalCost: cost, splitMode }, 'POST');
    if (data.error) {
      _costBlockedValue = cost;
      showToast(data.error, 'error');
      return;
    }
    _costBlockedValue = null;
    _lastPersistedCost = cost;
    if (_currentMatch) {
      _currentMatch.totalCost = cost;
      if (data.splitMode === 'exact') applyServerMatchData(_currentMatch, data);
      else applyServerSplit(_currentMatch, data);
      const section = document.getElementById('split-cost-section');
      const wasEditing = isSplitEditing();
      if (section) {
        if (data.splitMode === 'exact') section.dataset.editing = 'true';
        else if (!wasEditing) section.dataset.editing = '';
      }
      applyMatchData(_currentMatch, currentMatchId);
    }
    invalidateMatchListCache(currentMatchId);
  } finally {
    setAppBusy(false);
  }
}

function getPlayerPaymentStatus(match, p) {
  if (!match || !match.totalCost) return 'unpaid';
  if (p.paymentStatus) return p.paymentStatus;
  return p.paid ? 'verified' : 'unpaid';
}

function getPlayerDue(match, p) {
  if (typeof p.due === 'number') return p.due;
  if (p.paid) return 0;
  return getPlayerOwed(match, p);
}

function getPlayerVerifiedPaid(match, p) {
  if (typeof p.verifiedPaid === 'number') return p.verifiedPaid;
  return p.paid ? getPlayerOwed(match, p) : 0;
}

function formatShortTime(isoStr) {
  if (!isoStr) return '';
  try {
    const d = new Date(isoStr);
    if (isNaN(d.getTime())) return '';
    return d.toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit' });
  } catch {
    return '';
  }
}

function renderPayTallyStrip(match) {
  const strip = document.getElementById('pay-tally-strip');
  if (!strip) return;
  const players = match?.players || [];
  if (!match?.totalCost || players.length === 0) {
    strip.style.display = 'none';
    strip.innerHTML = '';
    return;
  }

  let confirmedAmt = 0;
  let claimedAmt = 0;
  let leftAmt = 0;
  for (const p of players) {
    const st = getPlayerPaymentStatus(match, p);
    confirmedAmt += getPlayerVerifiedPaid(match, p);
    if (st === 'claimed') claimedAmt += (p.claimedAmount || getPlayerDue(match, p));
    leftAmt += getPlayerDue(match, p);
  }
  const unpaidOnlyLeft = Math.max(0, leftAmt - claimedAmt);

  const pills = [];
  pills.push(`<span class="tally-pill tally-confirmed">✓ ₹${Math.round(confirmedAmt)} confirmed</span>`);
  if (claimedAmt > 0) {
    pills.push(`<span class="tally-pill tally-claimed">⏳ ₹${Math.round(claimedAmt)} marked paid</span>`);
  }
  if (unpaidOnlyLeft > 0) {
    pills.push(`<span class="tally-pill tally-left">₹${Math.round(unpaidOnlyLeft)} unpaid</span>`);
  }
  strip.innerHTML = pills.join('');
  strip.style.display = '';
}

function renderReconcileBar(match) {
  const bar = document.getElementById('reconcile-bar');
  if (!bar) return;
  if (!_canWrite || !match?.totalCost) {
    bar.style.display = 'none';
    bar.innerHTML = '';
    return;
  }

  const claimed = (match.players || [])
    .filter(p => getPlayerPaymentStatus(match, p) === 'claimed')
    .sort((a, b) => (a.claimTimestamp || '').localeCompare(b.claimTimestamp || ''));

  if (claimed.length === 0) {
    bar.style.display = 'none';
    bar.innerHTML = '';
    return;
  }

  const rowsHtml = claimed.map(p => {
    const amt = p.claimedAmount || getPlayerDue(match, p);
    const timeStr = formatShortTime(p.claimTimestamp);
    const metaParts = [`₹${amt}`];
    if (timeStr) metaParts.push(timeStr);
    if (p.claimNote) metaParts.push(p.claimNote);
    return `
      <div class="reconcile-row">
        <div class="reconcile-info">
          <span class="reconcile-name">${escapeHtml(p.name)}</span>
          <span class="reconcile-meta">${escapeHtml(metaParts.join(' · '))}</span>
        </div>
        <div class="reconcile-actions">
          <button type="button" class="btn-rec-confirm" data-rec-confirm="${escapeAttr(p.name)}">✓ Confirm</button>
          <button type="button" class="btn-rec-reject" data-rec-reject="${escapeAttr(p.name)}" title="Not received in bank">✕</button>
        </div>
      </div>`;
  }).join('');

  bar.innerHTML = `
    <div class="reconcile-head">
      <span class="reconcile-title">Needs bank check (${claimed.length})</span>
      <button type="button" class="btn-confirm-all" data-rec-confirm-all="1">Confirm all (${claimed.length})</button>
    </div>
    <div class="reconcile-list">${rowsHtml}</div>`;
  bar.style.display = '';
}

function renderPlayerList(match) {
  const listEl = document.getElementById('player-list');
  const players = match.players || [];
  const hasCost = match.totalCost > 0;

  if (players.length === 0) {
    listEl.innerHTML = `
      <div class="empty-state" style="padding:32px 24px">
        <img class="empty-logo app-logo" src="logo.png?v=${APP_VERSION}" width="96" height="96" alt="">
        <h3>No one at the crease</h3>
        <p>Type a name above and tap Add</p>
      </div>`;
    return;
  }

  const statusRank = { unpaid: 0, partial: 1, claimed: 2, verified: 3 };
  const sorted = [...players].sort((a, b) => {
    if (hasCost) {
      const ra = statusRank[getPlayerPaymentStatus(match, a)] ?? 0;
      const rb = statusRank[getPlayerPaymentStatus(match, b)] ?? 0;
      if (ra !== rb) return ra - rb;
    }
    return a.name.localeCompare(b.name);
  });

  const isExact = isExactSplit(match);

  listEl.innerHTML = sorted.map((p, i) => {
    const status = getPlayerPaymentStatus(match, p);
    const isVerified = hasCost && status === 'verified';
    const isClaimed = hasCost && status === 'claimed';
    const isPartial = hasCost && status === 'partial';
    const isRejected = hasCost && !isVerified && !isClaimed && !!p.rejected;
    const canToggle = hasCost;
    const showRemove = _canWrite && (!hasCost || isSplitEditing());
    const owed = getPlayerOwed(match, p);
    const due = getPlayerDue(match, p);
    const verifiedPaid = getPlayerVerifiedPaid(match, p);

    let subHtml = '';
    if (hasCost) {
      if (isClaimed) {
        const parts = ['Marked paid'];
        const t = formatShortTime(p.claimTimestamp);
        if (t) parts.push(t);
        if (p.claimNote) parts.push(p.claimNote);
        parts.push(_canWrite ? 'tap to confirm' : 'waiting check');
        subHtml = `<span class="player-sub sub-claimed">${escapeHtml(parts.join(' · '))}</span>`;
      } else if (isPartial) {
        subHtml = `<span class="player-sub sub-partial">₹${verifiedPaid} confirmed · ₹${due} left</span>`;
      } else if (isRejected) {
        subHtml = '<span class="player-sub sub-rejected">Not received yet, please recheck</span>';
      } else if (isVerified && p.credit > 0) {
        subHtml = `<span class="player-sub sub-credit">Confirmed · ₹${p.credit} credit</span>`;
      } else if (!isExact && p.fixed) {
        subHtml = `<span class="player-sub">${owed === halfShare(match) ? 'Half share' : 'Adjusted share'}</span>`;
      }
    }

    const adjustable = !isExact && _canWrite && hasCost && isSplitEditing();
    const shareBtn = adjustable
      ? `<button type="button" class="btn-share" data-player-name="${escapeAttr(p.name)}" data-share-action="${p.fixed ? 'reset' : 'half'}">${p.fixed ? 'Reset' : 'Half'}</button>`
      : '';

    const showNudge = hasCost && _canWrite && !isSplitEditing() && (status === 'unpaid' || status === 'partial');
    const nudgeBtn = showNudge
      ? `<button type="button" class="btn-nudge-player" data-nudge-player="${escapeAttr(p.name)}" title="Send WhatsApp reminder">Remind</button>`
      : '';

    const amountHtml = hasCost
      ? (adjustable || (isExact && _canWrite && !isVerified)
        ? `<span class="player-amount-edit-wrap"><span class="player-amount-prefix">₹</span><input type="number" class="player-amount-input" data-player-name="${escapeAttr(p.name)}" value="${owed}" min="0" inputmode="numeric" aria-label="Amount for ${escapeAttr(p.name)}"></span>`
        : `<span class="player-amount ${isVerified ? 'paid-amount' : ''}">₹${isPartial ? due : owed}</span>`)
      : (showRemove
        ? `<button class="player-remove" data-player-name="${escapeAttr(p.name)}" title="Remove">✕</button>`
        : '');

    const removeHtml = hasCost && showRemove
      ? `<button type="button" class="player-remove" data-player-name="${escapeAttr(p.name)}" title="Remove from match" aria-label="Remove ${escapeAttr(p.name)}">✕</button>`
      : '';

    const exactEdit = isExact && _canWrite && hasCost && !isVerified && isSplitEditing();
    const rowClasses = [
      'player-item',
      isVerified ? 'paid' : '',
      isClaimed ? 'claimed' : '',
      isPartial ? 'partial' : '',
      isRejected ? 'rejected' : '',
      exactEdit || adjustable ? 'player-item-exact' : '',
      !_canWrite && isMe(p.name) ? 'is-me' : ''
    ].filter(Boolean).join(' ');

    const checkIcon = !hasCost ? '✓' : isVerified ? '✓' : isClaimed ? '⏳' : '';

    return `
      <div class="${rowClasses}"
           data-player-name="${escapeAttr(p.name)}"
           data-can-toggle="${canToggle}"
           data-payment-status="${status}"
           data-paid="${isVerified}"
           style="animation-delay:${Math.min(i, 12) * 35}ms">
        <div class="player-checkbox ${hasCost ? '' : 'checked-in'}">${checkIcon}</div>
        <div class="player-main">
          <span class="player-name ${getAdminBypass() ? 'player-name-editable' : ''}" title="${getAdminBypass() ? 'Tap to rename' : escapeAttr(p.name)}" data-rename-name="${escapeAttr(p.name)}" data-rename-id="${escapeAttr(p.playerId || '')}">${escapeHtml(p.name)}${!_canWrite && isMe(p.name) ? ' <span class="me-tag">you</span>' : ''}</span>
          ${subHtml}
        </div>
        <div class="player-right">
          ${nudgeBtn}
          ${shareBtn}
          ${amountHtml}
          ${removeHtml}
        </div>
      </div>`;
  }).join('');
}

function updateSummary(match) {
  const players = match.players || [];
  const summaryBar = document.getElementById('summary-bar');
  if (!match.totalCost || players.length === 0) {
    summaryBar.style.display = 'none';
    return;
  }
  const verifiedCount = players.filter(p => getPlayerPaymentStatus(match, p) === 'verified').length;
  const claimedCount = players.filter(p => getPlayerPaymentStatus(match, p) === 'claimed').length;
  if (verifiedCount === players.length) {
    summaryBar.style.display = 'none';
    return;
  }
  summaryBar.style.display = '';
  const verifiedAmount = players.reduce((s, p) => s + getPlayerVerifiedPaid(match, p), 0);
  const remaining = Math.max(0, Math.round(match.totalCost - verifiedAmount));
  const claimedPart = claimedCount > 0 ? ` · <span style="color:var(--warn)">${claimedCount} to check</span>` : '';
  document.getElementById('summary-text').innerHTML =
    `<strong>${verifiedCount}/${players.length}</strong> confirmed${claimedPart} · <span style="color:var(--warn)">₹${remaining} left</span>`;
}

// --- Bulk Check In ---
const BULK_CHECKIN_MAX = 50;

function parseBulkNames(text) {
  const seen = new Set();
  const names = [];
  for (const part of text.split(/[\r\n,;]+/)) {
    const name = part.trim();
    if (!name) continue;
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    names.push(name);
  }
  return names;
}

function toggleBulkCheckin(forceOpen) {}

// --- Check-in Tabs ---
function switchCheckinTab(tabName) {
  const bar = document.getElementById('checkin-tab-bar');
  if (!bar) return;
  bar.querySelectorAll('.checkin-tab').forEach(t => t.classList.toggle('active', t.dataset.tab === tabName));
  ['type', 'paste', 'pick'].forEach(id => {
    const panel = document.getElementById('tab-' + id);
    if (panel) panel.style.display = id === tabName ? '' : 'none';
  });
  if (tabName === 'pick') {
    ensureKnownPlayers().then(() => renderPickerChips('match'));
  }
}

function initCheckinTabBar() {
  const bar = document.getElementById('checkin-tab-bar');
  if (!bar) return;
  bar.addEventListener('click', e => {
    const tab = e.target.closest('.checkin-tab');
    if (tab) switchCheckinTab(tab.dataset.tab);
  });
}

// --- Picker Chips ---
function renderPickerChips(context) {
  const isMatch = context === 'match';
  const container = document.getElementById(isMatch ? 'player-picker-chips' : 'new-match-picker-chips');
  if (!container) return;
  const selected = isMatch ? _pickerSelectedMatch : _pickerSelectedNew;

  const currentPlayers = isMatch && _currentMatch
    ? new Set(_currentMatch.players.map(p => normalizePlayerKey(p.name)))
    : new Set();

  if (!_knownPlayers.length) {
    container.innerHTML = '<span class="picker-empty">No past players yet</span>';
    updatePickerBtn(context);
    return;
  }

  const sorted = [..._knownPlayers].sort((a, b) => b.matches - a.matches || a.name.localeCompare(b.name));
  container.innerHTML = sorted.map(p => {
    const lower = normalizePlayerKey(p.name);
    const disabled = currentPlayers.has(lower);
    const sel = selected.has(lower);
    const cls = ['picker-chip'];
    if (disabled) cls.push('chip-disabled');
    else if (sel) cls.push('chip-selected');
    return `<button type="button" class="${cls.join(' ')}" data-player="${escapeAttr(p.name)}" data-ctx="${context}"${disabled ? ' disabled' : ''}>${escapeHtml(p.name)}</button>`;
  }).join('');

  updatePickerBtn(context);
}

function updatePickerBtn(context) {
  if (context === 'match') {
    const btn = document.getElementById('btn-picker-add');
    if (btn) {
      const n = _pickerSelectedMatch.size;
      btn.disabled = n === 0;
      btn.textContent = n ? `Add ${n} player${n > 1 ? 's' : ''}` : 'Add selected';
    }
  } else {
    const hint = document.getElementById('new-match-picker-count');
    if (hint) {
      const n = _pickerSelectedNew.size;
      hint.textContent = n ? `${n} player${n > 1 ? 's' : ''} selected` : '';
    }
  }
}

function handleChipClick(e) {
  const chip = e.target.closest('.picker-chip');
  if (!chip || chip.classList.contains('chip-disabled')) return;
  const name = chip.dataset.player;
  const ctx = chip.dataset.ctx;
  const sel = ctx === 'match' ? _pickerSelectedMatch : _pickerSelectedNew;
  const key = normalizePlayerKey(name);
  if (sel.has(key)) sel.delete(key);
  else sel.add(key);
  chip.classList.toggle('chip-selected', sel.has(key));
  updatePickerBtn(ctx);
}

document.addEventListener('click', e => {
  if (e.target.closest('.picker-chip')) handleChipClick(e);
});

function invalidateHistoryForNames(names) {
  names.forEach(name => {
    const p = _knownPlayers.find(k => normalizePlayerKey(k.name) === normalizePlayerKey(name));
    if (p?.playerId) invalidatePlayerHistoryCache(p.playerId);
  });
}

function applyBatchCheckInLocally(names, data) {
  if (!_currentMatch) return;
  const existing = new Set(_currentMatch.players.map(p => p.name.toLowerCase()));
  for (const name of names) {
    const key = name.toLowerCase();
    if (!existing.has(key)) {
      _currentMatch.players.push({
        name,
        playerId: '',
        amountOwed: data.perPlayerCost || 0,
        paid: false,
        paidTimestamp: ''
      });
      existing.add(key);
    }
  }
  if (data.players) applyServerMatchData(_currentMatch, data);
  else if (data.perPlayerCost) applyServerSplit(_currentMatch, data);
  else if (!isExactSplit(_currentMatch)) applyExpectedSplit(_currentMatch);
  applyMatchData(_currentMatch, currentMatchId);
  invalidateHistoryForNames(names);
  invalidatePlayersCache();
}

async function handlePickerCheckIn() {
  if (_checkInPending || !_pickerSelectedMatch.size) return;
  const names = _knownPlayers
    .filter(p => _pickerSelectedMatch.has(normalizePlayerKey(p.name)))
    .map(p => p.name);
  if (!names.length) return;

  _checkInPending = true;
  const btn = document.getElementById('btn-picker-add');
  setBtnBusy(btn, true, 'Adding…', 'Add selected');
  setAppBusy(true, `Adding ${names.length} player${names.length === 1 ? '' : 's'}…`);

  let data;
  try {
    data = await api('checkInBatch', { matchId: currentMatchId, playerNames: names }, 'POST');
  } finally {
    _checkInPending = false;
    setBtnBusy(btn, false, 'Adding…', 'Add selected');
    setAppBusy(false);
  }

  if (data.error) return showToast(data.error, 'error');

  _pickerSelectedMatch.clear();
  _costBlockedValue = null;
  names.forEach(addKnownPlayerName);
  applyBatchCheckInLocally(names, data);
  invalidateMatchListCache(currentMatchId);
  renderPickerChips('match');

  const added = data.added || 0;
  const skipped = data.skipped || 0;
  if (added === 0 && skipped > 0) showToast('Everyone was already on the list', 'error');
  else if (skipped > 0) { haptic(HAPTIC.tick); showToast(`Added ${added} · ${skipped} already on list`); }
  else { haptic(HAPTIC.tick); showToast(`Added ${added} player${added === 1 ? '' : 's'}!`); }
}

// --- New Match Picker Modal ---
let _pickerModalTemp = new Set();

async function openNewMatchPicker() {
  _pickerModalTemp = new Set(_pickerSelectedNew);
  const modal = document.getElementById('picker-modal');
  const search = document.getElementById('picker-search');
  const list = document.getElementById('picker-list');
  if (modal && !modal.open) modal.showModal();
  if (search) search.value = '';
  if (list) list.innerHTML = '<span class="picker-empty">Loading players…</span>';
  updatePickerModalBtn();
  await ensureKnownPlayers();
  renderPickerModalList();
  if (search) {
    setTimeout(() => search.focus(), 50);
    search.oninput = debounce(
      () => renderPickerModalList(search.value.trim().toLowerCase()),
      150
    );
  }
}

function closeNewMatchPicker() {
  const modal = document.getElementById('picker-modal');
  if (modal && modal.open) modal.close();
}

function refreshOpenPickerModal() {
  const modal = document.getElementById('picker-modal');
  if (!modal?.open) return;
  const search = document.getElementById('picker-search');
  renderPickerModalList((search?.value || '').trim().toLowerCase());
}

function renderPickerModalList(filter = '') {
  const list = document.getElementById('picker-list');
  if (!list) return;
  const sorted = [..._knownPlayers].sort((a, b) => b.matches - a.matches || a.name.localeCompare(b.name));
  const filtered = filter
    ? sorted.filter(p => normalizePlayerKey(p.name).includes(filter))
    : sorted;

  if (!filtered.length) {
    list.innerHTML = `<span class="picker-empty">${filter ? 'No players match your search' : 'No past players yet'}</span>`;
    updatePickerModalBtn();
    return;
  }

  list.innerHTML = filtered.map(p => {
    const key = normalizePlayerKey(p.name);
    const sel = _pickerModalTemp.has(key);
    return `<div class="picker-list-item ${sel ? 'selected' : ''}" data-player-key="${escapeAttr(key)}" data-player-name="${escapeAttr(p.name)}">
      <div class="picker-list-check">${sel ? '✓' : ''}</div>
      <span class="picker-list-name">${escapeHtml(p.name)}</span>
      <span class="picker-list-meta">${p.matches} game${p.matches !== 1 ? 's' : ''}</span>
    </div>`;
  }).join('');

  updatePickerModalBtn();
}

function updatePickerModalBtn() {
  const btn = document.getElementById('picker-modal-add');
  if (!btn) return;
  const n = _pickerModalTemp.size;
  btn.disabled = n === 0;
  btn.textContent = n ? `Add ${n}` : 'Add';
}

function handlePickerListClick(e) {
  const item = e.target.closest('.picker-list-item');
  if (!item) return;
  const key = item.dataset.playerKey;
  if (!key) return;
  if (_pickerModalTemp.has(key)) _pickerModalTemp.delete(key);
  else _pickerModalTemp.add(key);
  item.classList.toggle('selected', _pickerModalTemp.has(key));
  const check = item.querySelector('.picker-list-check');
  if (check) check.textContent = _pickerModalTemp.has(key) ? '✓' : '';
  updatePickerModalBtn();
}

function confirmNewMatchPicker() {
  _pickerSelectedNew.clear();
  _pickerModalTemp.forEach(k => _pickerSelectedNew.add(k));
  closeNewMatchPicker();
  renderNewMatchPickerTags();
}

function renderNewMatchPickerTags() {
  const container = document.getElementById('new-match-picker-tags');
  if (!container) return;
  if (!_pickerSelectedNew.size) { container.innerHTML = ''; return; }

  container.innerHTML = [..._pickerSelectedNew].map(key => {
    const p = _knownPlayers.find(pl => normalizePlayerKey(pl.name) === key);
    const name = p ? p.name : key;
    return `<span class="picker-tag">${escapeHtml(name)}<button type="button" class="picker-tag-x" data-key="${escapeAttr(key)}" onclick="removePickerTag(this.dataset.key)">&times;</button></span>`;
  }).join('');
}

function removePickerTag(key) {
  _pickerSelectedNew.delete(key);
  renderNewMatchPickerTags();
}

// --- Rename Player Modal ---
let _renameTarget = { name: '', playerId: '' };

function openRenameModal(name, playerId) {
  if (!getAdminBypass()) return showToast('Only organizers can do this — sign in first', 'error');
  _renameTarget = { name, playerId: playerId || '' };
  const modal = document.getElementById('rename-modal');
  const input = document.getElementById('rename-input');
  const deleteBtn = document.getElementById('rename-delete-btn');
  
  input.value = name;
  
  if (deleteBtn) {
    deleteBtn.style.display = (playerId && getAdminBypass()) ? '' : 'none';
  }
  
  if (modal && !modal.open) modal.showModal();
  setTimeout(() => { input.focus(); input.select(); }, 50);
}

function closeRenameModal() {
  const modal = document.getElementById('rename-modal');
  if (modal && modal.open) modal.close();
}

async function confirmRenamePlayer() {
  const input = document.getElementById('rename-input');
  const newName = input.value.trim();
  if (!newName) return showToast('Name cannot be empty', 'error');
  if (newName === _renameTarget.name) return closeRenameModal();

  const btn = document.getElementById('rename-save-btn');
  setBtnBusy(btn, true, 'Saving…', 'Save');
  setAppBusy(true, 'Saving name…');

  const token = getAdminBypass() || getAuthToken(currentMatchId);
  const payload = { action: 'renamePlayer', newName, writeToken: token };
  if (_renameTarget.playerId) payload.playerId = _renameTarget.playerId;
  else payload.oldName = _renameTarget.name;
  if (currentMatchId) payload.matchId = currentMatchId;

  try {
    const data = await api('renamePlayer', payload, 'POST');
    if (data.error) return showToast(data.error, 'error');

    closeRenameModal();
    showToast(`Renamed to ${newName}`);

    invalidatePlayerHistoryCache(_renameTarget.playerId || null);
    invalidatePlayersCache();
    const onStats = document.getElementById('view-stats')?.style.display !== 'none';
    const refresh = [];
    if (currentMatchId) refresh.push(loadMatch(currentMatchId, { silent: true, force: true }));
    if (onStats) refresh.push(loadStats(true));
    else refresh.push(ensureKnownPlayers(true));
    await Promise.all(refresh);
  } finally {
    setBtnBusy(btn, false, 'Saving…', 'Save');
    setAppBusy(false);
  }
}

// --- Delete Player (from roster) ---
async function handleDeletePlayer(playerId, name) {
  if (!confirm(`Remove "${name}" from the roster?\nOnly works if they have no match history.`)) return;

  const token = getAdminBypass();
  if (!token) return showToast('Only organizers can do this — sign in first', 'error');

  setAppBusy(true, 'Removing from roster…');
  try {
    const data = await api('deletePlayer', { playerId, writeToken: token }, 'POST');
    if (data.error) return showToast(data.error, 'error');
    showToast(`${name} removed from roster`);
    invalidatePlayerHistoryCache(playerId);
    await ensureKnownPlayers(true);
    loadStats();
  } finally {
    setAppBusy(false);
  }
}

async function deletePlayerFromRenameModal() {
  if (!_renameTarget.playerId) return showToast('Cannot delete player without ID', 'error');
  
  if (!confirm(`Remove "${_renameTarget.name}" from the roster?\nOnly works if they have no match history.`)) return;

  const token = getAdminBypass();
  if (!token) return showToast('Only organizers can do this — sign in first', 'error');

  const deleteBtn = document.getElementById('rename-delete-btn');
  setBtnBusy(deleteBtn, true, 'Deleting…', 'Delete from roster');
  setAppBusy(true, 'Removing from roster…');
  try {
    const data = await api('deletePlayer', { playerId: _renameTarget.playerId, writeToken: token }, 'POST');
    if (data.error) return showToast(data.error, 'error');
    closeRenameModal();
    showToast(`${_renameTarget.name} removed from roster`);
    invalidatePlayerHistoryCache(_renameTarget.playerId);
    await ensureKnownPlayers(true);
    loadStats();
  } finally {
    setBtnBusy(deleteBtn, false, 'Deleting…', 'Delete from roster');
    setAppBusy(false);
  }
}

async function handleBulkCheckIn() {
  const ta = document.getElementById('bulk-checkin-names');
  if (!ta || _checkInPending) return;

  const names = parseBulkNames(ta.value);
  if (!names.length) return showToast('Paste at least one name', 'error');
  if (names.length > BULK_CHECKIN_MAX) {
    return showToast(`Max ${BULK_CHECKIN_MAX} names at once`, 'error');
  }

  hideSuggestions();
  _checkInPending = true;
  const bulkBtn = document.getElementById('btn-bulk-checkin');
  ta.disabled = true;
  setBtnBusy(bulkBtn, true, 'Adding…', 'Add all');
  setAppBusy(true, `Adding ${names.length} player${names.length === 1 ? '' : 's'}…`);

  let data;
  try {
    data = await api('checkInBatch', { matchId: currentMatchId, playerNames: names }, 'POST');
  } finally {
    ta.disabled = false;
    _checkInPending = false;
    setBtnBusy(bulkBtn, false, 'Adding…', 'Add all');
    setAppBusy(false);
  }

  if (data.error) return showToast(data.error, 'error');

  ta.value = '';
  _costBlockedValue = null;
  names.forEach(addKnownPlayerName);
  applyBatchCheckInLocally(names, data);
  invalidateMatchListCache(currentMatchId);

  const added = data.added || 0;
  const skipped = data.skipped || 0;
  if (added === 0 && skipped > 0) {
    showToast('Everyone was already on the list', 'error');
  } else if (skipped > 0) {
    showToast(`Added ${added} · ${skipped} already on list`);
  } else {
    showToast(`Added ${added} player${added === 1 ? '' : 's'}!`);
  }
  if (data.splitMode === 'exact' && data.remaining > 0) {
    setTimeout(() => showToast(`₹${data.remaining} still unassigned — set amounts`, 'info'), 600);
  }
}

// --- Check In ---
async function handleCheckIn() {
  const input = document.getElementById('checkin-name');
  const name = input.value.trim();
  if (!name) return showToast('Enter a name', 'error');
  if (_checkInPending) return;

  hideSuggestions();
  _checkInPending = true;
  input.disabled = true;
  const addBtn = document.getElementById('btn-checkin-add');
  setBtnBusy(addBtn, true, 'Adding…', 'Add');
  setAppBusy(true, 'Adding player…');

  let data;
  try {
    data = await api('checkIn', { matchId: currentMatchId, playerName: name }, 'POST');
  } finally {
    input.disabled = false;
    _checkInPending = false;
    setBtnBusy(addBtn, false, 'Adding…', 'Add');
    setAppBusy(false);
  }

  if (data.error) return showToast(data.error, 'error');

  input.value = '';
  _costBlockedValue = null;
  if (_currentMatch) {
    const key = name.toLowerCase();
    if (!_currentMatch.players.some(p => p.name.toLowerCase() === key)) {
      _currentMatch.players.push({
        name,
        playerId: '',
        amountOwed: data.perPlayerCost || 0,
        paid: false,
        paidTimestamp: ''
      });
    }
    if (data.players || data.splitMode === 'exact') applyServerMatchData(_currentMatch, data);
    else if (data.perPlayerCost) applyServerSplit(_currentMatch, data);
    else if (!isExactSplit(_currentMatch)) applyExpectedSplit(_currentMatch);
    applyMatchData(_currentMatch, currentMatchId);
    addKnownPlayerName(name);
    invalidateHistoryForNames([name]);
    invalidatePlayersCache();
  }
  haptic(HAPTIC.tick);
  showToast(`${name} is at the crease!`);
  if (data.splitMode === 'exact' && data.remaining > 0) {
    setTimeout(() => showToast(`Set amount for ${name} (₹${data.remaining} unassigned)`, 'info'), 600);
  }
  invalidateMatchListCache(currentMatchId);
}

// --- Remove Player ---
async function handleRemovePlayer(name) {
  if (!_canWrite) return showToast('View-only link — cannot remove players', 'error');
  const player = _currentMatch?.players.find(p => p.name.toLowerCase() === name.toLowerCase());
  if (player && _currentMatch.totalCost > 0) {
    if (getPlayerVerifiedPaid(_currentMatch, player) > 0) {
      const how = getPlayerPaymentStatus(_currentMatch, player) === 'verified'
        ? 'Tap their row to reverse it'
        : 'Tap their row to confirm the rest, tap again to reverse';
      return showToast(`${player.name} has a confirmed payment. ${how}, then remove.`, 'error', 6000);
    }
    const claim = getPlayerPaymentStatus(_currentMatch, player) === 'claimed'
      ? `\n\n${player.name} has marked this as paid. That mark will be deleted.`
      : '';
    if (!confirm(`Remove ${player.name} from this match?\nThe split will be updated.${claim}`)) return;
  }
  setAppBusy(true, 'Removing player…');
  let data;
  try {
    data = await api('removePlayer', { matchId: currentMatchId, playerName: name }, 'POST');
  } finally {
    setAppBusy(false);
  }
  if (data.error) return showToast(data.error, 'error');
  if (_currentMatch) {
    const removed = _currentMatch.players.find(p => p.name.toLowerCase() === name.toLowerCase());
    _currentMatch.players = _currentMatch.players.filter(
      p => p.name.toLowerCase() !== name.toLowerCase()
    );
    if (data.players || data.splitMode === 'exact') applyServerMatchData(_currentMatch, data);
    else if (data.perPlayerCost) applyServerSplit(_currentMatch, data);
    else if (!isExactSplit(_currentMatch)) applyExpectedSplit(_currentMatch);
    applyMatchData(_currentMatch, currentMatchId);
    if (removed?.playerId) invalidatePlayerHistoryCache(removed.playerId);
    invalidatePlayersCache();
  }
  showToast(`${name} removed`);
  invalidateMatchListCache(currentMatchId);
}

// --- Delete Match ---
async function handleDeleteMatch() {
  if (!_canWrite) return showToast('View-only link — cannot delete match', 'error');
  let msg = 'Delete this match?\nThis cannot be undone.';
  if (_currentMatch?.players?.length) {
    const unpaid = _currentMatch.players.filter(p => !p.paid);
    const unpaidAmt = unpaid.reduce((s, p) => s + (p.amountOwed || 0), 0);
    if (unpaid.length > 0 && unpaidAmt > 0) {
      msg = `⚠ ${unpaid.length} player${unpaid.length > 1 ? 's haven\'t' : ' hasn\'t'} paid yet (₹${unpaidAmt} outstanding).\nDeleting will remove all payment records.\n\nAre you sure?`;
    } else if (unpaid.length > 0) {
      msg = `${unpaid.length} player${unpaid.length > 1 ? 's' : ''} checked in.\nDeleting will remove all records.\n\nAre you sure?`;
    } else {
      msg = 'All payments settled.\nDelete this match?';
    }
  }
  if (!confirm(msg)) return;

  const token = getAuthToken(currentMatchId);
  if (!token) return showToast('Only organizers can do this — sign in first', 'error');

  setAppBusy(true, 'Deleting match…');
  let data;
  try {
    data = await api('deleteMatch', { matchId: currentMatchId, writeToken: token }, 'POST');
  } finally {
    setAppBusy(false);
  }
  if (data.error) {
    const msg = /write token/i.test(data.error)
      ? 'Admin token missing or expired. Use the link from when you created this match.'
      : data.error;
    return showToast(msg, 'error');
  }

  try {
    localStorage.removeItem(writeTokenKey(currentMatchId));
    sessionStorage.removeItem(writeTokenKey(currentMatchId));
  } catch (e) {}

  invalidateMatchListCache(currentMatchId);
  invalidatePlayersCache();
  showToast('Match deleted');
  location.hash = '#/';
}

// --- 3-State Payment Actions (Trust-first + Organizer Verification) ---

function handlePlayerRowTap(el, playerName) {
  if (!_currentMatch || !_currentMatch.totalCost) return;
  const player = _currentMatch.players.find(
    p => p.name.toLowerCase() === playerName.toLowerCase()
  );
  if (!player) return;

  const status = getPlayerPaymentStatus(_currentMatch, player);

  if (_canWrite) {
    // Organizer: 1-tap direct confirm from unpaid/partial/claimed; safe confirm before reversing verified
    if (status === 'verified') {
      if (!confirm(`Reverse confirmed payment for ${player.name}?`)) return;
      reversePlayerPayment(el, player.name);
    } else {
      verifyPlayerPayment(el, player.name);
    }
    return;
  }

  // Player flow: double confirmation prevents accidental clicks
  if (status === 'verified') {
    showToast('Payment confirmed by organizer!');
    return;
  }
  if (status === 'claimed') {
    if (confirm(`Withdraw your payment mark for ${player.name}?`)) {
      cancelPlayerClaim(el, player.name);
    }
    return;
  }

  openPayConfirmModal(player, el);
}

function openPayConfirmModal(player, el) {
  const modal = document.getElementById('pay-confirm-modal');
  const summary = document.getElementById('pay-confirm-summary');
  const noteInput = document.getElementById('pay-confirm-note');
  const submitBtn = document.getElementById('pay-confirm-submit');
  if (!modal || !_currentMatch) return;

  const due = getPlayerDue(_currentMatch, player);
  _payConfirmTarget = { playerName: player.name, amount: due, el };

  if (summary) {
    const payTo = _currentMatch.payTo ? ` to ${escapeHtml(_currentMatch.payTo)}` : '';
    const upi = _currentMatch.payToUPI ? ` (${escapeHtml(_currentMatch.payToUPI)})` : '';
    summary.innerHTML = `Mark <strong>${escapeHtml(player.name)}</strong> as paid <strong>₹${due}</strong>${payTo}${upi}?`;
  }
  if (noteInput) noteInput.value = '';
  if (submitBtn) submitBtn.textContent = `Yes, I've paid ₹${due}`;

  if (!modal.open) modal.showModal();
}

function closePayConfirmModal() {
  _payConfirmTarget = null;
  const modal = document.getElementById('pay-confirm-modal');
  if (modal && modal.open) modal.close();
}

async function submitPayConfirm() {
  if (!_payConfirmTarget) return;
  const { playerName, amount, el } = _payConfirmTarget;
  const note = (document.getElementById('pay-confirm-note')?.value || '').trim();
  closePayConfirmModal();
  await claimPlayerPayment(el, playerName, amount, note);
}

function applyMatchUpdateFromAction(data, playerName, fallbackMutate) {
  if (data.match) {
    applyMatchData(data.match, currentMatchId);
  } else if (_currentMatch) {
    const player = _currentMatch.players.find(p => p.name.toLowerCase() === playerName.toLowerCase());
    if (player && fallbackMutate) fallbackMutate(player);
    renderPayTallyStrip(_currentMatch);
    renderReconcileBar(_currentMatch);
    renderMeCard(_currentMatch);
    renderPlayerList(_currentMatch);
    updateSummary(_currentMatch);
  }
  invalidateMatchListCache(currentMatchId);
  invalidatePlayersCache();
  invalidatePlayerHistoryCache();
}

function celebrateIfAllSettled() {
  if (!_currentMatch || !_currentMatch.totalCost || !_currentMatch.players?.length) return;
  const allVerified = _currentMatch.players.every(p => getPlayerPaymentStatus(_currentMatch, p) === 'verified');
  if (allVerified) {
    haptic(HAPTIC.success);
    showToast('All out! Every player is confirmed!');
    fireConfetti();
  }
}

async function claimPlayerPayment(el, playerName, amount, note = '') {
  if (_markPaidPending.has(playerName)) return;
  _markPaidPending.add(playerName);
  if (el) el.classList.add('settling');
  setAppBusy(true, 'Marking paid…');

  let data;
  try {
    if (_apiV2) {
      data = await api('claimPaid', { matchId: currentMatchId, playerName, amount, note }, 'POST');
    } else {
      data = await api('markPaid', { matchId: currentMatchId, playerName, paid: true }, 'POST');
    }
  } finally {
    _markPaidPending.delete(playerName);
    if (el) el.classList.remove('settling');
    setAppBusy(false);
  }

  if (data.error) return showToast(data.error, 'error');
  haptic(HAPTIC.confirm);

  applyMatchUpdateFromAction(data, playerName, (p) => {
    if (_apiV2) {
      p.paymentStatus = 'claimed';
      p.claimedAmount = amount;
      p.claimNote = note;
      p.claimTimestamp = new Date().toISOString();
      p.rejected = false;
    } else {
      p.paid = true;
      p.paidTimestamp = new Date().toISOString();
    }
  });

  if (_apiV2) {
    showToast('Marked paid! Organizer will confirm after checking UPI');
  } else {
    showPaidUndoToast(playerName, el);
    celebrateIfAllSettled();
  }
}

async function cancelPlayerClaim(el, playerName) {
  if (_markPaidPending.has(playerName)) return;
  _markPaidPending.add(playerName);
  setAppBusy(true, 'Withdrawing…');
  let data;
  try {
    data = await api('cancelClaim', { matchId: currentMatchId, playerName }, 'POST');
  } finally {
    _markPaidPending.delete(playerName);
    setAppBusy(false);
  }
  if (data.error) return showToast(data.error, 'error');
  applyMatchUpdateFromAction(data, playerName, (p) => {
    p.paymentStatus = p.verifiedPaid > 0 ? 'partial' : 'unpaid';
    p.claimedAmount = 0;
    p.claimNote = '';
  });
  showToast('Payment mark withdrawn');
}

async function verifyPlayerPayment(el, playerName) {
  if (_markPaidPending.has(playerName)) return;
  _markPaidPending.add(playerName);
  if (el) el.classList.add('settling');
  setAppBusy(true, 'Confirming payment…');
  let data;
  try {
    if (_apiV2) {
      data = await api('verifyPaid', { matchId: currentMatchId, playerName }, 'POST');
    } else {
      data = await api('markPaid', { matchId: currentMatchId, playerName, paid: true }, 'POST');
    }
  } finally {
    _markPaidPending.delete(playerName);
    if (el) el.classList.remove('settling');
    setAppBusy(false);
  }
  if (data.error) return showToast(data.error, 'error');
  haptic(HAPTIC.confirm);

  applyMatchUpdateFromAction(data, playerName, (p) => {
    p.paid = true;
    p.paymentStatus = 'verified';
    p.verifiedPaid = getPlayerOwed(_currentMatch, p);
    p.due = 0;
    p.claimedAmount = 0;
    p.rejected = false;
    p.paidTimestamp = new Date().toISOString();
  });

  showToast(`${playerName} confirmed!`);
  celebrateIfAllSettled();
}

async function handleVerifyAllClaimed() {
  if (!_canWrite || !currentMatchId) return;
  setAppBusy(true, 'Confirming all…');
  let data;
  try {
    data = await api('verifyAllClaimed', { matchId: currentMatchId }, 'POST');
  } finally {
    setAppBusy(false);
  }
  if (data.error) return showToast(data.error, 'error');
  if (data.match) applyMatchData(data.match, currentMatchId);
  invalidateMatchListCache(currentMatchId);
  invalidatePlayersCache();
  invalidatePlayerHistoryCache();
  showToast(`Confirmed ${data.verifiedCount || 0} payment${data.verifiedCount === 1 ? '' : 's'}!`);
  celebrateIfAllSettled();
}

// --- Payments to check, across every match ---
let _claims = [];
const _claimsOff = new Set();

function renderChecksBanner(matches) {
  const banner = document.getElementById('checks-banner');
  if (!banner) return;
  const count = matches.reduce((s, m) => s + (Number(m.claimedCount) || 0), 0);
  const amount = matches.reduce((s, m) => s + (Number(m.claimedAmount) || 0), 0);
  banner.hidden = !count;
  document.getElementById('checks-banner-text').textContent =
    `${count} payment${count === 1 ? '' : 's'} to check · ₹${Math.round(amount * 100) / 100}`;
}

async function openChecksModal() {
  if (!getAdminBypass()) return showToast('Organizer login required', 'error');
  setAppBusy(true, 'Loading payments…');
  let data;
  try {
    data = await api('claims', {}, 'GET', { auth: true });
  } finally {
    setAppBusy(false);
  }
  if (data.error) return showToast(data.error, 'error');
  _claims = data.claims || [];
  _claimsOff.clear();
  if (!_claims.length) {
    showToast('Nothing to check right now');
    return loadMatches(true);
  }
  renderChecksList();
  document.getElementById('checks-modal').showModal();
}

function renderChecksList() {
  let lastMatch = null;
  document.getElementById('checks-list').innerHTML = _claims.map((c, i) => {
    const header = c.matchId !== lastMatch
      ? `<div class="checks-match">${escapeHtml(formatDate(c.date))} · paid to ${escapeHtml(c.payTo)}</div>` : '';
    lastMatch = c.matchId;
    const meta = [formatShortTime(c.claimTimestamp), c.note].filter(Boolean).join(' · ');
    return `${header}
      <label class="checks-row">
        <input type="checkbox" data-claim="${i}" ${_claimsOff.has(i) ? '' : 'checked'}>
        <span class="checks-who"><span class="checks-name">${escapeHtml(c.name)}</span>${meta ? `<span class="checks-meta">${escapeHtml(meta)}</span>` : ''}</span>
        <span class="player-amount">₹${c.amount}</span>
      </label>`;
  }).join('');
  updateChecksTotal();
}

function toggleClaim(input) {
  const i = Number(input.dataset.claim);
  if (input.checked) _claimsOff.delete(i);
  else _claimsOff.add(i);
  updateChecksTotal();
}

function updateChecksTotal() {
  const picked = _claims.filter((_, i) => !_claimsOff.has(i));
  const total = Math.round(picked.reduce((s, c) => s + c.amount, 0) * 100) / 100;
  const btn = document.getElementById('checks-confirm');
  btn.disabled = !picked.length;
  btn.textContent = picked.length ? `Confirm ${picked.length} · ₹${total}` : 'Confirm';
}

function closeChecksModal() {
  const modal = document.getElementById('checks-modal');
  if (modal?.open) modal.close();
}

async function confirmChecks() {
  const items = _claims.filter((_, i) => !_claimsOff.has(i))
    .map(({ matchId, playerId, amount, claimTimestamp }) => ({ matchId, playerId, amount, claimTimestamp }));
  if (!items.length) return;
  setAppBusy(true, 'Confirming…');
  document.getElementById('checks-confirm').disabled = true;
  let data;
  try {
    data = await api('verifyClaims', { items }, 'POST');
  } finally {
    setAppBusy(false);
    updateChecksTotal();
  }
  if (data.error) return showToast(data.error, 'error');
  closeChecksModal();
  invalidateMatchListCache();
  invalidateMatchDetailCache();
  invalidatePlayersCache();
  invalidatePlayerHistoryCache();
  const skipped = data.skippedCount ? ` ${data.skippedCount} changed since you opened this, so check again.` : '';
  showToast(`Confirmed ${data.confirmedCount} · ₹${data.confirmedAmount}.${skipped}`, data.skippedCount ? 'info' : undefined);
  loadMatches(true);
}

async function rejectPlayerClaim(playerName) {
  if (!_canWrite || !currentMatchId) return;
  if (!confirm(`Mark ${playerName}'s payment as not received?\n\nThey'll move back to Pending so you can send a reminder.`)) return;
  setAppBusy(true, 'Updating…');
  let data;
  try {
    data = await api('rejectClaim', { matchId: currentMatchId, playerName, note: 'Not received in bank' }, 'POST');
  } finally {
    setAppBusy(false);
  }
  if (data.error) return showToast(data.error, 'error');
  applyMatchUpdateFromAction(data, playerName, (p) => {
    p.paymentStatus = p.verifiedPaid > 0 ? 'partial' : 'unpaid';
    p.claimedAmount = 0;
    p.rejected = true;
    p.rejectedNote = 'Not received in bank';
  });
  showToast(`${playerName} moved back to pending`);
}

async function reversePlayerPayment(el, playerName) {
  if (_markPaidPending.has(playerName)) return;
  _markPaidPending.add(playerName);
  setAppBusy(true, 'Reversing…');
  let data;
  try {
    if (_apiV2) {
      data = await api('reversePayment', { matchId: currentMatchId, playerName }, 'POST');
    } else {
      const token = getUndoAuthToken(currentMatchId);
      if (!token) return showToast('Could not undo — ask organizer', 'error');
      data = await api('markPaid', { matchId: currentMatchId, playerName, paid: false, writeToken: token }, 'POST');
    }
  } finally {
    _markPaidPending.delete(playerName);
    setAppBusy(false);
  }
  if (data.error) return showToast(data.error, 'error');
  applyMatchUpdateFromAction(data, playerName, (p) => {
    p.paid = false;
    p.paymentStatus = 'unpaid';
    p.verifiedPaid = 0;
    p.due = getPlayerOwed(_currentMatch, p);
    p.paidTimestamp = '';
  });
  showToast('Payment reversed');
}

// Kept for undo toast backward compatibility on legacy Apps Script backend
async function togglePaid(el, playerName, paid) {
  if (paid) return verifyPlayerPayment(el, playerName);
  return reversePlayerPayment(el, playerName);
}

// --- Player Stats ---
let _statsLoadSeq = 0;
let _statsSearchQuery = '';

// Marked paid by the player, not yet confirmed by the organizer
function statChecking(p) {
  return Math.min(Number(p.claimedTotal) || 0, Number(p.outstanding) || 0);
}

// What the player still has to pay
function statDue(p) {
  return Math.round(((Number(p.outstanding) || 0) - statChecking(p)) * 100) / 100;
}

function applyStatsSortAndFilter(players) {
  let filtered = _statsFilter === 'dues'
    ? players.filter(p => statDue(p) > 0)
    : [...players];

  const q = (_statsSearchQuery || '').trim().toLowerCase();
  if (q) {
    filtered = filtered.filter(p => (p.name || '').toLowerCase().includes(q));
  }

  filtered.sort((a, b) => {
    const value = p => _statsSortKey === 'outstanding' ? statDue(p) : p[_statsSortKey];
    const va = value(a), vb = value(b);
    if (typeof va === 'string') {
      return _statsSortAsc ? va.localeCompare(vb) : vb.localeCompare(va);
    }
    return _statsSortAsc ? va - vb : vb - va;
  });
  return filtered;
}

function setStatsSearch(query) {
  _statsSearchQuery = query || '';
  if (!window._statsPlayers) return;
  const displayPlayers = applyStatsSortAndFilter(window._statsPlayers);
  const body = document.getElementById('stats-cards-body');
  if (!body) return;
  if (displayPlayers.length === 0) {
    const msg = _statsSearchQuery.trim()
      ? `No players matching "${escapeHtml(_statsSearchQuery.trim())}"`
      : 'Everyone is settled up!';
    body.innerHTML = `<div class="empty-state" style="padding:32px 20px"><p>${msg}</p></div>`;
    return;
  }
  renderStatsCards(displayPlayers);
}

function nudgeStatsDuePlayer(name, amount) {
  const amt = Math.round(Number(amount) || 0);
  if (!name || amt <= 0) return;
  const link = window.location.origin + window.location.pathname;
  openWhatsAppOrCopy(
    `Hi ${name}, quick reminder: ₹${amt} is pending for cricket. Once paid, mark it here: ${link}`,
    `Reminder for ${name} copied!`
  );
}

function setStatsFilter(filter) {
  _statsFilter = filter || 'all';
  if (window._statsPlayers) renderStatsUI(window._statsPlayers);
}

function renderStatsUI(players) {
  const tableWrap = document.getElementById('stats-table-wrap');
  const noStats = document.getElementById('no-stats');
  if (!tableWrap || !noStats) return;

  if (players.length === 0) {
    tableWrap.innerHTML = '';
    noStats.style.display = '';
    return;
  }

  noStats.style.display = 'none';
  window._statsPlayers = players;
  const duesCount = players.filter(p => statDue(p) > 0).length;
  tableWrap.innerHTML = `
      <div class="stats-search-wrap">
        <input type="search" id="stats-search-input" class="input stats-search-input" placeholder="Search ${players.length} players…" value="${escapeAttr(_statsSearchQuery)}" oninput="setStatsSearch(this.value)" autocomplete="off">
      </div>
      <div class="filter-pills" style="margin-top:0">
        <button type="button" class="filter-pill${_statsFilter === 'all' ? ' active' : ''}" onclick="setStatsFilter('all')">All (${players.length})</button>
        <button type="button" class="filter-pill${_statsFilter === 'dues' ? ' active' : ''}" onclick="setStatsFilter('dues')">Has Dues (${duesCount})</button>
      </div>
      <div class="stats-sort-bar">
        <span class="stats-sort-label">Sort:</span>
        <button class="stats-sort-btn${_statsSortKey === 'matches' ? ' active' : ''}" id="ssb-matches" onclick="sortStats('matches')">Games</button>
        <button class="stats-sort-btn${_statsSortKey === 'outstanding' ? ' active' : ''}" id="ssb-outstanding" onclick="sortStats('outstanding')">Due ↑</button>
        <button class="stats-sort-btn${_statsSortKey === 'totalOwed' ? ' active' : ''}" id="ssb-totalOwed" onclick="sortStats('totalOwed')">Owed</button>
        <button class="stats-sort-btn${_statsSortKey === 'name' ? ' active' : ''}" id="ssb-name" onclick="sortStats('name')">A–Z</button>
      </div>
      <div class="stats-cards" id="stats-cards-body"></div>`;

  const displayPlayers = applyStatsSortAndFilter(players);
  if (displayPlayers.length === 0) {
    const body = document.getElementById('stats-cards-body');
    const msg = _statsSearchQuery.trim()
      ? `No players matching "${escapeHtml(_statsSearchQuery.trim())}"`
      : 'Everyone is settled up!';
    if (body) body.innerHTML = `<div class="empty-state" style="padding:32px 20px"><p>${msg}</p></div>`;
    return;
  }
  renderStatsCards(displayPlayers);
}

async function loadStats(force = false) {
  const seq = ++_statsLoadSeq;
  const gen = _loadGeneration;
  const loading = document.getElementById('stats-loading');
  const tableWrap = document.getElementById('stats-table-wrap');
  const noStats = document.getElementById('no-stats');

  updateStatsAddPlayerVisibility();
  const hasCache = _knownPlayers.length > 0;
  const cacheFresh = hasCache && (Date.now() - _playersCacheTime < PLAYERS_CACHE_MS);

  if (hasCache && !force) {
    renderStatsUI(_knownPlayers);
    if (cacheFresh) {
      loading.style.display = 'none';
      return;
    }
  } else {
    loading.style.display = '';
    tableWrap.innerHTML = '';
    noStats.style.display = 'none';
  }

  try {
    const data = await api('players', {}, 'GET', { silent: true });
    if (_loadGeneration !== gen || seq !== _statsLoadSeq) return;

    if (data.error) {
      if (!hasCache || force) {
        tableWrap.innerHTML = `<div class="empty-state"><p>${escapeHtml(data.error)}</p></div>`;
        showToast(data.error, 'error');
      }
      return;
    }

    const players = mergePlayerStats(data.players || []);
    _knownPlayers = players;
    _playersCacheTime = Date.now();
    renderStatsUI(players);
  } finally {
    if (seq === _statsLoadSeq) loading.style.display = 'none';
  }
}

function mergePlayerStats(players) {
  const rows = players.map(p => ({ ...p }));
  const merged = [];
  const used = new Set();

  for (let i = 0; i < rows.length; i++) {
    if (used.has(i)) continue;
    const acc = { ...rows[i] };
    used.add(i);
    const nameKey = normalizePlayerKey(acc.name);

    for (let j = i + 1; j < rows.length; j++) {
      if (used.has(j)) continue;
      const other = rows[j];
      const samePerson = (acc.playerId && acc.playerId === other.playerId) ||
        (nameKey && nameKey === normalizePlayerKey(other.name));
      if (!samePerson) continue;
      used.add(j);
      if (other.playerId && !acc.playerId) acc.playerId = other.playerId;
      if (other.playerId && other.name) acc.name = other.name;
      acc.matches += other.matches;
      acc.totalOwed += other.totalOwed;
      acc.totalPaid += other.totalPaid;
      acc.outstanding += other.outstanding;
      acc.claimedTotal = (acc.claimedTotal || 0) + (other.claimedTotal || 0);
    }
    merged.push(acc);
  }
  return merged;
}

function getExpandedPlayerIds() {
  const ids = new Set();
  document.querySelectorAll('.stat-card-expanded[data-player-id]').forEach(card => {
    const id = card.dataset.playerId;
    if (id) ids.add(id);
  });
  return ids;
}

function renderStatsCards(players) {
  const expanded = getExpandedPlayerIds();
  const body = document.getElementById('stats-cards-body');
  if (!body) return;
  body.innerHTML = players.map((p, i) => renderStatCard(p, i)).join('');
  expanded.forEach(pid => {
    const card = document.querySelector(`.stat-card[data-player-id="${CSS.escape(pid)}"]`);
    if (!card) return;
    const historyEl = card.querySelector('.stat-card-history');
    const expandBtn = card.querySelector('.stat-expand-btn');
    if (!historyEl) return;
    card.classList.add('stat-card-expanded');
    if (expandBtn) expandBtn.textContent = '▼';
    historyEl.style.display = '';
    if (_playerHistoryCache[pid]) {
      historyEl.innerHTML = renderPlayerHistory(_playerHistoryCache[pid]);
    }
  });
}

function renderStatCard(p, index = 0) {
  const due = statDue(p);
  const checking = statChecking(p);
  const dueClass = due > 0 ? 'due-positive' : 'due-zero';
  const isAdmin = !!getAdminBypass();
  const adminHtml = isAdmin ? `
        <div class="stat-card-actions">
          <button type="button" class="stat-action-btn" title="Rename or remove player" data-rename-name="${escapeAttr(p.name)}" data-rename-id="${escapeAttr(p.playerId || '')}">✎</button>
          ${due > 0 ? `<button type="button" class="btn-nudge-player" data-stats-nudge="${escapeAttr(p.name)}" data-stats-due="${due}">Remind</button>` : ''}
        </div>` : '';
  const expandable = p.playerId && p.matches > 0;
  const expandBtn = expandable ? `<button type="button" class="stat-expand-btn" data-player-id="${escapeAttr(p.playerId)}" title="Match history">▶</button>` : '';
  return `
    <div class="stat-card${expandable ? ' stat-card-expandable' : ''}" data-player-id="${escapeAttr(p.playerId || '')}" style="animation-delay:${index * 40}ms">
      <div class="stat-card-top">
        <span class="stat-name">${escapeHtml(p.name)}</span>${adminHtml}
        <span class="stat-games">${p.matches} game${p.matches !== 1 ? 's' : ''}</span>
        ${expandBtn}
      </div>
      <div class="stat-card-nums${checking > 0 ? ' has-checking' : ''}">
        <div class="stat-num">
          <span class="stat-num-label">Owed</span>
          <span class="stat-num-val">₹${p.totalOwed}</span>
        </div>
        <div class="stat-num">
          <span class="stat-num-label">Paid</span>
          <span class="stat-num-val paid-val">₹${p.totalPaid}</span>
        </div>${checking > 0 ? `
        <div class="stat-num">
          <span class="stat-num-label">Checking</span>
          <span class="stat-num-val checking-val">₹${checking}</span>
        </div>` : ''}
        <div class="stat-num">
          <span class="stat-num-label">Due</span>
          <span class="stat-num-val ${dueClass}">₹${due}</span>
        </div>
      </div>
      <div class="stat-card-history" style="display:none"></div>
    </div>`;
}

let _statsSortKey = 'matches';
let _statsSortAsc = false;

function sortStats(key) {
  if (_statsSortKey === key) {
    _statsSortAsc = !_statsSortAsc;
  } else {
    _statsSortKey = key;
    _statsSortAsc = key === 'name';
  }
  if (window._statsPlayers) renderStatsUI(window._statsPlayers);
}

// --- Player History Drill-down ---

const _playerHistoryCache = {};
const _historyLoading = new Set();

function invalidatePlayerHistoryCache(playerId) {
  if (playerId) delete _playerHistoryCache[playerId];
  else Object.keys(_playerHistoryCache).forEach(k => delete _playerHistoryCache[k]);
}

async function togglePlayerHistory(playerId, card) {
  if (!playerId || !card) return;
  const historyEl = card.querySelector('.stat-card-history');
  const expandBtn = card.querySelector('.stat-expand-btn');
  if (!historyEl) return;

  const isOpen = historyEl.style.display !== 'none';
  if (isOpen) {
    historyEl.style.display = 'none';
    if (expandBtn) expandBtn.textContent = '▶';
    card.classList.remove('stat-card-expanded');
    return;
  }

  card.classList.add('stat-card-expanded');
  if (expandBtn) expandBtn.textContent = '▼';
  historyEl.style.display = '';

  if (_playerHistoryCache[playerId]) {
    historyEl.innerHTML = renderPlayerHistory(_playerHistoryCache[playerId]);
    return;
  }

  if (_historyLoading.has(playerId)) return;
  _historyLoading.add(playerId);
  historyEl.innerHTML = '<div class="history-loading">Loading match history…</div>';
  const data = await api('playerHistory', { id: playerId }, 'GET', { silent: true });
  _historyLoading.delete(playerId);

  if (data.error) {
    historyEl.innerHTML = `<div class="history-loading">${escapeHtml(data.error)}</div>`;
    return;
  }

  _playerHistoryCache[playerId] = data.history || [];
  historyEl.innerHTML = renderPlayerHistory(data.history || []);
}

function renderPlayerHistory(history) {
  if (!history.length) return '<div class="history-empty">No match history</div>';
  return '<div class="history-list">' + history.map(h => {
    const dateStr = h.date ? formatDate(h.date) : 'Unknown date';
    const st = h.paymentStatus || (h.paid ? 'verified' : 'unpaid');
    const paidClass = st === 'verified' ? 'history-paid' : 'history-unpaid';
    const paidLabel = st === 'verified'
      ? '✓ Confirmed'
      : st === 'claimed'
        ? '⏳ Marked paid'
        : st === 'partial'
          ? `₹${h.due} left`
          : 'Unpaid';
    const canPay = (st === 'unpaid' || st === 'partial') && h.amount > 0 && !getAdminBypass();
    return `<a class="history-row" href="${escapeAttr(buildMatchHash(h.matchId))}">
      <div class="history-row-top">
        <span class="history-date">${escapeHtml(dateStr)}</span>
        <span class="history-payto">Pay to: ${escapeHtml(h.payTo || '—')}</span>
      </div>
      <div class="history-row-bottom">
        <span class="history-amount">₹${h.amount}</span>
        <span class="history-row-end">
          ${h.amount > 0 || st === 'verified' ? `<span class="history-status ${paidClass}">${paidLabel}</span>` : '<span class="history-payto">No amount yet</span>'}
          <span class="history-go">${canPay ? 'Mark paid' : 'Open'} ›</span>
        </span>
      </div>
    </a>`;
  }).join('') + '</div>';
}

// --- Add Player (from Stats page) ---

function toggleAddPlayerForm() {
  const form = document.getElementById('add-player-form');
  const btn = document.getElementById('btn-add-player-toggle');
  if (!form) return;
  const showing = form.style.display !== 'none';
  form.style.display = showing ? 'none' : '';
  btn.textContent = showing ? '+ Add Player' : '− Cancel';
  if (!showing) {
    const input = document.getElementById('add-player-input');
    if (input) { input.value = ''; setTimeout(() => input.focus(), 50); }
  }
}

let _addPlayerPending = false;

async function submitAddPlayer() {
  if (!getAdminBypass()) return showToast('Only organizers can do this — sign in first', 'error');
  if (_addPlayerPending) return;
  const input = document.getElementById('add-player-input');
  const btn = document.getElementById('btn-add-player-submit');
  if (!input || !btn) return;

  const name = input.value.trim();
  if (!name) return showToast('Enter a player name', 'error');

  _addPlayerPending = true;
  setBtnBusy(btn, true, 'Adding…', 'Add');
  setAppBusy(true, 'Adding to roster…');
  try {
    const data = await api('addPlayer', { playerName: name }, 'POST', { silent: true });
    if (data.error) return showToast(data.error, 'error');
    input.value = '';
    haptic(HAPTIC.tick);
    showToast(`${data.playerName || name} added to roster!`);
    invalidatePlayersCache();
    await loadStats(true);
  } finally {
    _addPlayerPending = false;
    setBtnBusy(btn, false, 'Adding…', 'Add');
    setAppBusy(false);
  }
}

// --- Share (WhatsApp-friendly) ---
function getMatchPlayerUrl(matchId) {
  const base = window.location.origin + window.location.pathname;
  return `${base}#/match/${encodeURIComponent(matchId)}`;
}

function buildShareContent(match) {
  const players = match.players || [];
  const hasCost = match.totalCost > 0;
  const dateStr = formatDate(match.date);
  const url = getMatchPlayerUrl(match.matchId);
  const shareTitle = `🏏 Cricket Match — ${dateStr}`;
  let body = '';

  if (hasCost) {
    const isExact = isExactSplit(match);
    if (isExact) {
      body += `💰 Custom split · ₹${match.totalCost} total\n`;
    } else {
      const per = expectedPerPlayer(match) || match.perPlayerCost;
      body += `💰 ₹${per} per player (₹${match.totalCost} total)\n`;
      const adjusted = fixedPlayers(match);
      if (adjusted.length) {
        body += `Different share: ${adjusted.map(p => `${p.name} ₹${getPlayerOwed(match, p)}`).join(', ')}\n`;
      }
    }
    if (match.payTo) {
      body += `📤 Pay to: ${match.payTo}`;
      if (match.payToUPI) body += ` (${match.payToUPI})`;
      body += `\n`;
    }
    body += `\n`;

    const confirmed = players.filter(p => getPlayerPaymentStatus(match, p) === 'verified');
    const claimed = players.filter(p => getPlayerPaymentStatus(match, p) === 'claimed');
    const pending = players.filter(p => {
      const st = getPlayerPaymentStatus(match, p);
      return st === 'unpaid' || st === 'partial';
    });

    if (confirmed.length > 0) {
      body += `✅ Confirmed (${confirmed.length}):\n`;
      confirmed.forEach(p => { body += `  • ${p.name} — ₹${getPlayerOwed(match, p)}\n`; });
      body += `\n`;
    }
    if (claimed.length > 0) {
      body += `🟡 Marked paid / checking (${claimed.length}):\n`;
      claimed.forEach(p => { body += `  • ${p.name} — ₹${p.claimedAmount || getPlayerDue(match, p)}\n`; });
      body += `\n`;
    }
    if (pending.length > 0) {
      body += `⏳ Pending (${pending.length}):\n`;
      pending.forEach(p => {
        const tag = p.rejected ? ' (recheck)' : '';
        body += `  • ${p.name} — ₹${getPlayerDue(match, p)}${tag}\n`;
      });
      body += `\n`;
    }

    body += `Mark paid here:\n${url}`;
  } else {
    body += `👥 ${players.length} player${players.length !== 1 ? 's' : ''} checked in\n`;
    body += `💰 Cost not set yet\n\n`;
    body += `Check in here:\n${url}`;
  }

  return { shareTitle, body, msg: `${shareTitle}\n\n${body}`, url };
}

function buildPendingReminderContent(match) {
  const players = match?.players || [];
  const pending = players.filter(p => {
    const st = getPlayerPaymentStatus(match, p);
    return st === 'unpaid' || st === 'partial';
  });
  const dateStr = formatDate(match.date);
  const url = getMatchPlayerUrl(match.matchId);
  const shareTitle = `🏏 Cricket payment reminder — ${dateStr}`;
  let body = `Quick reminder for ${dateStr} match:\n\n`;
  pending.forEach(p => {
    const due = getPlayerDue(match, p);
    const note = p.rejected ? ' (not received yet — please recheck)' : '';
    body += `• ${p.name} — ₹${due}${note}\n`;
  });
  if (match.payTo) {
    body += `\n📤 Pay to: ${match.payTo}`;
    if (match.payToUPI) body += ` (${match.payToUPI})`;
    body += `\n`;
  }
  body += `\nOnce paid, tap your name here:\n${url}`;
  return { shareTitle, body, msg: `${shareTitle}\n\n${body}`, pendingCount: pending.length };
}

function buildSinglePlayerNudge(match, player) {
  const dateStr = formatDate(match.date);
  const due = getPlayerDue(match, player);
  const url = getMatchPlayerUrl(match.matchId);
  const upi = match.payToUPI ? ` (${match.payToUPI})` : '';
  const payTo = match.payTo ? ` to ${match.payTo}${upi}` : '';
  const prefix = player.rejected
    ? `Hi ${player.name}, couldn't spot your ₹${due} transfer for the ${dateStr} cricket match — could you please recheck?`
    : `Hi ${player.name}, quick reminder for ₹${due} from the ${dateStr} cricket match!`;
  return `${prefix}\nPay${payTo}\nMark paid: ${url}`;
}

function openWhatsAppOrCopy(text, fallbackToast) {
  try { navigator.clipboard?.writeText(text); } catch (e) {}
  if (IS_MOBILE) {
    const waUrl = `https://wa.me/?text=${encodeURIComponent(text)}`;
    window.open(waUrl, '_blank', 'noopener');
    showToast('Opening WhatsApp (also copied)');
    return;
  }
  showToast(fallbackToast || 'Copied! Paste in WhatsApp');
}

function sharePendingReminder() {
  if (!_currentMatch) return;
  const { msg, pendingCount } = buildPendingReminderContent(_currentMatch);
  if (!pendingCount) {
    closeShareMenu();
    return showToast('No pending players to remind!');
  }
  closeShareMenu();
  openWhatsAppOrCopy(msg, `Reminder for ${pendingCount} pending player${pendingCount > 1 ? 's' : ''} copied!`);
}

function nudgeSinglePlayer(playerName) {
  if (!_currentMatch) return;
  const player = _currentMatch.players.find(p => p.name.toLowerCase() === playerName.toLowerCase());
  if (!player) return;
  const msg = buildSinglePlayerNudge(_currentMatch, player);
  openWhatsAppOrCopy(msg, `Reminder for ${player.name} copied!`);
}

function csvCell(value) {
  if (typeof value === 'number') return String(value);
  let text = String(value ?? '');
  // Players can type their own name, so never let Excel run one as a formula
  if (/^[=+\-@\t\r]/.test(text)) text = "'" + text;
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

// One row per player: totals first, then their share in each match, oldest first
function buildStatsCsv(payload) {
  const matches = [...(payload.matches || [])].reverse();
  const byPlayer = new Map((payload.players || []).map(p => [p.id, { name: p.name, entries: new Map() }]));
  (payload.flatPayments || []).forEach(e => byPlayer.get(e.playerId)?.entries.set(e.matchId, e));

  const dateCount = {};
  const headers = matches.map(m => {
    dateCount[m.date] = (dateCount[m.date] || 0) + 1;
    return dateCount[m.date] > 1 ? `${m.date} (${dateCount[m.date]})` : m.date;
  });
  const rows = [['Player', 'Matches', 'Total share', 'Paid', 'Checking', 'Still due', ...headers]];
  byPlayer.forEach(({ name, entries }) => {
    const list = [...entries.values()];
    const sum = key => Math.round(list.reduce((s, e) => s + (Number(e[key]) || 0), 0) * 100) / 100;
    rows.push([name, list.length, sum('amountOwed'), sum('verifiedPaid'), sum('claimedAmount'),
      Math.round((sum('due') - sum('claimedAmount')) * 100) / 100,
      ...matches.map(m => entries.has(m.id) ? Number(entries.get(m.id).amountOwed) || 0 : '')]);
  });
  return rows.map(r => r.map(csvCell).join(',')).join('\r\n');
}

function downloadFile(content, type, filename) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([content], { type }));
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1500);
}

async function downloadStatsCsv() {
  if (!getAdminBypass()) return showToast('Organizer login required', 'error');
  setAppBusy(true, 'Preparing file…');
  try {
    const payload = await api('exportBackup', {}, 'GET', { auth: true, silent: true });
    if (payload.error) return showToast(payload.error, 'error');
    // The leading mark makes Excel read names and symbols correctly
    downloadFile('\ufeff' + buildStatsCsv(payload), 'text/csv;charset=utf-8', `crictracker-stats-${todayISO()}.csv`);
    showToast('Stats downloaded!');
  } finally {
    setAppBusy(false);
  }
}

async function downloadBackupExport() {
  if (!getAdminBypass()) return showToast('Organizer login required', 'error');
  setAppBusy(true, 'Preparing backup…');
  try {
    let payload;
    if (_apiV2) {
      payload = await api('exportBackup', {}, 'GET', { auth: true, silent: true });
    }
    if (!payload || payload.error) {
      const [mRes, pRes] = await Promise.all([
        api('matches', {}, 'GET', { silent: true }),
        api('players', {}, 'GET', { silent: true })
      ]);
      payload = {
        exportedAt: new Date().toISOString(),
        source: 'legacy',
        matches: mRes.matches || [],
        players: pRes.players || []
      };
    }
    downloadFile(JSON.stringify(payload, null, 2), 'application/json', `crictracker-backup-${todayISO()}.json`);
    showToast('Backup downloaded!');
  } catch (e) {
    showToast('Could not download backup', 'error');
  } finally {
    setAppBusy(false);
  }
}

function openInfoModal() {
  const modal = document.getElementById('info-modal');
  const exportBtn = document.getElementById('btn-export-backup');
  if (exportBtn) exportBtn.style.display = getAdminBypass() ? '' : 'none';
  if (modal && !modal.open) modal.showModal();
}

function closeInfoModal() {
  const modal = document.getElementById('info-modal');
  if (modal && modal.open) modal.close();
}

function openShareMenu() {
  if (!_currentMatch) return;
  const remindBtn = document.getElementById('share-btn-remind');
  if (remindBtn) {
    const hasPending = _currentMatch.totalCost > 0 && (_currentMatch.players || []).some(p => {
      const st = getPlayerPaymentStatus(_currentMatch, p);
      return st === 'unpaid' || st === 'partial';
    });
    remindBtn.style.display = hasPending ? '' : 'none';
  }
  const modal = document.getElementById('share-modal');
  if (modal && !modal.open) modal.showModal();
}

function closeShareMenu() {
  const modal = document.getElementById('share-modal');
  if (modal && modal.open) modal.close();
}

async function copyMatchLink() {
  if (!_currentMatch) return;
  const url = getMatchPlayerUrl(_currentMatch.matchId);
  try {
    await navigator.clipboard.writeText(url);
    closeShareMenu();
    showToast('Link copied!');
  } catch (e) {
    showToast('Could not copy link', 'error');
  }
}

async function shareToGroup() {
  if (!_currentMatch) return;
  const { shareTitle, body, msg } = buildShareContent(_currentMatch);

  if (navigator.share) {
    try {
      await navigator.share({ title: shareTitle, text: body });
      closeShareMenu();
      return;
    } catch (e) {
      // User cancelled or share failed, fall through to clipboard
    }
  }

  try {
    await navigator.clipboard.writeText(msg);
    closeShareMenu();
    showToast('Copied to clipboard! Paste in your group');
  } catch (e) {
    showToast('Could not copy to clipboard', 'error');
  }
}

// --- Confetti ---
function fireConfetti() {
  const canvas = document.getElementById('confetti-canvas');
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  canvas.width = window.innerWidth;
  canvas.height = window.innerHeight;

  const colors = ['#34E27A', '#FFB020', '#FF5C5C', '#4DA3FF', '#F5F7FA'];
  const pieces = Array.from({ length: 80 }, () => ({
    x: canvas.width / 2 + (Math.random() - 0.5) * 200,
    y: canvas.height / 2,
    vx: (Math.random() - 0.5) * 16,
    vy: Math.random() * -18 - 4,
    size: Math.random() * 8 + 4,
    color: colors[Math.floor(Math.random() * colors.length)],
    rotation: Math.random() * 360,
    rotSpeed: (Math.random() - 0.5) * 12,
    gravity: 0.4 + Math.random() * 0.2
  }));

  let frame = 0;
  function animate() {
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    let alive = false;
    pieces.forEach(p => {
      p.x += p.vx;
      p.vy += p.gravity;
      p.y += p.vy;
      p.rotation += p.rotSpeed;
      p.vx *= 0.99;
      if (p.y < canvas.height + 50) alive = true;
      ctx.save();
      ctx.translate(p.x, p.y);
      ctx.rotate(p.rotation * Math.PI / 180);
      ctx.fillStyle = p.color;
      ctx.globalAlpha = Math.max(0, 1 - frame / 100);
      ctx.fillRect(-p.size / 2, -p.size / 2, p.size, p.size * 0.6);
      ctx.restore();
    });
    frame++;
    if (alive && frame < 120) requestAnimationFrame(animate);
    else ctx.clearRect(0, 0, canvas.width, canvas.height);
  }
  animate();
}

// --- Utilities ---
function formatDate(dateStr) {
  try {
    const d = new Date(dateStr + 'T12:00:00');
    if (isNaN(d.getTime())) return dateStr || 'Unknown date';
    return d.toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' });
  } catch {
    return dateStr || 'Unknown date';
  }
}

function escapeHtml(str) {
  if (!str) return '';
  const div = document.createElement('div');
  div.textContent = str;
  return div.innerHTML;
}

function escapeAttr(str) {
  if (!str) return '';
  return str
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

// --- Toast ---
let toastTimeout;
function showToast(msg, type = '', durationMs = 2500) {
  let toast = document.querySelector('.toast');
  if (!toast) {
    toast = document.createElement('div');
    toast.className = 'toast';
    document.body.appendChild(toast);
  }

  let icon = '';
  if (type === 'error') icon = '<span class="toast-icon">⚠</span>';
  else if (msg.includes('!')) icon = '<span class="toast-icon">✓</span>';

  toast.innerHTML = icon + escapeHtml(msg);
  toast.className = 'toast' + (type === 'error' ? ' error' : type === 'success' ? ' success' : '');

  clearTimeout(toastTimeout);
  requestAnimationFrame(() => {
    toast.classList.add('show');
    toastTimeout = setTimeout(() => toast.classList.remove('show'), durationMs);
  });
}

function showPaidUndoToast(playerName, el) {
  let toast = document.querySelector('.toast');
  if (!toast) {
    toast = document.createElement('div');
    toast.className = 'toast';
    document.body.appendChild(toast);
  }

  toast.className = 'toast toast-with-action';
  toast.innerHTML =
    '<span class="toast-icon">✓</span>' +
    '<span class="toast-msg">Marked paid</span>' +
    '<button type="button" class="toast-action">Undo</button>';

  const undoBtn = toast.querySelector('.toast-action');
  if (undoBtn) {
    undoBtn.onclick = e => {
      e.stopPropagation();
      clearTimeout(toastTimeout);
      toast.classList.remove('show');
      const row = el?.closest?.('.player-item') || document.querySelector(
        `.player-item[data-player-name="${CSS.escape(playerName)}"]`
      );
      if (row) togglePaid(row, playerName, false);
    };
  }

  clearTimeout(toastTimeout);
  requestAnimationFrame(() => {
    toast.classList.add('show');
    toastTimeout = setTimeout(() => toast.classList.remove('show'), PAID_UNDO_TOAST_MS);
  });
}
