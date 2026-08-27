// ============================================================================
// Time Detectives — API backend (Cloudflare Pages Function + Workers KV)
// ============================================================================
// This file is auto-deployed by Cloudflare Pages as a Function bound to
// every request under /api/*. It replaces the old "everything lives in
// localStorage" scheme with a real server-side backend so that:
//
//   - A pupil's progress is stored in KV under their account (email), and
//     following the SAME sign-in from ANY device/browser pulls it back.
//   - Teacher/admin sign-in ("Palpatine" / the admin password) is verified
//     on the server. The password is NEVER sent to or stored in the client
//     HTML — it lives only as a Cloudflare secret (see README).
//   - The teacher dashboard reads every pupil's record straight from KV, so
//     a teacher signing in from their own laptop sees the whole class, not
//     just whoever played on that specific machine.
//
// Required bindings/vars (see README "Backend setup" section):
//   KV namespace binding:  TD_KV
//   Secret:                SESSION_SECRET        (long random string)
//   Secret (optional):     TEACHER_ADMIN_USER     (defaults to "Palpatine")
//   Secret (optional):     TEACHER_ADMIN_PASS     (defaults to "Order-66")
// ============================================================================

const DEFAULT_ADMIN_USER = 'Palpatine';
const DEFAULT_ADMIN_PASS = 'Order-66';
const DEV_FALLBACK_SECRET = 'CHANGE_ME_TIME_DETECTIVES_DEV_SECRET_DO_NOT_USE_IN_PRODUCTION';

const PLAYER_TOKEN_TTL = 60 * 60 * 24 * 30; // 30 days — pupils shouldn't have to "log back in" mid-term
const TEACHER_TOKEN_TTL = 60 * 60 * 10;     // 10 hours — a school day, then re-auth

const DEFAULT_SETTINGS = { allowRetry: true, showHints: true, timeLimitMinutes: null, assignedCaseIds: [] };

// ---------------------------------------------------------------- utilities

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json;charset=UTF-8', 'cache-control': 'no-store' }
  });
}
function err(message, status = 400) { return json({ error: message }, status); }

function normEmail(s) { return String(s || '').trim().toLowerCase(); }
function normName(s) { return String(s || '').trim(); }
function normNameKey(s) { return normName(s).toLowerCase(); }

function bufToB64url(buf) {
  let bin = '';
  const bytes = new Uint8Array(buf);
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function b64urlToBuf(str) {
  str = str.replace(/-/g, '+').replace(/_/g, '/');
  while (str.length % 4) str += '=';
  const bin = atob(str);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes.buffer;
}
function textToBuf(str) { return new TextEncoder().encode(str); }
function bufToText(buf) { return new TextDecoder().decode(buf); }

async function hmacKey(secret) {
  return crypto.subtle.importKey('raw', textToBuf(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
}

// ---- Password hashing (PBKDF2-SHA256, per-user random salt) ----
async function hashPassword(password) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const keyMaterial = await crypto.subtle.importKey('raw', textToBuf(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt, iterations: 100000, hash: 'SHA-256' }, keyMaterial, 256
  );
  return { salt: bufToB64url(salt), hash: bufToB64url(bits) };
}
async function verifyPassword(password, saltB64url, hashB64url) {
  const salt = new Uint8Array(b64urlToBuf(saltB64url));
  const keyMaterial = await crypto.subtle.importKey('raw', textToBuf(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt, iterations: 100000, hash: 'SHA-256' }, keyMaterial, 256
  );
  return bufToB64url(bits) === hashB64url;
}

// ---- Signed session tokens (HMAC, not encrypted — payload is non-secret) ----
async function signToken(payload, secret) {
  const body = bufToB64url(textToBuf(JSON.stringify(payload)));
  const key = await hmacKey(secret);
  const sig = await crypto.subtle.sign('HMAC', key, textToBuf(body));
  return body + '.' + bufToB64url(sig);
}
async function verifyToken(token, secret) {
  if (!token || token.indexOf('.') === -1) return null;
  const [body, sig] = token.split('.');
  try {
    const key = await hmacKey(secret);
    const valid = await crypto.subtle.verify('HMAC', key, b64urlToBuf(sig), textToBuf(body));
    if (!valid) return null;
    const payload = JSON.parse(bufToText(b64urlToBuf(body)));
    if (payload.exp && Date.now() / 1000 > payload.exp) return null;
    return payload;
  } catch (e) { return null; }
}
function bearerToken(request) {
  const h = request.headers.get('authorization') || '';
  const m = h.match(/^Bearer (.+)$/i);
  return m ? m[1] : null;
}

function getSecret(env) {
  return env.SESSION_SECRET || DEV_FALLBACK_SECRET;
}
function adminUser(env) { return env.TEACHER_ADMIN_USER || DEFAULT_ADMIN_USER; }
function adminPass(env) { return env.TEACHER_ADMIN_PASS || DEFAULT_ADMIN_PASS; }

// ---------------------------------------------------------------- KV helpers

const AVATAR_OPTIONS = ['🕵️', '🔍', '🦉', '🐦‍⬛', '🎩', '🧭', '🗝️', '📜', '🏺', '🦊', '🐺', '🐉'];
const COLOR_OPTIONS = ['#a5751f', '#2e5f5b', '#9b3b3b', '#4a5a8a', '#6b4a8a', '#3b7a4f', '#8a5a2e', '#5a5a5a'];

function blankProgressFields() {
  return {
    points: 0,
    progress: {},
    trophies: [],
    outcomesSeen: {},
    completionistBadges: [],
    contentMastery: {},
    atlasUnlocked: [],
    checkpointsCompleted: {},
    cosmetics: {
      avatar: AVATAR_OPTIONS[Math.floor(Math.random() * AVATAR_OPTIONS.length)],
      color: COLOR_OPTIONS[Math.floor(Math.random() * COLOR_OPTIONS.length)]
    }
  };
}

// Fields a client is allowed to overwrite via /api/player/save. Identity and
// auth fields are never touched by this path.
const SAVEABLE_FIELDS = [
  'points', 'progress', 'trophies', 'outcomesSeen', 'completionistBadges',
  'contentMastery', 'atlasUnlocked', 'checkpointsCompleted', 'cosmetics'
];

function sanitizePlayer(rec) {
  if (!rec) return rec;
  const { salt, hash, ...rest } = rec;
  return rest;
}

async function getPlayerByEmail(env, email) {
  const raw = await env.TD_KV.get('player:' + normEmail(email));
  return raw ? JSON.parse(raw) : null;
}
async function putPlayer(env, rec) {
  rec.updatedAt = Date.now();
  await env.TD_KV.put('player:' + normEmail(rec.email), JSON.stringify(rec));
}
async function getEmailForName(env, name) {
  return env.TD_KV.get('playername:' + normNameKey(name));
}

// ---------------------------------------------------------------- routes

async function routePlayerSignup(request, env) {
  const body = await request.json().catch(() => ({}));
  const detectiveName = normName(body.detectiveName);
  const email = normEmail(body.email);
  const password = String(body.password || '');

  if (!detectiveName || !email || !password) return err('Please fill in a detective name, email, and password.');
  if (password.length < 6) return err('Password should be at least 6 characters.');
  if (normNameKey(detectiveName) === normNameKey(adminUser(env))) return err('That detective name is reserved. Please choose another.');
  if (await getPlayerByEmail(env, email)) return err('An account with that email already exists — try signing in instead.');
  if (await getEmailForName(env, detectiveName)) return err('That detective name is already in use. Try another.');

  const { salt, hash } = await hashPassword(password);
  const rec = {
    detectiveName, email, salt, hash, isGuest: false,
    ...blankProgressFields(),
    // Allow seeding from local guest progress when converting a guest account.
    ...(body.seed && typeof body.seed === 'object' ? sanitizeSeed(body.seed) : {})
  };
  await putPlayer(env, rec);
  await env.TD_KV.put('playername:' + normNameKey(detectiveName), email);

  const token = await signToken({ sub: email, exp: Math.floor(Date.now() / 1000) + PLAYER_TOKEN_TTL }, getSecret(env));
  return json({ account: sanitizePlayer(rec), token });
}

function sanitizeSeed(seed) {
  const out = {};
  for (const f of SAVEABLE_FIELDS) if (seed[f] !== undefined) out[f] = seed[f];
  return out;
}

async function routePlayerLogin(request, env) {
  const body = await request.json().catch(() => ({}));
  const idVal = normName(body.idValue);
  const password = String(body.password || '');
  if (!idVal || !password) return err('Enter your detective name or email, and your password.');

  let email = idVal.includes('@') ? normEmail(idVal) : await getEmailForName(env, idVal);
  if (!email) return err('We could not find a matching account, or the password is incorrect.', 401);

  const rec = await getPlayerByEmail(env, email);
  if (!rec || !(await verifyPassword(password, rec.salt, rec.hash))) {
    return err('We could not find a matching account, or the password is incorrect.', 401);
  }
  const token = await signToken({ sub: rec.email, exp: Math.floor(Date.now() / 1000) + PLAYER_TOKEN_TTL }, getSecret(env));
  return json({ account: sanitizePlayer(rec), token });
}

async function requirePlayer(request, env) {
  const token = bearerToken(request);
  const payload = token && await verifyToken(token, getSecret(env));
  if (!payload || !payload.sub) return null;
  const rec = await getPlayerByEmail(env, payload.sub);
  return rec || null;
}

async function routePlayerMe(request, env) {
  const rec = await requirePlayer(request, env);
  if (!rec) return err('Session expired. Please sign in again.', 401);
  return json({ account: sanitizePlayer(rec) });
}

async function routePlayerSave(request, env) {
  const rec = await requirePlayer(request, env);
  if (!rec) return err('Session expired. Please sign in again.', 401);
  const body = await request.json().catch(() => ({}));
  const incoming = body.account && typeof body.account === 'object' ? body.account : {};
  for (const f of SAVEABLE_FIELDS) if (incoming[f] !== undefined) rec[f] = incoming[f];
  await putPlayer(env, rec);
  return json({ ok: true, updatedAt: rec.updatedAt });
}

async function routeLeaderboard(request, env) {
  const list = await env.TD_KV.list({ prefix: 'player:' });
  const out = [];
  for (const k of list.keys) {
    const raw = await env.TD_KV.get(k.name);
    if (!raw) continue;
    const rec = JSON.parse(raw);
    if (rec.isGuest) continue;
    out.push({ detectiveName: rec.detectiveName, cosmetics: rec.cosmetics, progress: rec.progress || {} });
  }
  return json({ players: out });
}

async function routeSettingsGet(env) {
  const raw = await env.TD_KV.get('settings:global');
  return json({ settings: raw ? JSON.parse(raw) : DEFAULT_SETTINGS });
}

async function requireTeacher(request, env, needAdmin) {
  const token = bearerToken(request);
  const payload = token && await verifyToken(token, getSecret(env));
  if (!payload || !payload.role) return null;
  if (needAdmin && payload.role !== 'admin') return null;
  return payload;
}

async function routeTeacherLogin(request, env) {
  const body = await request.json().catch(() => ({}));
  const username = normName(body.username);
  const password = String(body.password || '');
  if (!username || !password) return err('Enter a username and password.');

  if (username === adminUser(env) && password === adminPass(env)) {
    const token = await signToken({ sub: username, role: 'admin', exp: Math.floor(Date.now() / 1000) + TEACHER_TOKEN_TTL }, getSecret(env));
    return json({ token, username, role: 'admin' });
  }

  const raw = await env.TD_KV.get('teacher:' + normNameKey(username));
  if (raw) {
    const t = JSON.parse(raw);
    if (await verifyPassword(password, t.salt, t.hash)) {
      const token = await signToken({ sub: t.username, role: 'teacher', exp: Math.floor(Date.now() / 1000) + TEACHER_TOKEN_TTL }, getSecret(env));
      return json({ token, username: t.username, role: 'teacher' });
    }
  }
  return err('We could not find a matching teacher account, or the password is incorrect.', 401);
}

async function routeTeacherRoster(request, env) {
  const payload = await requireTeacher(request, env, false);
  if (!payload) return err('Please sign in as a teacher.', 401);
  const list = await env.TD_KV.list({ prefix: 'player:' });
  const out = [];
  for (const k of list.keys) {
    const raw = await env.TD_KV.get(k.name);
    if (!raw) continue;
    const rec = JSON.parse(raw);
    if (rec.isGuest) continue;
    out.push(sanitizePlayer(rec));
  }
  return json({ players: out });
}

async function routeTeacherSettingsSave(request, env) {
  const payload = await requireTeacher(request, env, false);
  if (!payload) return err('Please sign in as a teacher.', 401);
  const body = await request.json().catch(() => ({}));
  const settings = {
    allowRetry: !!body.allowRetry,
    showHints: !!body.showHints,
    timeLimitMinutes: body.timeLimitMinutes ? Math.max(1, parseInt(body.timeLimitMinutes, 10)) : null,
    assignedCaseIds: Array.isArray(body.assignedCaseIds) ? body.assignedCaseIds : []
  };
  await env.TD_KV.put('settings:global', JSON.stringify(settings));
  return json({ ok: true, settings });
}

async function routeTeachersList(request, env) {
  const payload = await requireTeacher(request, env, true);
  if (!payload) return err('Admin sign-in required.', 401);
  const list = await env.TD_KV.list({ prefix: 'teacher:' });
  const names = [];
  for (const k of list.keys) {
    const raw = await env.TD_KV.get(k.name);
    if (raw) names.push(JSON.parse(raw).username);
  }
  return json({ teachers: names });
}

async function routeTeachersAdd(request, env) {
  const payload = await requireTeacher(request, env, true);
  if (!payload) return err('Admin sign-in required.', 401);
  const body = await request.json().catch(() => ({}));
  const username = normName(body.username);
  const password = String(body.password || '');
  if (!username || !password) return err('Enter a username and password.');
  if (password.length < 6) return err('Password should be at least 6 characters.');
  if (normNameKey(username) === normNameKey(adminUser(env))) return err('That username is reserved for the admin account.');
  if (await env.TD_KV.get('teacher:' + normNameKey(username))) return err('A teacher account with that username already exists.');

  const { salt, hash } = await hashPassword(password);
  await env.TD_KV.put('teacher:' + normNameKey(username), JSON.stringify({ username, salt, hash }));
  return json({ ok: true });
}

// ---------------------------------------------------------------- entry point

export async function onRequest(context) {
  const { request, env } = context;
  if (!env.TD_KV) return err('Backend not configured: the TD_KV KV namespace is not bound. See README.', 500);

  const url = new URL(request.url);
  const path = url.pathname.replace(/^\/api\/?/, '');
  const method = request.method.toUpperCase();

  try {
    if (method === 'OPTIONS') return new Response(null, { status: 204 });

    if (path === 'player/signup' && method === 'POST') return await routePlayerSignup(request, env);
    if (path === 'player/login' && method === 'POST') return await routePlayerLogin(request, env);
    if (path === 'player/me' && method === 'GET') return await routePlayerMe(request, env);
    if (path === 'player/save' && method === 'POST') return await routePlayerSave(request, env);

    if (path === 'leaderboard' && method === 'GET') return await routeLeaderboard(request, env);
    if (path === 'settings' && method === 'GET') return await routeSettingsGet(env);

    if (path === 'teacher/login' && method === 'POST') return await routeTeacherLogin(request, env);
    if (path === 'teacher/roster' && method === 'GET') return await routeTeacherRoster(request, env);
    if (path === 'teacher/settings' && method === 'POST') return await routeTeacherSettingsSave(request, env);
    if (path === 'teacher/teachers' && method === 'GET') return await routeTeachersList(request, env);
    if (path === 'teacher/teachers' && method === 'POST') return await routeTeachersAdd(request, env);

    return err('Not found', 404);
  } catch (e) {
    return err('Server error: ' + (e && e.message ? e.message : String(e)), 500);
  }
}
