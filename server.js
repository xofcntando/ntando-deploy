#!/usr/bin/env node
/**
 * Ntando Deploy - self-hosted Node.js deployment server.
 * Zero npm dependencies. Run: `node server.js`
 */
'use strict';

// Minimal .env loader (no deps): KEY=VALUE lines in the same folder, never overriding real env vars.
(function loadDotEnv() {
  try {
    const f = require('path').join(__dirname, '.env');
    if (!require('fs').existsSync(f)) return;
    for (const line of require('fs').readFileSync(f, 'utf8').split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
      if (!m) continue;
      let v = m[2].trim();
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
      if (process.env[m[1]] === undefined) process.env[m[1]] = v;
    }
  } catch (_) { /* optional */ }
})();

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const { spawn, spawnSync } = require('child_process');
const zip = require('./lib/zip');
const panel = require('./lib/panel');

/* ------------------------------------------------------------------ config */
const ROOT = __dirname;
const PORT = Number(process.env.PORT || process.env.SERVER_PORT) || 3000;
const BIND = process.env.BIND || '0.0.0.0';
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(ROOT, 'data'));
const APPS_DIR = path.resolve(process.env.APPS_DIR || path.join(ROOT, 'apps'));
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';
const DEPLOY_TOKEN = process.env.DEPLOY_TOKEN || '';
const DEPLOY_DOMAIN = String(process.env.DEPLOY_DOMAIN || '').trim().toLowerCase().replace(/^\.+|\.+$/g, '');
const APPS_JSON = path.join(DATA_DIR, 'apps.json');
const SECRET_FILE = path.join(DATA_DIR, 'secret');
const SETTINGS_FILE = path.join(DATA_DIR, 'settings.json');
const ROOT_APP_ENV = String(process.env.ROOT_APP || '').trim().toLowerCase();

/* ------------------------------------------------------------------ settings (dashboard-editable) */
let settings = { rootApp: '' };
function loadSettings() {
  try {
    const s = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'));
    if (s && typeof s === 'object') settings = { rootApp: String(s.rootApp || '').trim().toLowerCase() };
  } catch (e) { /* defaults */ }
}
function saveSettings() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(SETTINGS_FILE, JSON.stringify(settings, null, 2));
  } catch (e) { console.error('[ntando-deploy] failed to save settings.json:', e.message); }
}
loadSettings();

/** Slug of the configured root app (ROOT_APP env wins over the dashboard setting). */
function rootAppSlug() {
  const s = (ROOT_APP_ENV || settings.rootApp || '').trim().toLowerCase();
  return /^[a-z0-9][a-z0-9-]{1,39}$/.test(s) ? s : '';
}
/** The root app entry when ROOT_APP names an existing app; otherwise null (legacy routing). */
function rootAppEntry() {
  const slug = rootAppSlug();
  if (!slug) return null;
  return apps.find((a) => a.slug === slug) || null;
}
/** URL prefix for the deploy dashboard/API: '' normally, '/_deploy' when a root app is active. */
function deployBase() { return rootAppEntry() ? '/_deploy' : ''; }
function cookiePath() { return rootAppEntry() ? '/_deploy' : '/'; }

const PORT_RANGE = (() => {
  const raw = String(process.env.PORT_RANGE || '4100-4199').trim();
  const m = raw.match(/^(\d+)\s*-\s*(\d+)$/);
  if (m) {
    const a = Number(m[1]), b = Number(m[2]);
    if (a > 0 && b >= a) return { start: a, end: b };
  }
  const single = Number(raw);
  if (single > 0) return { start: single, end: single + 99 };
  return { start: 4100, end: 4199 };
})();

const MAX_ZIP_BYTES = 200 * 1048576;
const MAX_JSON_BYTES = 1048576;
const LOG_RING_MAX = 500;
const STOP_TIMEOUT_MS = 5000;
const RESTART_WINDOW_MS = 5 * 60 * 1000;
const RESTART_MAX = 5;

if (!ADMIN_PASSWORD && !DEPLOY_TOKEN) {
  console.error('[ntando-deploy] WARNING: ADMIN_PASSWORD (or DEPLOY_TOKEN) is not set - the dashboard and API cannot be logged into.');
}

fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(APPS_DIR, { recursive: true });

function loadSecret() {
  try {
    const s = fs.readFileSync(SECRET_FILE, 'utf8').trim();
    if (s && s.length >= 32) return s;
  } catch (e) { /* create below */ }
  const s = crypto.randomBytes(32).toString('hex');
  try { fs.writeFileSync(SECRET_FILE, s, { mode: 0o600 }); } catch (e) { console.error('[ntando-deploy] could not persist data/secret:', e.message); }
  return s;
}
const SECRET = loadSecret();

/* ------------------------------------------------------------------ helpers */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const now = () => Date.now();

function sendJson(res, status, obj, extraHeaders) {
  if (res.headersSent) { try { res.end(); } catch (e) { /* ignore */ } return; }
  const body = Buffer.from(JSON.stringify(obj));
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
    ...(extraHeaders || {}),
  });
  res.end(body);
}

function sendError(res, status, message) {
  sendJson(res, status, { error: String(message || 'error') });
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let done = false;
    req.on('data', (c) => {
      if (done) return;
      size += c.length;
      if (size > limit) {
        done = true;
        const e = new Error('request body too large');
        e.status = 413;
        reject(e);
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => { if (!done) { done = true; resolve(Buffer.concat(chunks)); } });
    req.on('error', (e) => { if (!done) { done = true; reject(e); } });
  });
}

async function readJson(req, limit = MAX_JSON_BYTES) {
  const buf = await readBody(req, limit);
  if (!buf.length) return {};
  try { return JSON.parse(buf.toString('utf8')); } catch (e) {
    const err = new Error('invalid JSON body');
    err.status = 400;
    throw err;
  }
}

function parseCookies(req) {
  const out = {};
  const h = req.headers.cookie || '';
  for (const part of h.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    const v = part.slice(i + 1).trim();
    if (k) { try { out[k] = decodeURIComponent(v); } catch (e) { out[k] = v; } }
  }
  return out;
}

function timingSafeEqualStr(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

/* ------------------------------------------------------------------ auth */
const COOKIE_NAME = 'nd_session';
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const loginFailures = new Map(); // ip -> { fails, until }

function signSession(payload) {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto.createHmac('sha256', SECRET).update(body).digest('base64url');
  return body + '.' + sig;
}

function verifySession(token) {
  if (!token || typeof token !== 'string') return null;
  const i = token.lastIndexOf('.');
  if (i <= 0) return null;
  const body = token.slice(0, i), sig = token.slice(i + 1);
  const expect = crypto.createHmac('sha256', SECRET).update(body).digest('base64url');
  if (sig.length !== expect.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expect))) return null;
  let payload;
  try { payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')); } catch (e) { return null; }
  if (!payload || payload.sub !== 'admin' || !payload.exp || payload.exp < now()) return null;
  return payload;
}

function bearerToken(req) {
  const h = req.headers.authorization || '';
  const m = h.match(/^Bearer\s+(.+)$/i);
  return m ? m[1].trim() : '';
}

function isAuthed(req) {
  const cookie = parseCookies(req)[COOKIE_NAME];
  if (verifySession(cookie)) return true;
  const tok = bearerToken(req);
  if (!tok) return false;
  if (DEPLOY_TOKEN && timingSafeEqualStr(tok, DEPLOY_TOKEN)) return true;
  if (ADMIN_PASSWORD && timingSafeEqualStr(tok, ADMIN_PASSWORD)) return true;
  return false;
}

function checkPassword(pw) {
  if (!pw) return false;
  if (ADMIN_PASSWORD && timingSafeEqualStr(pw, ADMIN_PASSWORD)) return true;
  if (DEPLOY_TOKEN && timingSafeEqualStr(pw, DEPLOY_TOKEN)) return true;
  return false;
}

function makeSessionCookie(req, maxAgeSec) {
  const token = signSession({ sub: 'admin', exp: now() + SESSION_TTL_MS, iat: now() });
  const secure = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https' || req.socket.encrypted;
  return `${COOKIE_NAME}=${encodeURIComponent(token)}; HttpOnly; SameSite=Lax; Path=${cookiePath()}; Max-Age=${maxAgeSec}${secure ? '; Secure' : ''}`;
}

/* ------------------------------------------------------------------ app store */
let apps = [];
let saveTimer = null;

function loadApps() {
  try {
    const parsed = JSON.parse(fs.readFileSync(APPS_JSON, 'utf8'));
    const list = Array.isArray(parsed) ? parsed : (parsed && Array.isArray(parsed.apps) ? parsed.apps : []);
    apps = list.filter((a) => a && a.id && a.slug).map((a) => normalizeLoadedApp(a));
  } catch (e) {
    apps = [];
  }
  return apps;
}

function normalizeLoadedApp(a) {
  return {
    id: String(a.id),
    name: String(a.name || a.slug),
    slug: String(a.slug),
    type: ['static', 'node', 'bot'].includes(a.type) ? a.type : 'static',
    command: a.type === 'static' ? '' : String(a.command || 'node index.js'),
    port: a.type === 'static' ? null : (Number(a.port) || null),
    env: (a.env && typeof a.env === 'object' && !Array.isArray(a.env)) ? a.env : {},
    autoRestart: a.autoRestart !== undefined ? !!a.autoRestart : a.type !== 'static',
    createdAt: a.createdAt || new Date().toISOString(),
    status: 'stopped',
    pid: null,
    lastExit: a.lastExit || null,
  };
}

function persistNow() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const payload = JSON.stringify({ updatedAt: now(), apps }, null, 2);
    const tmp = APPS_JSON + '.tmp-' + process.pid;
    fs.writeFileSync(tmp, payload);
    fs.renameSync(tmp, APPS_JSON);
  } catch (e) {
    console.error('[ntando-deploy] failed to save apps.json:', e.message);
  }
}

function saveApps() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    persistNow();
    try { panel.notifyAppsChanged(); } catch (e) { /* ignore */ }
  }, 100);
  if (saveTimer.unref) saveTimer.unref();
}

function publicApp(a) {
  return {
    id: a.id, name: a.name, slug: a.slug, type: a.type, command: a.command, port: a.port,
    env: a.env, autoRestart: a.autoRestart, createdAt: a.createdAt, status: a.status,
    pid: a.pid, lastExit: a.lastExit,
    url: '/apps/' + a.slug + '/',
    domain: DEPLOY_DOMAIN ? `${a.slug}.${DEPLOY_DOMAIN}` : null,
  };
}

function findApp(idOrSlug) {
  return apps.find((a) => a.id === idOrSlug) || apps.find((a) => a.slug === idOrSlug) || null;
}

function slugify(name) {
  let s = String(name || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
  if (!s) s = 'app';
  if (s.length < 2) s = s + '-app';
  let candidate = s, n = 2;
  while (apps.some((a) => a.slug === candidate) || fs.existsSync(path.join(APPS_DIR, candidate))) {
    candidate = s.slice(0, 36) + '-' + n;
    n += 1;
  }
  return candidate;
}

function allocatePort() {
  const used = new Set(apps.map((a) => Number(a.port)).filter(Boolean));
  used.add(PORT);
  for (let p = PORT_RANGE.start; p <= PORT_RANGE.end; p++) {
    if (!used.has(p)) return p;
  }
  return null;
}

/* ------------------------------------------------------------------ logs ring buffer */
const logRings = new Map(); // appId -> [{t, s, m}]
const logSubs = new Map(); // appId -> Set<res>
const logPartial = new Map(); // appId -> { out: '', err: '' }

function getRing(appId) {
  let r = logRings.get(appId);
  if (!r) { r = []; logRings.set(appId, r); }
  return r;
}

function pushLogLine(appId, stream, text) {
  const ring = getRing(appId);
  const entry = { t: now(), s: stream, m: text };
  ring.push(entry);
  if (ring.length > LOG_RING_MAX) ring.splice(0, ring.length - LOG_RING_MAX);
  const subs = logSubs.get(appId);
  if (subs && subs.size) {
    const frame = `event: log\ndata: ${JSON.stringify(entry)}\n\n`;
    for (const res of Array.from(subs)) {
      try { res.write(frame); } catch (e) { subs.delete(res); }
    }
  }
}

function logChunk(appId, stream, chunk) {
  const parts = logPartial.get(appId) || { out: '', err: '' };
  const key = stream === 'stderr' ? 'err' : 'out';
  let buf = parts[key] + chunk.toString('utf8');
  const lines = buf.split(/\r?\n/);
  buf = lines.pop() || '';
  if (buf.length > 8192) { lines.push(buf); buf = ''; }
  parts[key] = buf;
  logPartial.set(appId, parts);
  for (const line of lines) pushLogLine(appId, stream, line);
}

function flushLogPartial(appId) {
  const parts = logPartial.get(appId);
  if (!parts) return;
  if (parts.out) pushLogLine(appId, 'stdout', parts.out);
  if (parts.err) pushLogLine(appId, 'stderr', parts.err);
  logPartial.delete(appId);
}

function appLog(app, stream, message) {
  for (const line of String(message).split(/\r?\n/)) pushLogLine(app.id, stream, line);
}

function getLogs(appId, lines) {
  const ring = getRing(appId);
  const n = Math.max(1, Math.min(LOG_RING_MAX, Number(lines) || 200));
  return ring.slice(-n);
}

/* ------------------------------------------------------------------ process supervisor */
const procs = new Map(); // appId -> { child, stopping, startedAt, restartTimes, restartTimer, stopPromise }

function procState(appId) {
  let st = procs.get(appId);
  if (!st) {
    st = { child: null, stopping: false, startedAt: 0, restartTimes: [], restartTimer: null, stopPromise: null };
    procs.set(appId, st);
  }
  return st;
}

function killTree(pid, signal) {
  if (!pid) return;
  try {
    if (process.platform !== 'win32') process.kill(-pid, signal);
    else process.kill(pid, signal);
  } catch (e) {
    try { process.kill(pid, signal); } catch (e2) { /* already gone */ }
  }
}

function buildEnv(app) {
  const env = { ...process.env, ...app.env };
  if (app.port) env.PORT = String(app.port);
  env.APP_SLUG = app.slug;
  env.APP_NAME = app.name;
  env.NODE_ENV = env.NODE_ENV || 'production';
  return env;
}

function startApp(app) {
  return new Promise((resolve, reject) => {
    if (app.type === 'static') return reject(Object.assign(new Error('static apps are served directly and have no process'), { status: 400 }));
    const st = procState(app.id);
    if (st.child && !st.stopping) return resolve({ ok: true, already: true, pid: app.pid });
    if (st.restartTimer) { clearTimeout(st.restartTimer); st.restartTimer = null; }
    const cwd = path.join(APPS_DIR, app.slug);
    if (!fs.existsSync(cwd)) return reject(Object.assign(new Error('app directory is missing - deploy files first'), { status: 400 }));
    if (!app.command || !String(app.command).trim()) return reject(Object.assign(new Error('app command is empty'), { status: 400 }));
    if (!app.port) {
      const p = allocatePort();
      if (!p) return reject(Object.assign(new Error('no free ports in PORT_RANGE'), { status: 409 }));
      app.port = p;
    }
    st.stopping = false;
    app.status = 'starting';
    appLog(app, 'system', `[deploy] starting: ${app.command} (PORT=${app.port}, cwd=${cwd})`);
    let child;
    try {
      child = spawn(app.command, {
        cwd,
        env: buildEnv(app),
        shell: true,
        detached: process.platform !== 'win32',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (e) {
      app.status = 'crashed';
      appLog(app, 'system', `[deploy] spawn failed: ${e.message}`);
      saveApps();
      return reject(e);
    }
    st.child = child;
    st.startedAt = now();
    app.pid = child.pid || null;
    child.stdout.on('data', (c) => logChunk(app.id, 'stdout', c));
    child.stderr.on('data', (c) => logChunk(app.id, 'stderr', c));

    let spawned = false;
    child.once('spawn', () => {
      spawned = true;
      app.status = 'running';
      app.pid = child.pid || null;
      saveApps();
      resolve({ ok: true, pid: app.pid });
    });
    child.once('error', (e) => {
      appLog(app, 'system', `[deploy] process error: ${e.message}`);
      if (!spawned) {
        app.status = 'crashed';
        app.pid = null;
        st.child = null;
        saveApps();
        reject(e);
      }
    });
    child.on('exit', (code, signal) => {
      flushLogPartial(app.id);
      if (st.child !== child) return;
      st.child = null;
      app.pid = null;
      const wasStopping = st.stopping;
      st.stopping = false;
      app.lastExit = { code: code == null ? null : code, signal: signal || null, at: now() };
      appLog(app, 'system', `[deploy] exited code=${code == null ? 'null' : code} signal=${signal || 'none'}`);
      if (st.stopPromise) { const r = st.stopPromise; st.stopPromise = null; r(); }

      if (wasStopping) {
        app.status = 'stopped';
        saveApps();
        return;
      }
      if (!app.autoRestart) {
        app.status = code === 0 ? 'stopped' : 'crashed';
        saveApps();
        return;
      }
      // auto-restart with backoff, max 5 starts in 5 minutes
      const t = now();
      st.restartTimes = st.restartTimes.filter((ts) => t - ts < RESTART_WINDOW_MS);
      if (st.restartTimes.length >= RESTART_MAX) {
        app.status = 'crashed';
        appLog(app, 'system', `[deploy] auto-restart limit reached (${RESTART_MAX} in 5 min) - giving up`);
        saveApps();
        return;
      }
      st.restartTimes.push(t);
      const attempt = st.restartTimes.length;
      const delay = Math.min(8000, 500 * Math.pow(2, attempt - 1));
      app.status = 'starting';
      appLog(app, 'system', `[deploy] auto-restarting in ${delay}ms (attempt ${attempt}/${RESTART_MAX})`);
      saveApps();
      st.restartTimer = setTimeout(() => {
        st.restartTimer = null;
        const cur = findApp(app.id);
        if (!cur || cur.type === 'static') return;
        startApp(cur).catch((e) => {
          appLog(cur, 'system', `[deploy] auto-restart failed: ${e.message}`);
        });
      }, delay);
      if (st.restartTimer.unref) st.restartTimer.unref();
    });
  });
}

async function stopApp(app, { silent = false } = {}) {
  if (app.type === 'static') return { ok: true, note: 'static' };
  const st = procState(app.id);
  if (st.restartTimer) { clearTimeout(st.restartTimer); st.restartTimer = null; }
  const child = st.child;
  if (!child) {
    app.status = 'stopped';
    app.pid = null;
    saveApps();
    return { ok: true, already: true };
  }
  st.stopping = true;
  if (!silent) appLog(app, 'system', '[deploy] stopping (SIGTERM)');
  app.status = 'stopping';
  saveApps();
  const exited = new Promise((resolve) => {
    st.stopPromise = resolve;
  });
  killTree(child.pid, 'SIGTERM');
  const timeout = sleep(STOP_TIMEOUT_MS).then(() => 'timeout');
  const result = await Promise.race([exited.then(() => 'exited'), timeout]);
  if (result === 'timeout' && st.child) {
    appLog(app, 'system', `[deploy] still running after ${STOP_TIMEOUT_MS}ms - sending SIGKILL`);
    killTree(child.pid, 'SIGKILL');
    await Promise.race([exited, sleep(1500)]);
  }
  // Ensure final state even if exit event lagged
  if (st.child === child) {
    st.child = null;
    st.stopping = false;
    app.pid = null;
    app.status = 'stopped';
    st.stopPromise = null;
  }
  saveApps();
  return { ok: true };
}

async function restartApp(app) {
  if (app.type === 'static') throw Object.assign(new Error('static apps are served directly and have no process'), { status: 400 });
  await stopApp(app, { silent: true });
  const st = procState(app.id);
  st.restartTimes = [];
  appLog(app, 'system', '[deploy] restarting');
  return startApp(app);
}

/* ------------------------------------------------------------------ templates */
function templateFiles(type, name) {
  const safeName = String(name || 'App');
  if (type === 'static') {
    return {
      'index.html': `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${safeName}</title>
<link rel="stylesheet" href="style.css">
</head>
<body>
<main>
  <span class="dot"></span>
  <h1>${safeName}</h1>
  <p>Deployed with <strong>Ntando Deploy</strong>. Edit <code>index.html</code> and redeploy a zip to update.</p>
</main>
</body>
</html>
`,
      'style.css': `* { box-sizing: border-box; }
body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #0b0d10; color: #f3f4f6; font-family: system-ui, -apple-system, Segoe UI, Roboto, sans-serif; }
main { max-width: 640px; padding: 48px 28px; text-align: center; }
.dot { display: inline-block; width: 14px; height: 14px; border-radius: 50%; background: #ff8a1f; box-shadow: 0 0 24px #ff8a1f; margin-bottom: 18px; }
h1 { margin: 0 0 12px; font-size: 2rem; }
p { color: #9ca3af; line-height: 1.6; }
code { background: #1a1f27; color: #ffb057; padding: 2px 6px; border-radius: 6px; }
`,
    };
  }
  if (type === 'bot') {
    return {
      'index.js': `// WhatsApp bot stub - deployed with Ntando Deploy.
// Add your bot library (e.g. Baileys) or wire this stub to your WhatsApp API.
const PORT = process.env.PORT || 3000;

console.log('[bot] starting ' + (process.env.APP_NAME || 'whatsapp-bot') + ' (slug: ' + (process.env.APP_SLUG || 'bot') + ')');
console.log('[bot] stub running - no WhatsApp connection configured yet');

// Optional tiny health endpoint so the deploy server can probe it.
require('http').createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ ok: true, bot: process.env.APP_SLUG || 'bot', uptime: process.uptime() }));
}).listen(PORT, '0.0.0.0', () => console.log('[bot] health endpoint on :' + PORT));

const timer = setInterval(() => {
  console.log('[bot] heartbeat ' + new Date().toISOString());
}, 60000);

function shutdown() {
  console.log('[bot] shutting down');
  clearInterval(timer);
  process.exit(0);
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
`,
      'README.txt': `WhatsApp bot stub for ${safeName}.
Edit index.js to connect your bot (e.g. @whiskeysockets/baileys), then redeploy a zip of this folder.
`,
    };
  }
  // node: express-free http server
  return {
    'index.js': `// Minimal Node.js HTTP server (no dependencies) - deployed with Ntando Deploy.
const http = require('http');
const PORT = Number(process.env.PORT) || 3000;

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname === '/env') {
    const body = JSON.stringify({ FOO: process.env.FOO || null, PORT: process.env.PORT || null });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(body);
  }
  res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('hello from ' + (process.env.APP_NAME || 'Ntando Deploy') + '\\n');
});

server.listen(PORT, '0.0.0.0', () => console.log('listening on ' + PORT));
process.on('SIGTERM', () => server.close(() => process.exit(0)));
`,
    'package.json': JSON.stringify({
      name: String(name || 'app').toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '') || 'app',
      version: '1.0.0',
      private: true,
      main: 'index.js',
      scripts: { start: 'node index.js' },
    }, null, 2) + '\n',
  };
}

function writeTemplate(app, template) {
  const dir = path.join(APPS_DIR, app.slug);
  fs.mkdirSync(dir, { recursive: true });
  const files = templateFiles(template === 'blank' ? app.type : template, app.name);
  for (const [rel, content] of Object.entries(files)) {
    const target = path.resolve(dir, rel);
    if (!target.startsWith(path.resolve(dir) + path.sep)) continue;
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  }
}

/* ------------------------------------------------------------------ deploy helpers */
function safeExtractTo(entries, destDir) {
  const files = entries.filter((e) => !e.isDirectory).map((e) => {
    const rel = String(e.name).replace(/\\/g, '/').replace(/^\/+/, '');
    return { rel, data: e.data };
  }).filter((e) => e.rel && !e.rel.split('/').some((s) => s === '..' || s === '.') && !e.rel.includes('\0'));
  if (files.length > 5000) throw Object.assign(new Error('archive has too many files (max 5000)'), { status: 400 });
  let total = 0;
  for (const f of files) total += f.data.length;
  if (total > MAX_ZIP_BYTES) throw Object.assign(new Error('archive contents too large (max 200MB)'), { status: 413 });
  if (!files.length) throw Object.assign(new Error('archive contains no files'), { status: 400 });

  // Strip a single common top-level directory (e.g. zips made from a folder / git archive).
  const firstSegs = new Set(files.map((f) => f.rel.split('/')[0]));
  const allNested = files.every((f) => f.rel.includes('/'));
  const stripRoot = firstSegs.size === 1 && allNested ? Array.from(firstSegs)[0] + '/' : '';

  fs.mkdirSync(destDir, { recursive: true });
  for (const f of files) {
    const rel = stripRoot && f.rel.startsWith(stripRoot) ? f.rel.slice(stripRoot.length) : f.rel;
    if (!rel) continue;
    const target = path.resolve(destDir, rel);
    if (!target.startsWith(path.resolve(destDir) + path.sep)) continue;
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, f.data);
  }
  return files.length;
}

async function replaceAppDir(app, fillFn) {
  const tmp = path.join(APPS_DIR, '.deploy-' + app.id + '-' + crypto.randomBytes(4).toString('hex'));
  const target = path.join(APPS_DIR, app.slug);
  try {
    fs.mkdirSync(tmp, { recursive: true });
    await fillFn(tmp);
    const st = procState(app.id);
    if (app.type !== 'static' && st.child) await stopApp(app, { silent: true });
    fs.rmSync(target, { recursive: true, force: true });
    fs.renameSync(tmp, target);
  } catch (e) {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (x) { /* ignore */ }
    throw e;
  }
}

async function postDeploy(app) {
  if (app.type === 'static') {
    app.status = 'running';
    app.pid = null;
  } else {
    try {
      await startApp(app);
    } catch (e) {
      appLog(app, 'system', `[deploy] deployed but failed to start: ${e.message}`);
    }
  }
  saveApps();
  persistNow();
  try { panel.notifyAppsChanged(); panel.syncNow({ slugs: [app.slug] }).catch(() => {}); } catch (e) { /* ignore */ }
}

async function deployArchive(app, buf) {
  const entries = zip.readArchive(buf);
  await replaceAppDir(app, (tmp) => safeExtractTo(entries, tmp));
  appLog(app, 'system', `[deploy] uploaded archive extracted (${entries.length} entries)`);
  await postDeploy(app);
  return { ok: true, entries: entries.length };
}

function gitAvailable() {
  try {
    const r = spawnSync('git', ['--version'], { encoding: 'utf8', timeout: 5000 });
    return r.status === 0;
  } catch (e) { return false; }
}

function runGit(args, cwd, timeoutMs = 90000) {
  return new Promise((resolve, reject) => {
    let out = '', err = '';
    let child;
    try {
      child = spawn('git', args, { cwd, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
    } catch (e) { return reject(e); }
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch (e) { /* ignore */ }
      reject(new Error('git timed out after ' + Math.round(timeoutMs / 1000) + 's'));
    }, timeoutMs);
    if (timer.unref) timer.unref();
    child.stdout.on('data', (d) => { out += d.toString(); });
    child.stderr.on('data', (d) => { err += d.toString(); });
    child.on('error', (e) => { clearTimeout(timer); reject(new Error('git failed to start: ' + e.message)); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve({ out, err });
      else reject(new Error(`git exited with code ${code}: ${(err || out).trim().slice(-400)}`));
    });
  });
}

async function deployGit(app, url, branch) {
  if (!url || typeof url !== 'string') throw Object.assign(new Error('gitUrl is required'), { status: 400 });
  const cleanUrl = url.trim();
  if (cleanUrl.startsWith('-') || !/^(https?:\/\/|git@|ssh:\/\/|file:\/\/|git:\/\/)/i.test(cleanUrl)) {
    throw Object.assign(new Error('unsupported git URL (use https://, http://, ssh://, git@ or file://)'), { status: 400 });
  }
  let cleanBranch = '';
  if (branch) {
    cleanBranch = String(branch).trim();
    if (!/^[A-Za-z0-9._\/-]+$/.test(cleanBranch) || cleanBranch.startsWith('-')) {
      throw Object.assign(new Error('invalid branch name'), { status: 400 });
    }
  }
  if (!gitAvailable()) throw Object.assign(new Error('git is not installed on this host'), { status: 400 });

  const tmp = path.join(APPS_DIR, '.git-' + app.id + '-' + crypto.randomBytes(4).toString('hex'));
  try {
    const args = ['clone', '--depth', '1'];
    if (cleanBranch) args.push('--branch', cleanBranch);
    args.push('--', cleanUrl, tmp);
    await runGit(args, APPS_DIR);
    const st = procState(app.id);
    if (app.type !== 'static' && st.child) await stopApp(app, { silent: true });
    const target = path.join(APPS_DIR, app.slug);
    fs.rmSync(target, { recursive: true, force: true });
    fs.renameSync(tmp, target);
    fs.rmSync(path.join(target, '.git'), { recursive: true, force: true });
  } catch (e) {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (x) { /* ignore */ }
    throw e;
  }
  appLog(app, 'system', `[deploy] cloned ${cleanUrl}${cleanBranch ? ' (' + cleanBranch + ')' : ''}`);
  await postDeploy(app);
  return { ok: true, source: 'git', url: cleanUrl, branch: cleanBranch || null };
}

/* ------------------------------------------------------------------ create app */
function createApp(body) {
  const type = ['static', 'node', 'bot'].includes(body.type) ? body.type : null;
  const template = body.template ? String(body.template) : null;
  let finalType = type;
  if (!finalType && template) {
    if (template === 'static') finalType = 'static';
    else if (template === 'node') finalType = 'node';
    else if (template === 'bot') finalType = 'bot';
    else finalType = 'static';
  }
  if (!finalType) finalType = 'static';

  const name = String(body.name || '').trim() || (finalType === 'static' ? 'Static Site' : finalType === 'bot' ? 'WhatsApp Bot' : 'Node App');
  let slug;
  if (body.slug) {
    slug = String(body.slug).trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9-]{1,39}$/.test(slug)) throw Object.assign(new Error('slug must be 2-40 chars: lowercase letters, numbers, hyphens'), { status: 400 });
    if (findApp(slug) || fs.existsSync(path.join(APPS_DIR, slug))) throw Object.assign(new Error('slug is already in use'), { status: 409 });
  } else {
    slug = slugify(name);
  }

  let port = null;
  if (finalType !== 'static') {
    if (body.port !== undefined && body.port !== null && body.port !== '') {
      port = Number(body.port);
      if (!Number.isInteger(port) || port < 1 || port > 65535) throw Object.assign(new Error('invalid port'), { status: 400 });
      if (apps.some((a) => a.port === port) || port === PORT) throw Object.assign(new Error('port is already in use'), { status: 409 });
    } else {
      port = allocatePort();
      if (!port) throw Object.assign(new Error('no free ports in PORT_RANGE'), { status: 409 });
    }
  }

  const env = {};
  if (body.env && typeof body.env === 'object' && !Array.isArray(body.env)) {
    for (const [k, v] of Object.entries(body.env)) {
      if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) env[k] = String(v);
    }
  }

  const app = {
    id: 'app_' + crypto.randomBytes(5).toString('hex'),
    name,
    slug,
    type: finalType,
    command: finalType === 'static' ? '' : (String(body.command || '').trim() || 'node index.js'),
    port,
    env,
    autoRestart: body.autoRestart !== undefined ? !!body.autoRestart : finalType !== 'static',
    createdAt: new Date().toISOString(),
    status: 'stopped',
    pid: null,
    lastExit: null,
  };
  writeTemplate(app, template || finalType);
  if (finalType === 'static') app.status = 'running';
  apps.push(app);
  persistNow();
  appLog(app, 'system', `[deploy] created from ${template || finalType} template`);
  return app;
}

/* ------------------------------------------------------------------ static + proxy routing */
const MIME = {
  '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.map': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8', '.md': 'text/plain; charset=utf-8', '.csv': 'text/csv; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.avif': 'image/avif', '.ico': 'image/x-icon',
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.otf': 'font/otf', '.eot': 'application/vnd.ms-fontobject',
  '.pdf': 'application/pdf', '.zip': 'application/zip', '.gz': 'application/gzip', '.tar': 'application/x-tar',
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.ogg': 'audio/ogg', '.mp4': 'video/mp4', '.webm': 'video/webm',
  '.wasm': 'application/wasm', '.webmanifest': 'application/manifest+json',
};

function serveStatic(req, res, app, relPath) {
  const appDir = path.join(APPS_DIR, app.slug);
  const publicDir = path.join(appDir, 'public');
  const base = fs.existsSync(publicDir) && fs.statSync(publicDir).isDirectory() ? publicDir : appDir;
  let decoded;
  try { decoded = decodeURIComponent(relPath || '/'); } catch (e) { return sendError(res, 400, 'bad path'); }
  const rel = decoded.replace(/^\/+/, '');
  const tryFile = (p) => {
    try {
      const st = fs.statSync(p);
      if (st.isFile()) return p;
      if (st.isDirectory()) {
        const idx = path.join(p, 'index.html');
        if (fs.existsSync(idx) && fs.statSync(idx).isFile()) return idx;
      }
    } catch (e) { /* not found */ }
    return null;
  };
  const resolveSafe = (r) => {
    const p = path.resolve(base, r);
    if (p !== base && !p.startsWith(base + path.sep)) return null;
    return p;
  };
  let file = null;
  const direct = resolveSafe(rel);
  if (direct) file = tryFile(direct);
  if (!file) {
    const idx = path.join(base, 'index.html');
    const ext = path.extname(rel);
    if (!ext && fs.existsSync(idx)) file = idx; // SPA fallback for extension-less routes
  }
  if (!file) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('404 - not found');
  }
  let st;
  try { st = fs.statSync(file); } catch (e) { res.writeHead(404); return res.end('not found'); }
  const type = MIME[path.extname(file).toLowerCase()] || 'application/octet-stream';
  res.writeHead(200, {
    'Content-Type': type,
    'Content-Length': st.size,
    'Cache-Control': path.basename(file) === 'index.html' ? 'no-cache' : 'public, max-age=60',
    'X-Content-Type-Options': 'nosniff',
  });
  if (req.method === 'HEAD') return res.end();
  const stream = fs.createReadStream(file);
  stream.on('error', () => { try { res.end(); } catch (e) { /* ignore */ } });
  stream.pipe(res);
}

function proxyHttp(req, res, app, targetPath) {
  if (!app.port) return sendError(res, 502, 'app has no port assigned');
  const headers = { ...req.headers };
  headers.host = req.headers.host || `127.0.0.1:${app.port}`;
  headers['x-forwarded-for'] = (req.headers['x-forwarded-for'] ? req.headers['x-forwarded-for'] + ', ' : '') + (req.socket.remoteAddress || '127.0.0.1');
  headers['x-forwarded-proto'] = req.headers['x-forwarded-proto'] || 'http';
  headers['x-forwarded-host'] = req.headers.host || '';
  headers['x-forwarded-prefix'] = '/apps/' + app.slug;
  delete headers['accept-encoding'];

  const upstream = http.request({
    host: '127.0.0.1',
    port: app.port,
    method: req.method,
    path: targetPath,
    headers,
  }, (upRes) => {
    res.writeHead(upRes.statusCode || 502, upRes.headers);
    upRes.pipe(res);
    upRes.on('error', () => { try { res.destroy(); } catch (e) { /* ignore */ } });
  });
  upstream.on('error', (e) => {
    if (!res.headersSent) {
      res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('502 bad gateway: app is not responding (' + e.message + ')');
    } else {
      try { res.end(); } catch (x) { /* ignore */ }
    }
  });
  req.on('aborted', () => { try { upstream.destroy(); } catch (e) { /* ignore */ } });
  res.on('close', () => { if (!res.writableEnded) { try { upstream.destroy(); } catch (e) { /* ignore */ } } });
  req.pipe(upstream);
}

function matchAppRequest(req) {
  const rawUrl = req.url || '/';
  const qIndex = rawUrl.indexOf('?');
  const pathname = qIndex >= 0 ? rawUrl.slice(0, qIndex) : rawUrl;
  const search = qIndex >= 0 ? rawUrl.slice(qIndex) : '';

  // 1. Subdomain routing: <slug>.<DEPLOY_DOMAIN>
  if (DEPLOY_DOMAIN) {
    const host = String(req.headers.host || '').toLowerCase().split(':')[0];
    const suffix = '.' + DEPLOY_DOMAIN;
    if (host.endsWith(suffix)) {
      const sub = host.slice(0, -suffix.length);
      if (sub && !sub.includes('.')) {
        const app = apps.find((a) => a.slug === sub);
        if (app) return { app, targetPath: (pathname || '/') + search, subdomain: true };
      }
    }
  }

  // 2. /apps/<slug>/...
  const m = pathname.match(/^\/apps\/([^\/]+)(\/.*)?$/);
  if (!m) return null;
  const slug = decodeURIComponent(m[1]);
  const app = apps.find((a) => a.slug === slug);
  if (!app) return { app: null, slug };
  let rest = m[2] || '/';
  if (!rest.startsWith('/')) rest = '/' + rest;
  return { app, targetPath: rest + search, slug };
}

/** Serve an app at the site root (ROOT_APP): static served directly, node/bot reverse-proxied with the path untouched. */
function serveRootApp(req, res, app, targetPath) {
  if (app.type === 'static') {
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405, { Allow: 'GET, HEAD' }); return res.end('method not allowed'); }
    serveStatic(req, res, app, String(targetPath).split('?')[0] || '/');
    return;
  }
  if (app.status !== 'running' && !(procs.get(app.id) && procs.get(app.id).child)) {
    res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('502 - app is not running (status: ' + app.status + ')');
    return;
  }
  proxyHttp(req, res, app, targetPath);
}

function handleAppRequest(req, res) {
  const match = matchAppRequest(req);
  if (!match) return false;
  if (!match.app) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('404 - app not found'); return true; }
  const app = match.app;
  if (app.type === 'static') {
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405, { Allow: 'GET, HEAD' }); return res.end('method not allowed'); }
    // /apps/<slug> without trailing slash -> redirect so relative links work
    if (!match.subdomain && !match.targetPath.startsWith('/?')) {
      const rawPath = (req.url || '').split('?')[0];
      if (rawPath === '/apps/' + app.slug) {
        res.writeHead(302, { Location: '/apps/' + app.slug + '/' + (req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : '') });
        return res.end();
      }
    }
    const rel = match.targetPath.split('?')[0] || '/';
    serveStatic(req, res, app, rel);
    return true;
  }
  // node/bot app -> reverse proxy
  if (app.status !== 'running' && !(procs.get(app.id) && procs.get(app.id).child)) {
    res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('502 - app is not running (status: ' + app.status + ')');
    return true;
  }
  proxyHttp(req, res, app, match.targetPath);
  return true;
}

/* ------------------------------------------------------------------ API handlers */
const storageSyncState = { running: false };

async function handleApi(req, res, url) {
  // With a root app active the API lives under /_deploy/api/*; strip the prefix here.
  const rawPathname = url.pathname;
  const pathname = (rawPathname === '/_deploy' || rawPathname.startsWith('/_deploy/'))
    ? (rawPathname.slice('/_deploy'.length) || '/')
    : rawPathname;
  const method = req.method || 'GET';

  // --- public endpoints
  if (pathname === '/api/health' && method === 'GET') return sendJson(res, 200, { ok: true, service: 'ntando-deploy', uptime: process.uptime() });
  if (pathname === '/api/login' && method === 'POST') {
    const ip = (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress || 'unknown';
    const rec = loginFailures.get(ip);
    if (rec && rec.until && rec.until > now()) {
      return sendError(res, 429, 'too many failed attempts - try again in ' + Math.ceil((rec.until - now()) / 1000) + 's');
    }
    let body;
    try { body = await readJson(req); } catch (e) { return sendError(res, e.status || 400, e.message); }
    const pw = String(body.password || body.token || '');
    if (!checkPassword(pw)) {
      const fails = (rec && rec.fails ? rec.fails : 0) + 1;
      const until = fails >= 5 ? now() + 30000 : 0;
      loginFailures.set(ip, { fails: fails >= 5 ? 0 : fails, until });
      return sendError(res, 401, 'invalid password');
    }
    loginFailures.delete(ip);
    res.setHeader('Set-Cookie', makeSessionCookie(req, SESSION_TTL_MS / 1000));
    return sendJson(res, 200, { ok: true });
  }
  if (pathname === '/api/logout' && method === 'POST') {
    res.setHeader('Set-Cookie', `${COOKIE_NAME}=; HttpOnly; SameSite=Lax; Path=${cookiePath()}; Max-Age=0`);
    return sendJson(res, 200, { ok: true });
  }

  // --- everything else requires auth
  if (!isAuthed(req)) return sendError(res, 401, 'authentication required');

  if (pathname === '/api/me' && method === 'GET') return sendJson(res, 200, { ok: true, authed: true, domain: DEPLOY_DOMAIN || null, rootApp: rootAppSlug() || null, rootAppActive: !!rootAppEntry(), base: deployBase() });
  if (pathname === '/api/settings' && method === 'GET') {
    return sendJson(res, 200, {
      rootApp: rootAppSlug(),
      storedRootApp: settings.rootApp || '',
      envRootApp: ROOT_APP_ENV || '',
      active: !!rootAppEntry(),
      base: deployBase(),
    });
  }
  if (pathname === '/api/settings' && method === 'PUT') {
    let body;
    try { body = await readJson(req); } catch (e) { return sendError(res, e.status || 400, e.message); }
    const v = String(body.rootApp == null ? '' : body.rootApp).trim().toLowerCase();
    if (v && !/^[a-z0-9][a-z0-9-]{1,39}$/.test(v)) return sendError(res, 400, 'rootApp must be an app slug (lowercase letters, numbers, hyphens) or empty');
    settings.rootApp = v;
    saveSettings();
    return sendJson(res, 200, { ok: true, rootApp: rootAppSlug(), storedRootApp: settings.rootApp, envRootApp: ROOT_APP_ENV || '', active: !!rootAppEntry(), base: deployBase() });
  }
  if (pathname === '/api/apps' && method === 'GET') return sendJson(res, 200, { apps: apps.map(publicApp), portRange: PORT_RANGE });
  if (pathname === '/api/apps' && method === 'POST') {
    let body;
    try { body = await readJson(req); } catch (e) { return sendError(res, e.status || 400, e.message); }
    let app;
    try { app = createApp(body); } catch (e) { return sendError(res, e.status || 400, e.message); }
    if (app.type !== 'static') {
      try { await startApp(app); } catch (e) {
        appLog(app, 'system', `[deploy] created but failed to start: ${e.message}`);
      }
    }
    persistNow();
    try { panel.notifyAppsChanged(); panel.syncNow({ slugs: [app.slug] }).catch(() => {}); } catch (e) { /* ignore */ }
    return sendJson(res, 201, { app: publicApp(app) });
  }

  const appMatch = pathname.match(/^\/api\/apps\/([^\/]+)(\/.*)?$/);
  if (appMatch) {
    const idOrSlug = decodeURIComponent(appMatch[1]);
    const rest = appMatch[2] || '';
    const app = findApp(idOrSlug);
    if (!app) return sendError(res, 404, 'app not found');

    if (rest === '' && method === 'GET') return sendJson(res, 200, { app: publicApp(app) });
    if (rest === '' && method === 'PATCH') {
      let body;
      try { body = await readJson(req); } catch (e) { return sendError(res, e.status || 400, e.message); }
      if (body.name !== undefined) app.name = String(body.name).trim().slice(0, 80) || app.name;
      if (body.command !== undefined && app.type !== 'static') app.command = String(body.command).trim() || app.command;
      if (body.autoRestart !== undefined) app.autoRestart = !!body.autoRestart;
      if (body.env !== undefined && body.env && typeof body.env === 'object' && !Array.isArray(body.env)) {
        const env = {};
        for (const [k, v] of Object.entries(body.env)) if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) env[k] = String(v);
        app.env = env;
      }
      saveApps();
      return sendJson(res, 200, { app: publicApp(app) });
    }
    if (rest === '' && method === 'DELETE') {
      if (app.type !== 'static') { try { await stopApp(app, { silent: true }); } catch (e) { /* ignore */ } }
      const st = procState(app.id);
      if (st.restartTimer) { clearTimeout(st.restartTimer); st.restartTimer = null; }
      apps = apps.filter((a) => a.id !== app.id);
      logRings.delete(app.id);
      logSubs.delete(app.id);
      logPartial.delete(app.id);
      procs.delete(app.id);
      try { fs.rmSync(path.join(APPS_DIR, app.slug), { recursive: true, force: true }); } catch (e) { /* ignore */ }
      persistNow();
      try { panel.notifyAppsChanged(); panel.syncNow().catch(() => {}); } catch (e) { /* ignore */ }
      return sendJson(res, 200, { ok: true, deleted: app.id });
    }
    if (rest === '/env' && (method === 'PUT' || method === 'POST' || method === 'PATCH')) {
      let body;
      try { body = await readJson(req); } catch (e) { return sendError(res, e.status || 400, e.message); }
      const raw = body.env && typeof body.env === 'object' && !Array.isArray(body.env) ? body.env : null;
      if (!raw) return sendError(res, 400, 'env object is required');
      const env = {};
      for (const [k, v] of Object.entries(raw)) {
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) return sendError(res, 400, 'invalid env key: ' + k);
        env[k] = v == null ? '' : String(v);
      }
      app.env = env;
      saveApps();
      return sendJson(res, 200, { ok: true, app: publicApp(app) });
    }
    if (rest === '/start' && method === 'POST') {
      try {
        const r = await startApp(app);
        return sendJson(res, 200, { ok: true, status: app.status, pid: app.pid, ...r });
      } catch (e) { return sendError(res, e.status || 500, e.message); }
    }
    if (rest === '/stop' && method === 'POST') {
      try {
        const r = await stopApp(app);
        try { panel.notifyAppsChanged(); panel.syncNow({ slugs: [app.slug] }).catch(() => {}); } catch (e) { /* ignore */ }
        return sendJson(res, 200, { ok: true, status: app.status, pid: app.pid, ...r });
      } catch (e) { return sendError(res, e.status || 500, e.message); }
    }
    if (rest === '/restart' && method === 'POST') {
      try {
        const r = await restartApp(app);
        return sendJson(res, 200, { ok: true, status: app.status, pid: app.pid, ...r });
      } catch (e) { return sendError(res, e.status || 500, e.message); }
    }
    if (rest === '/deploy' && method === 'POST') {
      const ctype = String(req.headers['content-type'] || '').toLowerCase();
      if (ctype.includes('application/json')) {
        let body;
        try { body = await readJson(req); } catch (e) { return sendError(res, e.status || 400, e.message); }
        if (body.gitUrl || body.url) {
          try {
            const r = await deployGit(app, body.gitUrl || body.url, body.branch);
            return sendJson(res, 200, { ok: true, app: publicApp(app), ...r });
          } catch (e) { return sendError(res, e.status || 400, e.message); }
        }
        return sendError(res, 400, 'JSON deploy requires gitUrl (or send a raw zip/tar.gz body)');
      }
      let buf;
      try { buf = await readBody(req, MAX_ZIP_BYTES); } catch (e) { return sendError(res, e.status || 400, e.message); }
      if (!buf.length) return sendError(res, 400, 'empty upload');
      try {
        const r = await deployArchive(app, buf);
        return sendJson(res, 200, { ok: true, app: publicApp(app), ...r });
      } catch (e) { return sendError(res, e.status || 400, e.message); }
    }
    if (rest === '/deploy/git' && method === 'POST') {
      let body;
      try { body = await readJson(req); } catch (e) { return sendError(res, e.status || 400, e.message); }
      try {
        const r = await deployGit(app, body.gitUrl || body.url, body.branch);
        return sendJson(res, 200, { ok: true, app: publicApp(app), ...r });
      } catch (e) { return sendError(res, e.status || 400, e.message); }
    }
    if (rest === '/logs' && method === 'GET') {
      const lines = getLogs(app.id, url.searchParams.get('lines'));
      return sendJson(res, 200, { app: app.id, lines, raw: lines.map((l) => `[${new Date(l.t).toISOString()}] [${l.s}] ${l.m}`).join('\n') });
    }
    if (rest === '/logs/stream' && method === 'GET') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      res.write(': connected\n\n');
      const initial = getLogs(app.id, 100);
      for (const entry of initial) res.write(`event: log\ndata: ${JSON.stringify(entry)}\n\n`);
      let subs = logSubs.get(app.id);
      if (!subs) { subs = new Set(); logSubs.set(app.id, subs); }
      subs.add(res);
      const ping = setInterval(() => { try { res.write(': ping\n\n'); } catch (e) { /* ignore */ } }, 15000);
      if (ping.unref) ping.unref();
      const cleanup = () => {
        clearInterval(ping);
        const set = logSubs.get(app.id);
        if (set) set.delete(res);
      };
      req.on('close', cleanup);
      res.on('close', cleanup);
      return;
    }
    return sendError(res, 404, 'unknown app endpoint');
  }

  if (pathname === '/api/storage/status' && method === 'GET') {
    return sendJson(res, 200, { ...panel.status(), syncing: storageSyncState.running });
  }
  if (pathname === '/api/storage/sync' && method === 'POST') {
    if (!panel.enabled()) return sendJson(res, 200, { ok: true, enabled: false, message: 'panel storage is not configured' });
    if (storageSyncState.running) return sendJson(res, 409, { error: 'sync already in progress' });
    storageSyncState.running = true;
    try {
      const r = await panel.syncNow({ force: true });
      return sendJson(res, 200, { ok: true, ...r, status: panel.status() });
    } catch (e) {
      return sendJson(res, 502, { ok: false, error: e.message, status: panel.status() });
    } finally {
      storageSyncState.running = false;
    }
  }

  return sendError(res, 404, 'not found');
}

/* ------------------------------------------------------------------ dashboard UI */
function renderUI(authed) {
  const BASE = deployBase();
  const loginView = `
  <section id="login-view" class="login-wrap">
    <form id="login-form" class="card login-card">
      <div class="brand"><span class="brand-dot"></span><span>Ntando <b>Deploy</b></span></div>
      <p class="muted">Sign in to manage apps, deploys and logs.</p>
      <label for="login-password">Admin password</label>
      <input id="login-password" name="password" type="password" autocomplete="current-password" placeholder="ADMIN_PASSWORD" required>
      <button type="submit" class="btn primary" id="login-btn">Sign in</button>
      <div id="login-error" class="error" role="alert"></div>
    </form>
  </section>`;

  const dashView = `
  <div id="dash-view">
    <header class="topbar">
      <div class="brand"><span class="brand-dot"></span><span>Ntando <b>Deploy</b></span></div>
      <div class="top-actions">
        <span id="storage-pill" class="pill grey" title="Panel storage">storage: ...</span>
        <button class="btn ghost" id="refresh-btn" title="Refresh">Refresh</button>
        <button class="btn ghost" id="logout-btn">Logout</button>
      </div>
    </header>

    <main class="layout">
      <section class="card storage-card">
        <div class="row between">
          <div>
            <h2>Panel storage</h2>
            <div id="storage-info" class="muted small">Checking...</div>
          </div>
          <button class="btn" id="sync-btn">Sync now</button>
        </div>
        <div id="storage-msg" class="muted small"></div>
      </section>

      <section class="card">
        <div class="row between wrap">
          <div>
            <h2>Root app</h2>
            <div id="rootapp-info" class="muted small">Serve one app at the site root (/); the dashboard moves to /_deploy. Leave empty for the dashboard at /.</div>
          </div>
        </div>
        <div class="row gap">
          <input id="rootapp-input" placeholder="app slug (e.g. ladybug-cloud) - empty disables">
          <button class="btn primary" id="btn-save-rootapp" type="button">Save</button>
        </div>
        <div id="rootapp-msg" class="muted small"></div>
      </section>

      <section class="card">
        <h2>New app</h2>
        <form id="create-form" class="form-grid">
          <div class="field">
            <label for="new-name">Name</label>
            <input id="new-name" placeholder="My Site" required>
          </div>
          <div class="field">
            <label for="new-type">Type</label>
            <select id="new-type">
              <option value="static">static</option>
              <option value="node">node</option>
              <option value="bot">bot</option>
            </select>
          </div>
          <div class="field">
            <label for="new-template">Starter template</label>
            <select id="new-template">
              <option value="static">Static site</option>
              <option value="node">Node HTTP server</option>
              <option value="bot">WhatsApp bot stub</option>
              <option value="blank">Blank</option>
            </select>
          </div>
          <div class="field">
            <label for="new-command">Command (node/bot)</label>
            <input id="new-command" placeholder="node index.js">
          </div>
          <div class="field checkbox-field">
            <label><input id="new-autorestart" type="checkbox" checked> Auto restart on crash</label>
          </div>
          <div class="field submit-field">
            <button class="btn primary" type="submit">Create app</button>
          </div>
        </form>
        <div id="create-error" class="error"></div>
      </section>

      <section class="card">
        <div class="row between">
          <h2>Apps</h2>
          <span id="app-count" class="muted small"></span>
        </div>
        <div id="app-list" class="app-list"><div class="muted">Loading...</div></div>
      </section>

      <section class="card" id="detail-card" hidden>
        <div class="row between wrap">
          <div>
            <h2 id="detail-title">App</h2>
            <div id="detail-meta" class="muted small"></div>
          </div>
          <div class="btn-row" id="detail-actions">
            <button class="btn" id="btn-start">Start</button>
            <button class="btn" id="btn-stop">Stop</button>
            <button class="btn" id="btn-restart">Restart</button>
            <a class="btn" id="btn-open" target="_blank" rel="noopener">Open</a>
            <button class="btn danger" id="btn-delete">Delete</button>
          </div>
        </div>

        <div class="detail-grid">
          <div>
            <h3>Deploy</h3>
            <div class="deploy-box">
              <label for="zip-file">Upload zip / tar.gz</label>
              <div class="row gap">
                <input id="zip-file" type="file" accept=".zip,.gz,.tgz,.tar.gz">
                <button class="btn primary" id="btn-zip-deploy">Deploy zip</button>
              </div>
              <div class="muted small">Files are extracted into apps/&lt;slug&gt; (a single top-level folder is stripped).</div>
            </div>
            <div class="deploy-box">
              <label for="git-url">Deploy from Git URL</label>
              <input id="git-url" placeholder="https://github.com/user/repo.git">
              <div class="row gap">
                <input id="git-branch" placeholder="branch (optional)">
                <button class="btn" id="btn-git-deploy">Clone &amp; deploy</button>
              </div>
            </div>
            <div id="deploy-msg" class="muted small"></div>
          </div>

          <div>
            <h3>Environment</h3>
            <textarea id="env-editor" rows="6" spellcheck="false" placeholder="KEY=VALUE&#10;ANOTHER=value"></textarea>
            <div class="row gap">
              <button class="btn primary" id="btn-save-env">Save env</button>
              <span id="env-msg" class="muted small"></span>
            </div>
          </div>
        </div>

        <div class="logs-head">
          <h3>Logs</h3>
          <div class="row gap">
            <span id="log-live" class="pill grey">live: off</span>
            <button class="btn ghost small-btn" id="btn-clear-logs">Clear view</button>
          </div>
        </div>
        <pre id="log-view" class="logs"></pre>
      </section>
    </main>
  </div>`;

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Ntando Deploy</title>
<style>
:root { --bg: #0b0d10; --panel: #14181e; --panel2: #1a1f27; --border: #252c37; --text: #f3f4f6; --muted: #9ca3af; --accent: #ff8a1f; --accent2: #f59e0b; --danger: #ef4444; --green: #22c55e; --red: #ef4444; --grey: #6b7280; }
* { box-sizing: border-box; }
html, body { margin: 0; padding: 0; background: var(--bg); color: var(--text); font-family: system-ui, -apple-system, Segoe UI, Roboto, Helvetica, Arial, sans-serif; font-size: 15px; }
h1, h2, h3 { margin: 0 0 10px; font-weight: 650; }
h2 { font-size: 1.05rem; }
h3 { font-size: .92rem; color: #e5e7eb; margin-top: 14px; }
a { color: var(--accent); }
.muted { color: var(--muted); }
.small { font-size: .82rem; }
.error { color: #fca5a5; font-size: .85rem; min-height: 1.1em; margin-top: 8px; }
.brand { display: flex; align-items: center; gap: 10px; font-size: 1.15rem; letter-spacing: .2px; }
.brand b { color: var(--accent); font-weight: 750; }
.brand-dot { width: 12px; height: 12px; border-radius: 50%; background: linear-gradient(135deg, var(--accent), var(--accent2)); box-shadow: 0 0 18px rgba(255,138,31,.8); display: inline-block; }
.card { background: var(--panel); border: 1px solid var(--border); border-radius: 14px; padding: 18px; margin-bottom: 16px; }
.btn { background: var(--panel2); color: var(--text); border: 1px solid var(--border); border-radius: 9px; padding: 8px 14px; font-size: .86rem; cursor: pointer; text-decoration: none; display: inline-flex; align-items: center; justify-content: center; gap: 6px; transition: border-color .15s, background .15s; white-space: nowrap; }
.btn:hover { border-color: var(--accent); background: #202631; }
.btn.primary { background: linear-gradient(135deg, var(--accent), var(--accent2)); color: #1a1206; border-color: transparent; font-weight: 700; }
.btn.primary:hover { filter: brightness(1.08); }
.btn.danger { border-color: rgba(239,68,68,.5); color: #fca5a5; }
.btn.danger:hover { background: rgba(239,68,68,.15); border-color: var(--danger); }
.btn.ghost { background: transparent; }
.btn.small-btn { padding: 5px 10px; font-size: .78rem; }
.btn:disabled { opacity: .5; cursor: not-allowed; }
input, select, textarea { width: 100%; background: #0e1116; border: 1px solid var(--border); border-radius: 9px; color: var(--text); padding: 9px 11px; font-size: .9rem; font-family: inherit; outline: none; }
input:focus, select:focus, textarea:focus { border-color: var(--accent); }
textarea { resize: vertical; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: .82rem; }
label { display: block; font-size: .8rem; color: var(--muted); margin-bottom: 5px; }
.row { display: flex; align-items: center; }
.row.between { justify-content: space-between; }
.row.wrap { flex-wrap: wrap; gap: 10px; }
.row.gap { gap: 8px; margin-top: 8px; }
.row.gap > input { flex: 1; min-width: 0; }
.pill { display: inline-block; padding: 3px 9px; border-radius: 999px; font-size: .74rem; font-weight: 650; letter-spacing: .2px; }
.pill.green { background: rgba(34,197,94,.15); color: #86efac; }
.pill.grey { background: rgba(107,114,128,.18); color: #cbd5e1; }
.pill.red { background: rgba(239,68,68,.16); color: #fca5a5; }
.pill.amber { background: rgba(245,158,11,.16); color: #fcd34d; }
.pill.orange { background: rgba(255,138,31,.16); color: #ffb057; }
.login-wrap { min-height: 100vh; display: grid; place-items: center; padding: 20px; }
.login-card { width: 100%; max-width: 380px; }
.login-card .brand { margin-bottom: 8px; font-size: 1.35rem; }
.login-card label { margin-top: 16px; }
.login-card button { width: 100%; margin-top: 14px; padding: 11px; }
.topbar { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 14px 20px; border-bottom: 1px solid var(--border); background: rgba(11,13,16,.92); position: sticky; top: 0; z-index: 10; backdrop-filter: blur(8px); flex-wrap: wrap; }
.top-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.layout { max-width: 1080px; margin: 0 auto; padding: 18px 16px 60px; }
.form-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 12px; align-items: end; }
.checkbox-field label { display: flex; align-items: center; gap: 8px; color: var(--text); font-size: .86rem; margin: 0; padding-bottom: 9px; }
.checkbox-field input { width: auto; }
.submit-field { display: flex; justify-content: flex-end; }
.submit-field .btn { width: 100%; padding: 10px; }
.app-list { display: flex; flex-direction: column; gap: 10px; }
.app-row { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 12px 14px; background: var(--panel2); border: 1px solid var(--border); border-radius: 11px; cursor: pointer; flex-wrap: wrap; }
.app-row:hover, .app-row.active { border-color: var(--accent); }
.app-main { min-width: 0; }
.app-name { font-weight: 650; display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.app-sub { color: var(--muted); font-size: .78rem; margin-top: 3px; word-break: break-all; }
.app-actions { display: flex; gap: 6px; align-items: center; flex-wrap: wrap; }
.detail-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 18px; margin-top: 6px; }
.deploy-box { background: var(--panel2); border: 1px solid var(--border); border-radius: 11px; padding: 12px; margin-bottom: 10px; }
.logs-head { display: flex; align-items: center; justify-content: space-between; margin-top: 16px; }
.logs-head h3 { margin: 0; }
.logs { background: #07090c; border: 1px solid var(--border); border-radius: 11px; padding: 12px; height: 280px; overflow: auto; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: .78rem; line-height: 1.45; white-space: pre-wrap; word-break: break-word; margin: 8px 0 0; }
.log-stdout { color: #d1d5db; }
.log-stderr { color: #fca5a5; }
.log-system { color: #fbbf24; }
@media (max-width: 760px) {
  .form-grid { grid-template-columns: 1fr; }
  .detail-grid { grid-template-columns: 1fr; }
  .topbar { padding: 12px 14px; }
  .layout { padding: 12px 10px 50px; }
  .card { padding: 14px; border-radius: 12px; }
  .app-actions { width: 100%; }
  .btn { padding: 9px 12px; }
}
</style>
</head>
<body>
${authed ? dashView : loginView}
<script>
(function () {
  var AUTHED = ${authed ? 'true' : 'false'};
  var BASE = ${JSON.stringify(BASE)};
  function $(id) { return document.getElementById(id); }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function api(path, opts) {
    opts = opts || {};
    opts.credentials = 'same-origin';
    if (opts.body && typeof opts.body === 'string') opts.headers = Object.assign({ 'Content-Type': 'application/json' }, opts.headers || {});
    return fetch(BASE + path, opts).then(function (r) {
      return r.text().then(function (t) {
        var data = null;
        try { data = t ? JSON.parse(t) : null; } catch (e) { data = null; }
        if (!r.ok) {
          if (r.status === 401 && AUTHED) { location.reload(); }
          throw new Error((data && data.error) || ('request failed: ' + r.status));
        }
        return data;
      });
    });
  }

  if (!AUTHED) {
    $('login-form').addEventListener('submit', function (ev) {
      ev.preventDefault();
      $('login-error').textContent = '';
      $('login-btn').disabled = true;
      api('/api/login', { method: 'POST', body: JSON.stringify({ password: $('login-password').value }) })
        .then(function () { location.reload(); })
        .catch(function (e) { $('login-error').textContent = e.message; $('login-btn').disabled = false; });
    });
    return;
  }

  var state = { apps: [], selectedId: null, logs: [], es: null, logAppId: null, pollTimer: null };

  function statusClass(s) {
    if (s === 'running') return 'green';
    if (s === 'crashed' || s === 'error') return 'red';
    if (s === 'starting' || s === 'stopping' || s === 'deploying') return 'amber';
    return 'grey';
  }

  function fmtTime(ts) {
    if (!ts) return '-';
    try { return new Date(ts).toLocaleString(); } catch (e) { return String(ts); }
  }

  function renderStorage(st) {
    var pill = $('storage-pill');
    if (!st.enabled) {
      pill.className = 'pill grey';
      pill.textContent = 'storage: off';
      $('storage-info').textContent = 'Panel storage is not configured (set PANEL_URL, PANEL_API_KEY, PANEL_SERVER_ID). Local disk is primary.';
      $('sync-btn').disabled = true;
      return;
    }
    pill.className = 'pill ' + (st.ready ? 'green' : 'amber');
    pill.textContent = 'storage: ' + (st.ready ? 'synced' : 'connecting');
    $('sync-btn').disabled = false;
    var bits = [];
    bits.push('dir ' + st.dir);
    bits.push('daemon ' + st.daemon);
    bits.push('last push ' + (st.lastPushAt ? fmtTime(st.lastPushAt) : 'never'));
    bits.push('last restore ' + (st.lastRestoreAt ? fmtTime(st.lastRestoreAt) : 'never'));
    if (st.restored) bits.push('restored ' + st.restored.apps + ' app(s), ' + st.restored.appDirs + ' dir(s)');
    if (st.lastError) bits.push('error: ' + st.lastError + ' (attempts ' + st.attempts + ')');
    $('storage-info').textContent = bits.join(' | ');
  }

  function loadStorage() {
    return api('/api/storage/status').then(renderStorage).catch(function (e) {
      $('storage-info').textContent = e.message;
    });
  }

  function renderApps() {
    var list = $('app-list');
    $('app-count').textContent = state.apps.length + ' app' + (state.apps.length === 1 ? '' : 's');
    if (!state.apps.length) {
      list.innerHTML = '<div class="muted">No apps yet. Create one above.</div>';
      return;
    }
    list.innerHTML = state.apps.map(function (a) {
      var pillCls = statusClass(a.status);
      var active = a.id === state.selectedId ? ' active' : '';
      var sub = a.type + ' | ' + (a.type === 'static' ? 'served directly' : ('port ' + (a.port || '-') + ' | ' + esc(a.command))) + ' | /apps/' + esc(a.slug) + '/';
      return '<div class="app-row' + active + '" data-id="' + esc(a.id) + '">' +
        '<div class="app-main">' +
          '<div class="app-name">' + esc(a.name) + ' <span class="pill orange">' + esc(a.type) + '</span> <span class="pill ' + pillCls + '">' + esc(a.status) + '</span></div>' +
          '<div class="app-sub">' + sub + '</div>' +
        '</div>' +
        '<div class="app-actions">' +
          (a.type === 'static' ? '' : '<button class="btn small-btn" data-act="start" data-id="' + esc(a.id) + '">Start</button>' +
            '<button class="btn small-btn" data-act="stop" data-id="' + esc(a.id) + '">Stop</button>' +
            '<button class="btn small-btn" data-act="restart" data-id="' + esc(a.id) + '">Restart</button>') +
          '<a class="btn small-btn" href="/apps/' + encodeURIComponent(a.slug) + '/" target="_blank" rel="noopener">Open</a>' +
          '<button class="btn small-btn" data-act="select" data-id="' + esc(a.id) + '">Panel</button>' +
        '</div>' +
      '</div>';
    }).join('');
  }

  function loadApps() {
    return api('/api/apps').then(function (d) {
      state.apps = d.apps || [];
      if (state.selectedId && !state.apps.some(function (a) { return a.id === state.selectedId; })) {
        state.selectedId = null;
      }
      renderApps();
      renderDetail();
    });
  }

  function selectedApp() {
    return state.apps.filter(function (a) { return a.id === state.selectedId; })[0] || null;
  }

  function renderDetail() {
    var app = selectedApp();
    var card = $('detail-card');
    if (!app) { card.hidden = true; closeStream(); return; }
    card.hidden = false;
    $('detail-title').textContent = app.name;
    var meta = [app.type, 'slug: ' + app.slug, 'id: ' + app.id];
    if (app.type !== 'static') { meta.push('port: ' + (app.port || '-')); meta.push('pid: ' + (app.pid || '-')); meta.push('command: ' + app.command); }
    meta.push('autoRestart: ' + (app.autoRestart ? 'on' : 'off'));
    if (app.lastExit) meta.push('last exit: code ' + app.lastExit.code + ' signal ' + (app.lastExit.signal || 'none'));
    $('detail-meta').textContent = meta.join(' | ');
    $('btn-open').href = '/apps/' + encodeURIComponent(app.slug) + '/';
    $('btn-start').style.display = app.type === 'static' ? 'none' : '';
    $('btn-stop').style.display = app.type === 'static' ? 'none' : '';
    $('btn-restart').style.display = app.type === 'static' ? 'none' : '';
    if (document.activeElement !== $('env-editor')) {
      $('env-editor').value = Object.keys(app.env || {}).map(function (k) { return k + '=' + app.env[k]; }).join('\\n');
    }
    if (state.logAppId !== app.id) {
      state.logAppId = app.id;
      state.logs = [];
      $('log-view').innerHTML = '';
      loadLogs(app.id);
      openStream(app.id);
    }
  }

  function appendLogs(entries) {
    var view = $('log-view');
    var atBottom = view.scrollTop + view.clientHeight >= view.scrollHeight - 30;
    entries.forEach(function (e) {
      var cls = e.s === 'stderr' ? 'log-stderr' : (e.s === 'system' ? 'log-system' : 'log-stdout');
      var line = document.createElement('span');
      line.className = cls;
      line.textContent = '[' + new Date(e.t).toLocaleTimeString() + '] [' + e.s + '] ' + e.m + '\\n';
      view.appendChild(line);
    });
    if (atBottom) view.scrollTop = view.scrollHeight;
  }

  function loadLogs(appId) {
    return api('/api/apps/' + encodeURIComponent(appId) + '/logs?lines=200').then(function (d) {
      if (state.logAppId !== appId) return;
      state.logs = d.lines || [];
      $('log-view').innerHTML = '';
      appendLogs(state.logs);
    }).catch(function () {});
  }

  function closeStream() {
    if (state.es) { try { state.es.close(); } catch (e) {} state.es = null; }
    $('log-live').className = 'pill grey';
    $('log-live').textContent = 'live: off';
  }

  function openStream(appId) {
    closeStream();
    if (!window.EventSource) return;
    try {
      var es = new EventSource(BASE + '/api/apps/' + encodeURIComponent(appId) + '/logs/stream');
      state.es = es;
      es.addEventListener('log', function (ev) {
        if (state.logAppId !== appId) return;
        try { appendLogs([JSON.parse(ev.data)]); } catch (e) {}
      });
      es.onopen = function () { $('log-live').className = 'pill green'; $('log-live').textContent = 'live: on'; };
      es.onerror = function () { $('log-live').className = 'pill amber'; $('log-live').textContent = 'live: reconnecting'; };
    } catch (e) { /* ignore */ }
  }

  function selectApp(id) {
    state.selectedId = id;
    state.logAppId = null;
    renderApps();
    renderDetail();
    $('detail-card').scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  function appAction(id, act) {
    return api('/api/apps/' + encodeURIComponent(id) + '/' + act, { method: 'POST' }).then(function () {
      return loadApps();
    }).catch(function (e) { alert(e.message); });
  }

  $('app-list').addEventListener('click', function (ev) {
    var btn = ev.target.closest('button[data-act]');
    if (btn) {
      ev.stopPropagation();
      var id = btn.getAttribute('data-id'), act = btn.getAttribute('data-act');
      if (act === 'select') selectApp(id);
      else appAction(id, act);
      return;
    }
    var row = ev.target.closest('.app-row');
    if (row) selectApp(row.getAttribute('data-id'));
  });

  $('create-form').addEventListener('submit', function (ev) {
    ev.preventDefault();
    $('create-error').textContent = '';
    var body = {
      name: $('new-name').value.trim(),
      type: $('new-type').value,
      template: $('new-template').value,
      command: $('new-command').value.trim() || undefined,
      autoRestart: $('new-autorestart').checked
    };
    api('/api/apps', { method: 'POST', body: JSON.stringify(body) }).then(function (d) {
      $('create-form').reset();
      $('new-autorestart').checked = true;
      return loadApps().then(function () { selectApp(d.app.id); loadStorage(); });
    }).catch(function (e) { $('create-error').textContent = e.message; });
  });

  $('refresh-btn').addEventListener('click', function () { loadApps(); loadStorage(); });
  $('logout-btn').addEventListener('click', function () {
    api('/api/logout', { method: 'POST' }).then(function () { location.reload(); }).catch(function () { location.reload(); });
  });
  $('sync-btn').addEventListener('click', function () {
    $('sync-btn').disabled = true;
    $('storage-msg').textContent = 'Syncing to panel storage...';
    api('/api/storage/sync', { method: 'POST' }).then(function (d) {
      $('storage-msg').textContent = d.enabled === false ? 'Panel storage is not configured.' : ('Synced. Pushed: ' + ((d.pushed && d.pushed.join(', ')) || 'nothing changed'));
      return loadStorage();
    }).catch(function (e) { $('storage-msg').textContent = 'Sync failed: ' + e.message; })
      .then(function () { $('sync-btn').disabled = false; });
  });

  $('btn-start').addEventListener('click', function () { var a = selectedApp(); if (a) appAction(a.id, 'start'); });
  $('btn-stop').addEventListener('click', function () { var a = selectedApp(); if (a) appAction(a.id, 'stop').then(loadStorage); });
  $('btn-restart').addEventListener('click', function () { var a = selectedApp(); if (a) appAction(a.id, 'restart'); });
  $('btn-delete').addEventListener('click', function () {
    var a = selectedApp();
    if (!a) return;
    if (!confirm('Delete app "' + a.name + '"? This removes its files and stops its process.')) return;
    api('/api/apps/' + encodeURIComponent(a.id), { method: 'DELETE' }).then(function () {
      state.selectedId = null;
      state.logAppId = null;
      closeStream();
      return loadApps().then(loadStorage);
    }).catch(function (e) { alert(e.message); });
  });

  $('btn-zip-deploy').addEventListener('click', function () {
    var a = selectedApp();
    var file = $('zip-file').files[0];
    if (!a || !file) { $('deploy-msg').textContent = 'Choose a zip/tar.gz file first.'; return; }
    $('deploy-msg').textContent = 'Uploading ' + file.name + '...';
    $('btn-zip-deploy').disabled = true;
    fetch(BASE + '/api/apps/' + encodeURIComponent(a.id) + '/deploy', {
      method: 'POST', credentials: 'same-origin',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: file
    }).then(function (r) { return r.json().then(function (d) { if (!r.ok) throw new Error(d.error || ('deploy failed: ' + r.status)); return d; }); })
      .then(function (d) { $('deploy-msg').textContent = 'Deployed (' + d.entries + ' entries).'; $('zip-file').value = ''; return loadApps().then(loadStorage); })
      .catch(function (e) { $('deploy-msg').textContent = 'Deploy failed: ' + e.message; })
      .then(function () { $('btn-zip-deploy').disabled = false; });
  });

  $('btn-git-deploy').addEventListener('click', function () {
    var a = selectedApp();
    if (!a) return;
    var url = $('git-url').value.trim();
    if (!url) { $('deploy-msg').textContent = 'Enter a git URL first.'; return; }
    $('deploy-msg').textContent = 'Cloning ' + url + '...';
    $('btn-git-deploy').disabled = true;
    api('/api/apps/' + encodeURIComponent(a.id) + '/deploy/git', { method: 'POST', body: JSON.stringify({ gitUrl: url, branch: $('git-branch').value.trim() || undefined }) })
      .then(function () { $('deploy-msg').textContent = 'Cloned and deployed.'; $('git-url').value = ''; return loadApps().then(loadStorage); })
      .catch(function (e) { $('deploy-msg').textContent = 'Git deploy failed: ' + e.message; })
      .then(function () { $('btn-git-deploy').disabled = false; });
  });

  $('btn-save-env').addEventListener('click', function () {
    var a = selectedApp();
    if (!a) return;
    var env = {};
    var bad = null;
    $('env-editor').value.split('\\n').forEach(function (line) {
      var t = line.trim();
      if (!t || t.charAt(0) === '#') return;
      var i = t.indexOf('=');
      if (i < 1) { bad = t; return; }
      env[t.slice(0, i).trim()] = t.slice(i + 1);
    });
    if (bad) { $('env-msg').textContent = 'Invalid line: ' + bad; return; }
    api('/api/apps/' + encodeURIComponent(a.id) + '/env', { method: 'PUT', body: JSON.stringify({ env: env }) })
      .then(function () { $('env-msg').textContent = 'Saved. Restart the app to apply.'; $('env-editor').blur(); return loadApps(); })
      .catch(function (e) { $('env-msg').textContent = e.message; });
  });

  $('btn-clear-logs').addEventListener('click', function () { $('log-view').innerHTML = ''; });

  function loadSettings() {
    return api('/api/settings').then(function (d) {
      $('rootapp-input').value = d.storedRootApp || d.rootApp || '';
      var msg = d.active
        ? 'Active: "' + d.rootApp + '" is served at / ; dashboard is at ' + d.base + ' .'
        : 'Inactive: dashboard is at / .';
      if (d.envRootApp) msg += ' ROOT_APP env is set to "' + d.envRootApp + '" and overrides this setting.';
      $('rootapp-info').textContent = msg;
    }).catch(function () {});
  }

  $('btn-save-rootapp').addEventListener('click', function () {
    var v = $('rootapp-input').value.trim().toLowerCase();
    $('rootapp-msg').textContent = 'Saving...';
    api('/api/settings', { method: 'PUT', body: JSON.stringify({ rootApp: v }) }).then(function (d) {
      var nb = d.base || '';
      if (nb !== BASE) { location.href = nb + '/'; return; }
      $('rootapp-msg').textContent = 'Saved.';
      loadSettings();
    }).catch(function (e) { $('rootapp-msg').textContent = e.message; });
  });

  function refreshLoop() {
    if (document.hidden) return;
    loadApps().catch(function () {});
  }

  loadApps().then(loadStorage);
  loadStorage();
  loadSettings();
  state.pollTimer = setInterval(refreshLoop, 5000);
})();
</script>
</body>
</html>`;
}

/* ------------------------------------------------------------------ HTTP server */
const server = http.createServer(async (req, res) => {
  let url;
  try { url = new URL(req.url || '/', 'http://localhost'); } catch (e) { return sendError(res, 400, 'bad url'); }
  const pathname = url.pathname;

  try {
    if (pathname === '/healthz' && (req.method === 'GET' || req.method === 'HEAD')) {
      return sendJson(res, 200, {
        ok: true, service: 'ntando-deploy', uptime: Math.round(process.uptime()),
        apps: apps.length, storage: panel.status().ready, time: new Date().toISOString(),
      });
    }

    // Subdomain apps: <slug>.<DEPLOY_DOMAIN> routes every path to that app.
    if (DEPLOY_DOMAIN) {
      const host = String(req.headers.host || '').toLowerCase().split(':')[0];
      const suffix = '.' + DEPLOY_DOMAIN;
      if (host.endsWith(suffix)) {
        const sub = host.slice(0, -suffix.length);
        if (sub && !sub.includes('.') && apps.some((a) => a.slug === sub)) {
          if (handleAppRequest(req, res)) return;
        }
      }
    }

    const serveDashboard = () => {
      if (req.method !== 'GET' && req.method !== 'HEAD') return sendError(res, 405, 'method not allowed');
      const authed = isAuthed(req);
      const html = Buffer.from(renderUI(authed));
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Length': html.length,
        'Cache-Control': 'no-store',
        'X-Frame-Options': 'DENY',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
      });
      return res.end(req.method === 'HEAD' ? undefined : html);
    };

    const rootApp = rootAppEntry();
    if (rootApp) {
      // ROOT_APP active: /_deploy is the dashboard + API, /apps/<slug>/* still works,
      // everything else is served by the root app (path untouched).
      if (pathname === '/_deploy' || pathname.startsWith('/_deploy/')) {
        if (pathname === '/_deploy' || pathname === '/_deploy/' || pathname === '/_deploy/index.html') return serveDashboard();
        if (pathname === '/_deploy/api' || pathname.startsWith('/_deploy/api/')) return await handleApi(req, res, url);
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        return res.end('404 - not found');
      }
      if (pathname === '/apps' || pathname.startsWith('/apps/')) {
        if (handleAppRequest(req, res)) return;
      }
      return serveRootApp(req, res, rootApp, (req.url || '/').startsWith('/') ? req.url : '/' + (req.url || ''));
    }

    if (pathname === '/api' || pathname.startsWith('/api/')) {
      return await handleApi(req, res, url);
    }

    if (pathname === '/' || pathname === '/index.html') {
      return serveDashboard();
    }

    if (pathname === '/favicon.ico') { res.writeHead(204); return res.end(); }

    if (handleAppRequest(req, res)) return;

    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('404 - not found');
  } catch (e) {
    console.error('[ntando-deploy] request error:', e.message);
    if (!res.headersSent) sendError(res, e.status || 500, e.message || 'internal error');
    else { try { res.end(); } catch (x) { /* ignore */ } }
  }
});

/* ------------------------------------------------------------------ websocket upgrades */
server.on('upgrade', (req, socket, head) => {
  let match;
  try { match = matchAppRequest(req); } catch (e) { match = null; }
  let app = match && match.app;
  let target = match && match.targetPath;
  if (!app) {
    // ROOT_APP: websocket upgrades for any non-dashboard path go to the root app.
    const rootApp = rootAppEntry();
    if (rootApp) {
      const rawUrl = req.url || '/';
      const p = rawUrl.split('?')[0];
      if (!(p === '/_deploy' || p.startsWith('/_deploy/') || p === '/healthz')) {
        app = rootApp;
        target = rawUrl;
      }
    }
  }
  if (!app || app.type === 'static' || !app.port) {
    try { socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n'); } catch (e) { /* ignore */ }
    return socket.destroy();
  }
  target = target || '/';
  let upstream;
  try {
    upstream = require('net').connect(app.port, '127.0.0.1', () => {
      // Rewrite request line and Host for the upstream app.
      let headText = `${req.method} ${target} HTTP/${req.httpVersion}\r\n`;
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        const k = req.rawHeaders[i], v = req.rawHeaders[i + 1];
        if (k.toLowerCase() === 'host') headText += `Host: 127.0.0.1:${app.port}\r\n`;
        else headText += `${k}: ${v}\r\n`;
      }
      headText += '\r\n';
      upstream.write(headText);
      if (head && head.length) upstream.write(head);
      if (head && head.length) socket.unshift(); // no-op; data already forwarded
      upstream.pipe(socket);
      socket.pipe(upstream);
    });
  } catch (e) {
    try { socket.write('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n'); } catch (x) { /* ignore */ }
    return socket.destroy();
  }
  upstream.on('error', () => {
    try { socket.write('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n'); } catch (e) { /* ignore */ }
    socket.destroy();
  });
  socket.on('error', () => { try { upstream.destroy(); } catch (e) { /* ignore */ } });
  socket.on('close', () => { try { upstream.destroy(); } catch (e) { /* ignore */ } });
});

server.requestTimeout = 0;
server.headersTimeout = 65000;
server.keepAliveTimeout = 65000;

/* ------------------------------------------------------------------ boot */
panel.configure({
  dataDir: DATA_DIR,
  appsDir: APPS_DIR,
  onAppsRestored: () => {
    const prevRunning = new Set(apps.filter((a) => a.status === 'running' && a.type !== 'static').map((a) => a.id));
    loadApps();
    for (const app of apps) {
      if (app.type !== 'static' && (prevRunning.has(app.id) || app.autoRestart)) startApp(app).catch(() => {});
    }
  },
});

function startEligibleApps() {
  for (const app of apps) {
    if (app.type === 'static') {
      if (fs.existsSync(path.join(APPS_DIR, app.slug))) app.status = 'running';
      continue;
    }
    if (app.autoRestart) {
      startApp(app).catch((e) => {
        appLog(app, 'system', `[deploy] boot start failed: ${e.message}`);
      });
    }
  }
}

loadApps();
startEligibleApps();

server.listen(PORT, BIND, () => {
  console.log(`[ntando-deploy] listening on http://${BIND}:${PORT}`);
  console.log(`[ntando-deploy] data=${DATA_DIR} apps=${APPS_DIR} portRange=${PORT_RANGE.start}-${PORT_RANGE.end}${DEPLOY_DOMAIN ? ' domain=' + DEPLOY_DOMAIN : ''}`);
  const ra = rootAppEntry();
  if (ra) console.log(`[ntando-deploy] ROOT_APP active: ${ra.slug} served at / ; dashboard at /_deploy`);
  else if (ROOT_APP_ENV) console.log(`[ntando-deploy] ROOT_APP=${ROOT_APP_ENV} but no app with that slug exists yet - dashboard stays at / until it does`);
  if (panel.enabled()) {
    console.log('[ntando-deploy] panel storage enabled -> ' + panel.status().dir);
    panel.restore().then((st) => {
      if (st.ready) console.log(`[ntando-deploy] panel storage ready (restored apps=${st.restored ? st.restored.apps : 0}, dirs=${st.restored ? st.restored.appDirs : 0})`);
    }).catch(() => {});
  }
});

let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[ntando-deploy] ${signal} received - stopping apps`);
  try {
    await Promise.all(apps.filter((a) => a.type !== 'static').map((a) => stopApp(a, { silent: true }).catch(() => {})));
  } catch (e) { /* ignore */ }
  try { if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; } persistNow(); } catch (e) { /* ignore */ }
  try { await panel.close(); } catch (e) { /* ignore */ }
  try { server.close(); } catch (e) { /* ignore */ }
  setTimeout(() => process.exit(0), 200).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('unhandledRejection', (e) => { console.error('[ntando-deploy] unhandled rejection:', e && e.message ? e.message : e); });
process.on('uncaughtException', (e) => { console.error('[ntando-deploy] uncaught exception:', e && e.stack ? e.stack : e); });

module.exports = { server };
