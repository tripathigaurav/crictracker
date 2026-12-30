// ============================================================
// CricTracker v2 — Stateless HMAC Auth & Token Verification
// Works identically in Cloudflare Workers and Node.js 20+.
// ============================================================

const SESSION_TTL_MS = 180 * 24 * 60 * 60 * 1000; // 180 days (organizers stay signed in on phone)
const encoder = new TextEncoder();

function base64UrlEncode(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function base64UrlDecode(str) {
  const padded = str.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((str.length + 3) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function timingSafeEqualStr(a, b) {
  const sa = String(a || '');
  const sb = String(b || '');
  if (sa.length !== sb.length) return false;
  let diff = 0;
  for (let i = 0; i < sa.length; i++) diff |= sa.charCodeAt(i) ^ sb.charCodeAt(i);
  return diff === 0;
}

function getSigningSecret(env) {
  const s = (env.SESSION_SECRET || env.ADMIN_BYPASS || env.ADMIN_PASSWORD || '').trim();
  if (!s) throw new Error('Server auth secret not configured');
  return s;
}

async function hmacSign(message, secret) {
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, encoder.encode(message));
  return base64UrlEncode(new Uint8Array(sig));
}

export async function issueOrganizerToken(username, env) {
  const payload = {
    role: 'organizer',
    sub: String(username || 'organizer'),
    iat: Date.now(),
    exp: Date.now() + SESSION_TTL_MS
  };
  const payloadB64 = base64UrlEncode(encoder.encode(JSON.stringify(payload)));
  const sig = await hmacSign(payloadB64, getSigningSecret(env));
  return `ct1.${payloadB64}.${sig}`;
}

export async function verifyOrganizerToken(token, env) {
  const raw = String(token || '').trim();
  if (!raw) return { valid: false };

  // Legacy ADMIN_BYPASS support (smooth transition + old bookmark links)
  const bypass = String(env.ADMIN_BYPASS || '').trim();
  if (bypass && timingSafeEqualStr(raw, bypass)) {
    return { valid: true, sub: 'organizer', legacy: true };
  }

  // Signed ct1.<payload>.<sig> token
  if (!raw.startsWith('ct1.')) return { valid: false };
  const parts = raw.split('.');
  if (parts.length !== 3) return { valid: false };

  try {
    const [, payloadB64, sig] = parts;
    const expected = await hmacSign(payloadB64, getSigningSecret(env));
    if (!timingSafeEqualStr(sig, expected)) return { valid: false };
    const payloadJson = new TextDecoder().decode(base64UrlDecode(payloadB64));
    const payload = JSON.parse(payloadJson);
    if (payload.role !== 'organizer') return { valid: false };
    if (typeof payload.exp !== 'number' || Date.now() > payload.exp) return { valid: false };
    return { valid: true, sub: payload.sub || 'organizer', legacy: false };
  } catch {
    return { valid: false };
  }
}

export function verifyCredentials(username, password, env) {
  const expectedUser = String(env.ADMIN_USER || '').trim();
  const expectedPass = String(env.ADMIN_PASSWORD || '').trim();
  if (!expectedUser || !expectedPass) {
    return { ok: false, error: 'Organizer login not configured on server' };
  }
  const u = String(username || '').trim();
  const p = String(password || '');
  if (!u || !p) return { ok: false, error: 'Username and password are required' };
  if (!timingSafeEqualStr(u.toLowerCase(), expectedUser.toLowerCase()) ||
      !timingSafeEqualStr(p.toLowerCase(), expectedPass.toLowerCase())) {
    return { ok: false, error: 'Invalid username or password' };
  }
  return { ok: true, username: expectedUser };
}

export function extractRequestToken(body, request) {
  if (request) {
    const authHeader = request.headers.get('Authorization') || '';
    if (authHeader.toLowerCase().startsWith('bearer ')) {
      const t = authHeader.slice(7).trim();
      if (t) return t;
    }
  }
  return String(body?.writeToken || body?.token || '').trim();
}

export async function isOrganizerAuthorized(token, env) {
  const res = await verifyOrganizerToken(token, env);
  return res.valid;
}

export async function isMatchWriteAuthorized(token, matchRow, env) {
  if (!token) return false;
  if (await isOrganizerAuthorized(token, env)) return true;
  if (matchRow?.write_token && timingSafeEqualStr(token, String(matchRow.write_token).trim())) {
    return true;
  }
  return false;
}

export function isBackupAuthorized(key, env) {
  const expected = String(env.BACKUP_KEY || '').trim();
  const provided = String(key || '').trim();
  if (!expected || !provided) return false;
  return timingSafeEqualStr(provided, expected);
}
