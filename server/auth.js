'use strict';

/* Username + password accounts with signed cookie sessions.
 *
 * Users live in a small JSON file (DATA_DIR/users.json) inside the container's
 * data volume; passwords are hashed with scrypt from node:crypto, so no extra
 * dependency is needed. Sessions are stateless: the cookie carries the username
 * and an expiry, signed with an HMAC keyed by SESSION_SECRET.
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
const USERS_FILE = path.join(DATA_DIR, 'users.json');
const SESSION_COOKIE = 'wp_session';
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const USERNAME_RE = /^[a-zA-Z0-9_.-]{3,24}$/;

// The platform delivers SESSION_SECRET through /run/base44/app.env. Without it
// the app still boots, but sessions are dropped on restart.
const SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');
if (!process.env.SESSION_SECRET) {
  console.warn('SESSION_SECRET is not set; sessions will not survive a restart.');
}

let users = loadUsers();

function loadUsers() {
  try {
    return new Map(Object.entries(JSON.parse(fs.readFileSync(USERS_FILE, 'utf8'))));
  } catch {
    return new Map();
  }
}

function persist() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = `${USERS_FILE}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(Object.fromEntries(users), null, 2));
  fs.renameSync(tmp, USERS_FILE);
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return `scrypt$${salt}$${hash}`;
}

function checkPassword(password, stored) {
  const [scheme, salt, hash] = String(stored || '').split('$');
  if (scheme !== 'scrypt' || !salt || !hash) return false;
  const candidate = crypto.scryptSync(password, salt, 64);
  const expected = Buffer.from(hash, 'hex');
  return candidate.length === expected.length && crypto.timingSafeEqual(candidate, expected);
}

function createUser(username, password) {
  const name = String(username || '').trim();
  if (!USERNAME_RE.test(name)) {
    return { error: 'Username must be 3-24 characters: letters, numbers, dot, dash or underscore.' };
  }
  if (typeof password !== 'string' || password.length < 8) {
    return { error: 'Password must be at least 8 characters.' };
  }
  const key = name.toLowerCase();
  if (users.has(key)) return { error: 'That username is already taken.' };
  const user = { name, password: hashPassword(password), createdAt: new Date().toISOString() };
  users.set(key, user);
  persist();
  return { user };
}

function authenticate(username, password) {
  const key = String(username || '').trim().toLowerCase();
  const user = users.get(key);
  if (!user || typeof password !== 'string' || !checkPassword(password, user.password)) {
    return { error: 'Wrong username or password.' };
  }
  return { user };
}

function sign(payload) {
  return crypto.createHmac('sha256', SECRET).update(payload).digest('base64url');
}

function createSession(username) {
  const payload = Buffer.from(
    JSON.stringify({ u: username, exp: Date.now() + SESSION_TTL_MS })
  ).toString('base64url');
  return `${payload}.${sign(payload)}`;
}

function readSession(token) {
  if (!token || !token.includes('.')) return null;
  const [payload, mac] = token.split('.');
  const expected = sign(payload);
  const given = Buffer.from(mac || '');
  const wanted = Buffer.from(expected);
  if (given.length !== wanted.length || !crypto.timingSafeEqual(given, wanted)) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString());
    if (!data.exp || data.exp < Date.now()) return null;
    const user = users.get(String(data.u || '').toLowerCase());
    return user ? user.name : null;
  } catch {
    return null;
  }
}

function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const index = part.indexOf('=');
    if (index < 0) continue;
    out[part.slice(0, index).trim()] = decodeURIComponent(part.slice(index + 1).trim());
  }
  return out;
}

function sessionFromRequest(req) {
  return readSession(parseCookies(req.headers.cookie)[SESSION_COOKIE]);
}

function setSessionCookie(res, username) {
  res.cookie(SESSION_COOKIE, createSession(username), {
    httpOnly: true,
    sameSite: 'lax',
    path: '/',
    maxAge: SESSION_TTL_MS,
  });
}

function clearSessionCookie(res) {
  res.clearCookie(SESSION_COOKIE, { httpOnly: true, sameSite: 'lax', path: '/' });
}

function requireApiSession(req, res, next) {
  const username = sessionFromRequest(req);
  if (!username) return res.status(401).json({ error: 'Not signed in.' });
  req.username = username;
  next();
}

function requirePageSession(req, res, next) {
  const username = sessionFromRequest(req);
  if (!username) return res.redirect('/login.html');
  req.username = username;
  next();
}

function registerAuthRoutes(app) {
  app.post('/api/auth/signup', (req, res) => {
    const { username, password } = req.body || {};
    const result = createUser(username, password);
    if (result.error) return res.status(400).json({ error: result.error });
    setSessionCookie(res, result.user.name);
    res.status(201).json({ username: result.user.name });
  });

  app.post('/api/auth/login', (req, res) => {
    const { username, password } = req.body || {};
    const result = authenticate(username, password);
    if (result.error) return res.status(401).json({ error: result.error });
    setSessionCookie(res, result.user.name);
    res.json({ username: result.user.name });
  });

  app.post('/api/auth/logout', (req, res) => {
    clearSessionCookie(res);
    res.json({ ok: true });
  });

  app.get('/api/auth/me', (req, res) => {
    const username = sessionFromRequest(req);
    if (!username) return res.status(401).json({ error: 'Not signed in.' });
    res.json({ username });
  });
}

module.exports = {
  registerAuthRoutes,
  requireApiSession,
  requirePageSession,
  sessionFromRequest,
};
