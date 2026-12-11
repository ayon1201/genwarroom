'use strict';
/*
 * GenSec war room: a small Express server with username/password logins
 * and a shared document store that the dashboard reads and writes live.
 *
 *   npm install
 *   npm start                     -> http://localhost:3000
 *   node server.js --create-admin <username> <password> "<Full name>"
 *
 * Settings (environment variables, see .env.example):
 *   PORT            port to listen on (default 3000)
 *   DATA_DIR        folder for the database file. Must be on a persistent disk. Defaults to the
 *                   Railway volume's mount path when a volume is attached, otherwise ./data.
 *   ADMIN_USERNAME  first admin's username, used only when there are no users yet
 *   ADMIN_PASSWORD  first admin's password, used only when there are no users yet
 *   COOKIE_SECURE   "true" to force secure cookies, "false" to turn them off (default: on when the request is HTTPS)
 */
const express = require('express');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const Database = require('better-sqlite3');

// Load a .env file if present (no extra dependency needed).
try {
  for (const line of fs.readFileSync(path.join(__dirname, '.env'), 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
} catch (e) { /* no .env file */ }

const PORT = Number(process.env.PORT) || 3000;
const DATA_DIR = process.env.DATA_DIR || process.env.RAILWAY_VOLUME_MOUNT_PATH || path.join(__dirname, 'data');
const SESSION_DAYS = 30;
const MAX_DOC_BYTES = 256 * 1024;
fs.mkdirSync(DATA_DIR, { recursive: true });

/* On Railway, anything outside an attached volume is wiped on every redeploy. */
function storageStatus() {
  const onRailway = !!(process.env.RAILWAY_ENVIRONMENT || process.env.RAILWAY_PROJECT_ID || process.env.RAILWAY_SERVICE_ID);
  const vol = process.env.RAILWAY_VOLUME_MOUNT_PATH ? path.resolve(process.env.RAILWAY_VOLUME_MOUNT_PATH) : null;
  const dir = path.resolve(DATA_DIR);
  const onVolume = !!vol && (dir === vol || dir.startsWith(vol + path.sep));
  return { dataDir: dir, onRailway, volume: vol, persistent: !onRailway || onVolume };
}
{
  const st = storageStatus();
  if (!st.persistent) {
    console.warn('\n!!! WARNING: the database is at ' + st.dataDir + ', which is NOT on a Railway volume.');
    console.warn('!!! Every redeploy will wipe all data and logins. Attach a volume (mount path /data) and set DATA_DIR=/data.\n');
  } else console.log('Database folder: ' + st.dataDir + (st.volume ? ' (Railway volume)' : ''));
}

/* ---------- database ---------- */
const db = new Database(path.join(DATA_DIR, 'gensec.db'));
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');
db.exec(`
CREATE TABLE IF NOT EXISTS users(
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL UNIQUE COLLATE NOCASE,
  name TEXT NOT NULL,
  role TEXT NOT NULL CHECK(role IN ('admin','editor','viewer')),
  pass TEXT NOT NULL,
  disabled INTEGER NOT NULL DEFAULT 0,
  created TEXT NOT NULL,
  last_login TEXT
);
CREATE TABLE IF NOT EXISTS sessions(
  token TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS docs(
  path TEXT PRIMARY KEY,
  col TEXT NOT NULL,
  id TEXT NOT NULL,
  data TEXT NOT NULL,
  version INTEGER NOT NULL,
  updated TEXT NOT NULL,
  by TEXT
);
CREATE INDEX IF NOT EXISTS docs_col ON docs(col);
`);

const now = () => new Date().toISOString();
const newId = (p = '') => p + crypto.randomBytes(9).toString('base64url');

/* ---------- passwords ---------- */
function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(pw, salt, 64, { N: 16384, r: 8, p: 1 });
  return `scrypt$${salt.toString('base64')}$${hash.toString('base64')}`;
}
function checkPassword(pw, stored) {
  const [kind, salt, hash] = String(stored).split('$');
  if (kind !== 'scrypt' || !salt || !hash) return false;
  const want = Buffer.from(hash, 'base64');
  const got = crypto.scryptSync(String(pw), Buffer.from(salt, 'base64'), want.length, { N: 16384, r: 8, p: 1 });
  return crypto.timingSafeEqual(want, got);
}
const passwordProblem = pw => (typeof pw !== 'string' || pw.length < 8) ? 'Passwords need at least 8 characters.' : pw.length > 200 ? 'That password is too long.' : null;
const usernameProblem = u => /^[a-zA-Z0-9._-]{3,40}$/.test(String(u || '')) ? null : 'Usernames need 3 to 40 letters, digits, dots, dashes or underscores.';

/* ---------- users ---------- */
const q = {
  userById: db.prepare('SELECT * FROM users WHERE id=?'),
  userByName: db.prepare('SELECT * FROM users WHERE username=?'),
  users: db.prepare('SELECT id,username,name,role,disabled,created,last_login FROM users ORDER BY created'),
  countUsers: db.prepare('SELECT COUNT(*) n FROM users'),
  countAdmins: db.prepare("SELECT COUNT(*) n FROM users WHERE role='admin' AND disabled=0"),
  insertUser: db.prepare('INSERT INTO users(id,username,name,role,pass,created) VALUES(?,?,?,?,?,?)'),
  session: db.prepare('SELECT u.* FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token=? AND s.expires>? AND u.disabled=0'),
  insertSession: db.prepare('INSERT INTO sessions(token,user_id,expires) VALUES(?,?,?)'),
  deleteSession: db.prepare('DELETE FROM sessions WHERE token=?'),
  deleteUserSessions: db.prepare('DELETE FROM sessions WHERE user_id=?'),
  cleanSessions: db.prepare('DELETE FROM sessions WHERE expires<?'),
  getDoc: db.prepare('SELECT * FROM docs WHERE path=?'),
  colDocs: db.prepare('SELECT id,data,version,updated FROM docs WHERE col=? ORDER BY id'),
  allDocs: db.prepare('SELECT path,data FROM docs ORDER BY path'),
  putDoc: db.prepare(`INSERT INTO docs(path,col,id,data,version,updated,by) VALUES(@path,@col,@id,@data,@version,@updated,@by)
    ON CONFLICT(path) DO UPDATE SET data=excluded.data,version=excluded.version,updated=excluded.updated,by=excluded.by`),
  delDoc: db.prepare('DELETE FROM docs WHERE path=?'),
  countDocs: db.prepare('SELECT COUNT(*) n FROM docs'),
};
const publicUser = u => u && ({ id: u.id, username: u.username, name: u.name, role: u.role });

function createUser({ username, name, role, password }) {
  const id = newId('u_');
  q.insertUser.run(id, String(username).trim(), String(name || username).trim().slice(0, 80), role, hashPassword(password), now());
  // Every account shows up in the dashboard's team list straight away.
  writeDoc('team/' + id, 'set', { seen: '' }, id);
  return id;
}

/* ---------- document store ---------- */
const SEG = /^[A-Za-z0-9_\-.~:@+]{1,200}$/;
function splitPath(p, wantDoc) {
  if (typeof p !== 'string' || p.length > 1000) return null;
  const parts = p.split('/');
  if (parts.length > 16 || parts.some(s => !SEG.test(s) || s === '.' || s === '..')) return null;
  if (wantDoc ? parts.length % 2 !== 0 : parts.length % 2 !== 1) return null;
  return wantDoc ? { col: parts.slice(0, -1).join('/'), id: parts[parts.length - 1] } : { col: p };
}
const isObj = v => v && typeof v === 'object' && !Array.isArray(v);
function merge(a, b) { const out = { ...a }; for (const k of Object.keys(b)) out[k] = isObj(b[k]) && isObj(a[k]) ? merge(a[k], b[k]) : b[k]; return out; }

const listeners = new Set();
function broadcast(msg) { const line = `event: change\ndata: ${JSON.stringify(msg)}\n\n`; for (const res of listeners) { try { res.write(line); } catch (e) { /* closed */ } } }

class StoreError extends Error { constructor(status, msg) { super(msg); this.status = status; } }
function writeDoc(p, op, data, by) {
  const loc = splitPath(p, true);
  if (!loc) throw new StoreError(400, 'Bad document path.');
  const cur = q.getDoc.get(p);
  if (op === 'delete') { q.delDoc.run(p); broadcast({ col: loc.col, path: p }); return { version: null }; }
  if (!isObj(data)) throw new StoreError(400, 'Document data must be an object.');
  let next;
  if (op === 'set') next = data;
  else if (op === 'update') { if (!cur) throw new StoreError(404, 'Document does not exist.'); next = merge(JSON.parse(cur.data), data); }
  else throw new StoreError(400, 'Unknown operation.');
  const json = JSON.stringify(next);
  if (Buffer.byteLength(json) > MAX_DOC_BYTES) throw new StoreError(413, 'Document is too large.');
  const version = (cur ? cur.version : 0) + 1;
  q.putDoc.run({ path: p, col: loc.col, id: loc.id, data: json, version, updated: now(), by: by || null });
  broadcast({ col: loc.col, path: p });
  return { version };
}

/* ---------- first run: seed data and first admin ---------- */
function seedIfEmpty() {
  if (q.countDocs.get().n > 0) return;
  const file = path.join(__dirname, 'seed', 'seed.json');
  if (!fs.existsSync(file)) return;
  const seed = JSON.parse(fs.readFileSync(file, 'utf8'));
  const tx = db.transaction(() => { for (const [p, d] of Object.entries(seed)) writeDoc(p, 'set', d, 'seed'); });
  tx();
  console.log(`Loaded ${Object.keys(seed).length} starting documents from seed/seed.json`);
}
function ensureAdmin() {
  if (q.countUsers.get().n > 0) return;
  const username = process.env.ADMIN_USERNAME || 'admin';
  let password = process.env.ADMIN_PASSWORD;
  const generated = !password;
  if (generated) password = crypto.randomBytes(9).toString('base64url');
  if (usernameProblem(username) || passwordProblem(password)) { console.error('ADMIN_USERNAME or ADMIN_PASSWORD is not valid. ' + (usernameProblem(username) || passwordProblem(password))); process.exit(1); }
  createUser({ username, name: process.env.ADMIN_NAME || 'Admin', role: 'admin', password });
  console.log('\n==============================================');
  console.log(' First admin account created');
  console.log(`   username: ${username}`);
  if (generated) console.log(`   password: ${password}`);
  else console.log('   password: the ADMIN_PASSWORD you set');
  console.log(' Log in and change the password from the Account page.');
  console.log('==============================================\n');
}

// CLI: node server.js --create-admin <username> <password> "<Full name>"
if (process.argv[2] === '--create-admin') {
  const [, , , username, password, ...rest] = process.argv;
  const name = rest.join(' ') || username;
  const problem = usernameProblem(username) || passwordProblem(password);
  if (problem) { console.error(problem); process.exit(1); }
  const existing = q.userByName.get(username);
  if (existing) {
    db.prepare("UPDATE users SET pass=?, role='admin', disabled=0 WHERE id=?").run(hashPassword(password), existing.id);
    q.deleteUserSessions.run(existing.id);
    console.log(`Reset ${username}'s password and made them an admin.`);
  } else {
    seedIfEmpty();
    createUser({ username, name, role: 'admin', password });
    console.log(`Created admin ${username}.`);
  }
  process.exit(0);
}

seedIfEmpty();
ensureAdmin();
setInterval(() => q.cleanSessions.run(Date.now()), 60 * 60 * 1000).unref();

/* ---------- app ---------- */
const app = express();
app.set('trust proxy', 1);
app.disable('x-powered-by');
app.use((req, res, next) => {
  res.set({
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'same-origin',
    'Content-Security-Policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'",
  });
  next();
});
app.use(express.json({ limit: '2mb' }));

function cookies(req) {
  const out = {};
  for (const part of String(req.headers.cookie || '').split(';')) { const i = part.indexOf('='); if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim()); }
  return out;
}
const tokenHash = t => crypto.createHash('sha256').update(t).digest('hex');
function currentUser(req) {
  if (req._user !== undefined) return req._user;
  const t = cookies(req).gs_sid;
  req._user = t ? (q.session.get(tokenHash(t), Date.now()) || null) : null;
  return req._user;
}
function secureCookie(req) { const v = process.env.COOKIE_SECURE; return v === 'true' ? true : v === 'false' ? false : req.secure; }
function setSession(req, res, userId) {
  const token = crypto.randomBytes(32).toString('base64url');
  const expires = Date.now() + SESSION_DAYS * 864e5;
  q.insertSession.run(tokenHash(token), userId, expires);
  res.append('Set-Cookie', `gs_sid=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_DAYS * 86400}${secureCookie(req) ? '; Secure' : ''}`);
}
function clearSession(req, res) {
  const t = cookies(req).gs_sid; if (t) q.deleteSession.run(tokenHash(t));
  res.append('Set-Cookie', `gs_sid=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secureCookie(req) ? '; Secure' : ''}`);
}

// Changes must come from our own pages: they send this header, which other sites cannot add without CORS.
function sameOrigin(req, res, next) {
  if (req.method === 'GET' || req.method === 'HEAD') return next();
  if (req.get('X-GS') !== '1') return res.status(403).json({ error: 'Request blocked.' });
  next();
}
const need = role => (req, res, next) => {
  const u = currentUser(req);
  if (!u) return res.status(401).json({ error: 'Please log in.' });
  if (role === 'editor' && u.role === 'viewer') return res.status(403).json({ error: 'You have view-only access.' });
  if (role === 'admin' && u.role !== 'admin') return res.status(403).json({ error: 'Only an admin can do that.' });
  next();
};
app.use('/api', sameOrigin);

/* login, with a simple lock-out after repeated failures */
const fails = new Map();
app.post('/api/login', (req, res) => {
  const key = req.ip + '|' + String(req.body?.username || '').toLowerCase();
  const f = fails.get(key);
  if (f && f.until > Date.now()) return res.status(429).json({ error: 'Too many attempts. Try again in 15 minutes.' });
  const u = q.userByName.get(String(req.body?.username || '').trim());
  if (!u || u.disabled || !checkPassword(req.body?.password || '', u.pass)) {
    const n = (f && f.until < Date.now() && f.n >= 8 ? 0 : f?.n || 0) + 1;
    fails.set(key, { n, until: n >= 8 ? Date.now() + 15 * 60 * 1000 : 0 });
    return res.status(401).json({ error: 'Wrong username or password.' });
  }
  fails.delete(key);
  db.prepare('UPDATE users SET last_login=? WHERE id=?').run(now(), u.id);
  setSession(req, res, u.id);
  res.json({ user: publicUser(u) });
});
app.post('/api/logout', (req, res) => { clearSession(req, res); res.json({ ok: true }); });
app.get('/api/me', need(), (req, res) => res.json({ user: publicUser(currentUser(req)) }));
app.post('/api/me/password', need(), (req, res) => {
  const u = currentUser(req), { current, next: pw } = req.body || {};
  if (!checkPassword(current || '', u.pass)) return res.status(400).json({ error: 'Your current password is not right.' });
  const p = passwordProblem(pw); if (p) return res.status(400).json({ error: p });
  db.prepare('UPDATE users SET pass=? WHERE id=?').run(hashPassword(pw), u.id);
  q.deleteUserSessions.run(u.id); setSession(req, res, u.id);
  res.json({ ok: true });
});
app.get('/api/users/names', need(), (req, res) => res.json({ users: q.users.all().map(u => ({ id: u.id, name: u.name })) }));

/* admin: manage accounts and back up data */
app.get('/api/admin/users', need('admin'), (req, res) => res.json({ users: q.users.all() }));
app.post('/api/admin/users', need('admin'), (req, res) => {
  const { username, name, role, password } = req.body || {};
  const p = usernameProblem(username) || passwordProblem(password) || (!['admin', 'editor', 'viewer'].includes(role) && 'Pick a role.');
  if (p) return res.status(400).json({ error: p });
  if (q.userByName.get(String(username).trim())) return res.status(409).json({ error: 'That username is taken.' });
  const id = createUser({ username, name, role, password });
  res.json({ id });
});
app.patch('/api/admin/users/:id', need('admin'), (req, res) => {
  const me = currentUser(req), u = q.userById.get(req.params.id);
  if (!u) return res.status(404).json({ error: 'No such user.' });
  const { name, role, disabled, password } = req.body || {};
  const losingAdmin = u.role === 'admin' && ((role && role !== 'admin') || disabled);
  if (losingAdmin && q.countAdmins.get().n <= 1) return res.status(400).json({ error: 'Keep at least one active admin.' });
  if (u.id === me.id && (disabled || (role && role !== 'admin'))) return res.status(400).json({ error: 'You cannot demote or disable yourself.' });
  if (role && !['admin', 'editor', 'viewer'].includes(role)) return res.status(400).json({ error: 'Pick a role.' });
  if (password !== undefined) { const p = passwordProblem(password); if (p) return res.status(400).json({ error: p }); }
  db.prepare('UPDATE users SET name=COALESCE(?,name), role=COALESCE(?,role), disabled=COALESCE(?,disabled), pass=COALESCE(?,pass) WHERE id=?')
    .run(name ? String(name).slice(0, 80) : null, role || null, disabled === undefined ? null : (disabled ? 1 : 0), password ? hashPassword(password) : null, u.id);
  if (disabled || password) q.deleteUserSessions.run(u.id);
  res.json({ ok: true });
});
app.delete('/api/admin/users/:id', need('admin'), (req, res) => {
  const me = currentUser(req), u = q.userById.get(req.params.id);
  if (!u) return res.status(404).json({ error: 'No such user.' });
  if (u.id === me.id) return res.status(400).json({ error: 'You cannot delete your own account.' });
  if (u.role === 'admin' && q.countAdmins.get().n <= 1) return res.status(400).json({ error: 'Keep at least one active admin.' });
  db.prepare('DELETE FROM users WHERE id=?').run(u.id);
  try { writeDoc('team/' + u.id, 'delete', null, me.id); } catch (e) { /* ignore */ }
  res.json({ ok: true });
});
/* Backups carry the dashboard data and the login accounts. Passwords are stored only as
   salted scrypt hashes, so a backup never contains a readable password, but it should
   still be kept private. */
const UID = /^u_[A-Za-z0-9_-]{6,40}$/;
const ROLES = ['admin', 'editor', 'viewer'];
app.get('/api/admin/export', need('admin'), (req, res) => {
  const docs = {}; for (const r of q.allDocs.all()) docs[r.path] = JSON.parse(r.data);
  const users = db.prepare('SELECT id,username,name,role,pass,disabled,created,last_login FROM users ORDER BY created').all();
  res.set('Content-Disposition', `attachment; filename="gensec-backup-${now().slice(0, 10)}.json"`);
  res.json({ app: 'gensec-war-room', format: 2, exportedAt: now(), users, docs });
});

// Swap every exact occurrence of one account id for another inside a value (keys included).
function swapIds(v, from, to) {
  if (v === from) return [to, true];
  if (Array.isArray(v)) { let ch = false; const out = v.map(x => { const [y, c] = swapIds(x, from, to); ch = ch || c; return y; }); return [out, ch]; }
  if (isObj(v)) {
    let ch = false; const out = {};
    for (const [k, x] of Object.entries(v)) { const [y, c] = swapIds(x, from, to); ch = ch || c || k === from; out[k === from ? to : k] = y; }
    return [out, ch];
  }
  return [v, false];
}
// Hand everything that points at account `from` (owners, authors, team list) to account `to`.
function relinkRefs(from, to, by) {
  let changed = 0;
  for (const r of q.allDocs.all()) {
    if (r.path === 'team/' + from) {
      const old = JSON.parse(r.data), cur = q.getDoc.get('team/' + to);
      if (!cur || String(old.seen || '') > String(JSON.parse(cur.data).seen || '')) writeDoc('team/' + to, 'set', { ...(cur ? JSON.parse(cur.data) : {}), seen: old.seen || '' }, by);
      writeDoc(r.path, 'delete', null, by); changed++; continue;
    }
    const [next, ch] = swapIds(JSON.parse(r.data), from, to);
    if (ch) { writeDoc(r.path, 'set', next, by); changed++; }
  }
  db.prepare('UPDATE docs SET by=? WHERE by=?').run(to, from);
  return changed;
}

app.post('/api/admin/import', need('admin'), (req, res) => {
  const docs = req.body?.docs, users = req.body?.users;
  if (!isObj(docs)) return res.status(400).json({ error: 'That is not a backup file from this app.' });
  if (users !== undefined && !Array.isArray(users)) return res.status(400).json({ error: 'The accounts in this backup look damaged.' });
  for (const u of users || []) {
    const bad = !isObj(u) || !UID.test(String(u.id)) || usernameProblem(u.username) || !ROLES.includes(u.role)
      || typeof u.pass !== 'string' || !/^scrypt\$[^$]+\$[^$]+$/.test(u.pass) || typeof u.name !== 'string';
    if (bad) return res.status(400).json({ error: 'The accounts in this backup look damaged, so nothing was restored.' });
  }
  const me = currentUser(req);
  let n = 0, nu = 0, meNow = null;
  const replaced = [];
  try {
    db.transaction(() => {
      for (const u of users || []) {
        // A fresh account with the same username (for example the admin made after a wipe)
        // gives way to the one in the backup; its data is handed over below.
        const clash = q.userByName.get(String(u.username).trim());
        if (clash && clash.id !== u.id) {
          replaced.push([clash.id, u.id]);
          if (clash.id === me.id) meNow = u.id;
          db.prepare('DELETE FROM users WHERE id=?').run(clash.id);
        }
        const vals = [String(u.username).trim(), String(u.name).slice(0, 80) || u.username, u.role, u.pass, u.disabled ? 1 : 0];
        if (q.userById.get(u.id)) { db.prepare('UPDATE users SET username=?,name=?,role=?,pass=?,disabled=? WHERE id=?').run(...vals, u.id); q.deleteUserSessions.run(u.id); }
        else db.prepare('INSERT INTO users(id,username,name,role,pass,disabled,created,last_login) VALUES(?,?,?,?,?,?,?,?)').run(u.id, ...vals, String(u.created || now()), u.last_login || null);
        nu++;
      }
      const by = meNow || me.id;
      for (const [p, d] of Object.entries(docs)) { writeDoc(p, 'set', d, by); n++; }
      for (const [from, to] of replaced) relinkRefs(from, to, by);
      for (const u of users || []) if (!q.getDoc.get('team/' + u.id)) writeDoc('team/' + u.id, 'set', { seen: '' }, by);
      if (q.countAdmins.get().n < 1) throw new StoreError(400, 'This backup would leave no active admin, so nothing was restored.');
    })();
  } catch (e) { return res.status(e.status || 400).json({ error: e.message }); }
  // If the backup replaced the account doing the restore, keep them signed in as the restored one.
  if (meNow) setSession(req, res, meNow);
  res.json({ imported: n, users: nu, relogged: !!meNow });
});

/* Old accounts: ids that the data still points at but that no longer have a login,
   for example after accounts were recreated. An admin can hand each one to a current account. */
let peopleNames = null;
function personName(id) {
  if (!peopleNames) { peopleNames = {}; try { for (const x of JSON.parse(fs.readFileSync(path.join(__dirname, 'private', 'people.json'), 'utf8'))) peopleNames[x.id] = x.n; } catch (e) { /* none */ } }
  return peopleNames[id] || null;
}
function findOrphans() {
  const live = new Set(db.prepare('SELECT id FROM users').all().map(u => u.id));
  const out = {};
  const get = id => (out[id] = out[id] || { id, people: 0, sample: [], remarks: 0, remarkSample: '', tasks: 0, committees: 0, updates: 0, refs: 0, seen: '' });
  const scan = (v, hit) => { if (typeof v === 'string') { if (UID.test(v) && !live.has(v)) hit(v); } else if (Array.isArray(v)) v.forEach(x => scan(x, hit)); else if (isObj(v)) for (const [k, x] of Object.entries(v)) { if (UID.test(k) && !live.has(k)) hit(k); scan(x, hit); } };
  for (const r of q.allDocs.all()) {
    const [col, id] = [r.path.split('/')[0], r.path.split('/').slice(1).join('/')];
    const d = JSON.parse(r.data);
    if (col === 'team' && UID.test(id) && !live.has(id)) { get(id).seen = d.seen || ''; continue; }
    scan(d, x => { get(x).refs++; });
    if (col === 'state' && d.own && out[d.own]) { const o = out[d.own]; o.people++; if (o.sample.length < 4) o.sample.push(personName(id) || id); }
    if (col === 'state' && d.by && out[d.by]) out[d.by].updates++;
    if (col === 'remarks' && d.by && out[d.by]) { out[d.by].remarks++; if (!out[d.by].remarkSample) out[d.by].remarkSample = String(d.text || '').slice(0, 80); }
    if (col === 'tasks' && d.own && out[d.own]) out[d.own].tasks++;
    if (col === 'coms' && d.own && out[d.own]) out[d.own].committees++;
  }
  return Object.values(out).sort((a, b) => (b.people + b.remarks + b.tasks) - (a.people + a.remarks + a.tasks));
}
app.get('/api/admin/storage', need('admin'), (req, res) => res.json(storageStatus()));
app.get('/api/admin/orphans', need('admin'), (req, res) => res.json({ orphans: findOrphans() }));
app.post('/api/admin/relink', need('admin'), (req, res) => {
  const { from, to } = req.body || {};
  if (!UID.test(String(from)) || q.userById.get(from)) return res.status(400).json({ error: 'That old account is not in the list.' });
  if (to === null) { // remove an old entry that has nothing assigned to it
    const o = findOrphans().find(x => x.id === from);
    if (o && o.refs) return res.status(400).json({ error: 'Work is still assigned to this old account. Hand it over instead.' });
    writeDoc('team/' + from, 'delete', null, currentUser(req).id);
    return res.json({ changed: 1 });
  }
  if (!q.userById.get(to)) return res.status(400).json({ error: 'Pick a current account.' });
  let changed = 0;
  try { db.transaction(() => { changed = relinkRefs(from, to, currentUser(req).id); })(); }
  catch (e) { return res.status(e.status || 400).json({ error: e.message }); }
  res.json({ changed });
});

/* data */
app.get('/api/db/doc', need(), (req, res) => {
  if (!splitPath(req.query.path, true)) return res.status(400).json({ error: 'Bad document path.' });
  const d = q.getDoc.get(req.query.path);
  res.json(d ? { exists: true, data: JSON.parse(d.data), version: d.version } : { exists: false });
});
app.get('/api/db/col', need(), (req, res) => {
  const loc = splitPath(req.query.path, false);
  if (!loc) return res.status(400).json({ error: 'Bad collection path.' });
  res.json({ docs: q.colDocs.all(loc.col).map(d => ({ id: d.id, data: JSON.parse(d.data), version: d.version })) });
});
app.post('/api/db/write', need('editor'), (req, res) => {
  const { op, path: p, data } = req.body || {};
  const by = currentUser(req).id;
  try {
    if (op === 'add') {
      if (!splitPath(p, false)) return res.status(400).json({ error: 'Bad collection path.' });
      const id = newId(); const r = writeDoc(p + '/' + id, 'set', data, by); return res.json({ id, ...r });
    }
    res.json(writeDoc(p, op, data, by));
  } catch (e) { res.status(e.status || 500).json({ error: e.message || 'Could not save.' }); }
});
app.get('/api/db/stream', need(), (req, res) => {
  res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  res.flushHeaders();
  res.write('retry: 3000\n\n');
  listeners.add(res);
  const ping = setInterval(() => res.write(': ping\n\n'), 25000);
  req.on('close', () => { clearInterval(ping); listeners.delete(res); });
});
app.use('/api', (req, res) => res.status(404).json({ error: 'Not found.' }));

/* pages: everything except the login page needs a session */
const page = f => (req, res) => res.sendFile(path.join(__dirname, 'private', f));
const loggedIn = (req, res, next) => currentUser(req) ? next() : res.redirect('/login');
app.get('/login', (req, res) => currentUser(req) ? res.redirect('/') : res.sendFile(path.join(__dirname, 'public', 'login.html')));
app.get(['/', '/index.html'], loggedIn, page('index.html'));
app.get('/account', loggedIn, page('account.html'));
app.get('/data/people.json', need(), page('people.json'));
app.use(express.static(path.join(__dirname, 'public'), { index: false, extensions: [] }));
app.get('/healthz', (req, res) => res.json({ ok: true }));
app.use((req, res) => res.status(404).send('Not found'));

app.listen(PORT, () => console.log(`GenSec war room running on http://localhost:${PORT}`));
