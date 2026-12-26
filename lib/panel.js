/**
 * Panel storage mirror for Ntando Deploy (X Systems / Pterodactyl-compatible panel).
 *
 * Adapted from Ladybug-Cloud-Platform's lib/panel-sync.js, keeping the same resilience:
 * reads are retried with backoff on timeouts / 408 / 429 / 5xx, writes are not blindly
 * retried, a 5xx on a listing is never treated as "file missing", 401/403 fails fast,
 * and a boot restore that fails keeps retrying in the background instead of switching
 * storage off.
 *
 * Mirrors to PANEL_DIR (default /deploy):
 *   <DIR>/apps.json          - data/apps.json (newer updatedAt wins on boot)
 *   <DIR>/apps/<slug>.zip    - each app's files (restored only when apps/<slug> is missing)
 *
 * Env:
 *   PANEL_URL, NEW_PANEL_API_KEY (or PANEL_API_KEY), PANEL_SERVER_ID, PANEL_DAEMON ('wings'|'elytra'),
 *   PANEL_DIR (default /deploy), PANEL_TIMEOUT_MS (45000), PANEL_RETRIES (3),
 *   PANEL_RETRY_DELAYS (1500,5000,12000), PANEL_LOOP_MS (60000),
 *   PANEL_FIRST_TICK_MS (15000), PANEL_APP_MAX_MB (100)
 *
 * With no PANEL_URL / PANEL_API_KEY / PANEL_SERVER_ID everything here is a no-op.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zip = require('./zip');

const cfg = () => ({
  url: (process.env.PANEL_URL || '').replace(/\/+$/, ''),
  key: process.env.NEW_PANEL_API_KEY || process.env.PANEL_API_KEY || process.env.HYDRO_API_KEY || '',
  server: process.env.PANEL_SERVER_ID || '',
  daemon: process.env.PANEL_DAEMON || 'wings',
  dir: '/' + String(process.env.PANEL_DIR || '/deploy').replace(/^\/+|\/+$/g, ''),
});

let dirs = {
  dataDir: process.env.DATA_DIR || path.join(__dirname, '..', 'data'),
  appsDir: process.env.APPS_DIR || path.join(__dirname, '..', 'apps'),
};
let hooks = { onAppsRestored: null };

const APP_MAX = Math.max(1, Number(process.env.PANEL_APP_MAX_MB) || 100) * 1048576;
const TIMEOUT_MS = Math.max(1000, Number(process.env.PANEL_TIMEOUT_MS) || 45000);
const RETRIES = Math.max(1, Number(process.env.PANEL_RETRIES) || 3);
const RETRY_DELAYS = (() => {
  const raw = String(process.env.PANEL_RETRY_DELAYS || '1500,5000,12000');
  const list = raw.split(',').map((n) => Number(String(n).trim())).filter((n) => Number.isFinite(n) && n >= 0);
  return list.length ? list : [1500, 5000, 12000];
})();
const LOOP_MS = Math.max(1000, Number(process.env.PANEL_LOOP_MS) || 60 * 1000);
const FIRST_TICK_MS = Math.max(0, Number(process.env.PANEL_FIRST_TICK_MS) || 15000);

const state = {
  enabled: false,
  ready: false,
  lastPushAt: null,
  lastRestoreAt: null,
  lastSyncAt: null,
  restored: null, // { apps: n, appDirs: n }
  lastError: null,
  lastErrorAt: null,
  attempts: 0,
  dir: '/deploy',
  pushedApps: [],
  lastPushedAppsJsonAt: null,
};

function configure(opts = {}) {
  if (opts.dataDir) dirs.dataDir = opts.dataDir;
  if (opts.appsDir) dirs.appsDir = opts.appsDir;
  if (opts.onAppsRestored) hooks.onAppsRestored = opts.onAppsRestored;
}

const appsJsonFile = () => path.join(dirs.dataDir, 'apps.json');
const appDir = (slug) => path.join(dirs.appsDir, String(slug));
const safeSlug = (s) => String(s || '').replace(/[^A-Za-z0-9_-]/g, '');

function enabled() {
  const c = cfg();
  state.enabled = !!(c.url && c.key && c.server);
  state.dir = c.dir;
  return state.enabled;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ------------------------------------------------------------------ panel API */
async function apiOnce(method, route, { query, body, headers, raw } = {}) {
  const c = cfg();
  const u = new URL(`${c.url}/api/client/servers/${c.daemon}/${c.server}/${route}`);
  for (const [k, v] of Object.entries(query || {})) u.searchParams.set(k, v);
  let res;
  try {
    res = await fetch(u, {
      method,
      headers: { Authorization: `Bearer ${c.key}`, Accept: 'application/json', ...(headers || {}) },
      body,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (e) {
    const err = new Error(`panel ${method} ${route} -> ${e.name === 'TimeoutError' || e.name === 'AbortError' ? `timeout after ${TIMEOUT_MS}ms` : e.message}`);
    err.status = 0;
    throw err;
  }
  if (raw) return res;
  if (res.status === 204) return null;
  const text = await res.text();
  if (!res.ok) {
    const e = new Error(`panel ${method} ${route} -> ${res.status}`);
    e.status = res.status;
    e.body = text.slice(0, 200);
    throw e;
  }
  try { return JSON.parse(text); } catch (e) { return text; }
}

const retryable = (e) => !e.status || e.status === 408 || e.status === 429 || e.status >= 500;

/** Reads are retried with backoff; writes are attempted once (callers retry them). */
async function api(method, route, opts) {
  const tries = method === 'GET' ? RETRIES : 1;
  let last;
  for (let i = 0; i < tries; i++) {
    try { return await apiOnce(method, route, opts); } catch (e) {
      last = e;
      if (i === tries - 1 || !retryable(e)) break;
      await sleep(RETRY_DELAYS[Math.min(i, RETRY_DELAYS.length - 1)]);
    }
  }
  throw last;
}

async function mkdirp(dir) {
  const parts = String(dir).split('/').filter(Boolean);
  let root = '/';
  for (const p of parts) {
    try {
      await api('POST', 'files/create-folder', {
        body: JSON.stringify({ root, name: p }),
        headers: { 'Content-Type': 'application/json' },
      });
    } catch (e) { /* already exists or panel hiccup; put() creates the folder on 404 too */ }
    root = (root === '/' ? '' : root) + '/' + p;
  }
}

/** Write a Buffer/string to a remote path (overwrites). */
async function put(remote, buf) {
  const dir = path.posix.dirname(remote), name = path.posix.basename(remote);
  const data = Buffer.isBuffer(buf) ? buf : Buffer.from(String(buf));
  const send = async (directory) => {
    const signed = await api('GET', 'files/upload', { query: { directory } });
    const url = new URL(signed.attributes.url);
    url.searchParams.set('directory', directory);
    const fd = new FormData();
    fd.append('files', new Blob([data]), name);
    return fetch(url, { method: 'POST', body: fd, signal: AbortSignal.timeout(120000) });
  };
  let res;
  try {
    res = await send(dir);
  } catch (e) {
    await sleep(2000);
    res = await send(dir);
  }
  if (res.status === 404 || res.status === 400) {
    await mkdirp(dir);
    res = await send(dir);
  }
  if (!res.ok) throw new Error(`panel upload ${remote} -> ${res.status}`);
}

/** True/false whether a remote file exists. Only a real 404 on the listing means "missing". */
async function exists(remote) {
  const dir = path.posix.dirname(remote), name = path.posix.basename(remote);
  let list;
  try {
    list = await api('GET', 'files/list', { query: { directory: dir } });
  } catch (e) {
    if (e.status === 404) return false;
    throw e;
  }
  return !!(list && list.data || []).find((f) => f.attributes && f.attributes.is_file && f.attributes.name === name);
}

/** Read a remote file as a Buffer, or null when it does not exist. Any other failure throws. */
async function get(remote) {
  if (!(await exists(remote))) return null;
  const signed = await api('GET', 'files/download', { query: { file: remote } });
  const res = await fetch(signed.attributes.url, { signal: AbortSignal.timeout(120000) });
  if (!res.ok) throw new Error(`panel download ${remote} -> ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

async function del(remote) {
  await api('POST', 'files/delete', {
    body: JSON.stringify({ root: path.posix.dirname(remote), files: [path.posix.basename(remote)] }),
    headers: { 'Content-Type': 'application/json' },
  });
}

/* ------------------------------------------------------------------ local app files */
function walk(dir, base, skip, out = []) {
  let list;
  try { list = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return out; }
  for (const d of list) {
    const rel = base ? base + '/' + d.name : d.name;
    if (skip(rel)) continue;
    const full = path.join(dir, d.name);
    if (d.isDirectory()) walk(full, rel, skip, out);
    else if (d.isFile()) out.push({ rel, full });
  }
  return out;
}

const skipPath = (rel) =>
  rel === 'node_modules' || rel.startsWith('node_modules/') ||
  rel === '.git' || rel.startsWith('.git/') ||
  rel.endsWith('.tmp') || rel.endsWith('/.DS_Store') || rel === '.DS_Store';

function appFiles(slug) {
  return walk(appDir(slug), '', skipPath);
}

function signature(files) {
  const h = crypto.createHash('md5');
  for (const f of files) {
    try {
      const st = fs.statSync(f.full);
      h.update(f.rel + ':' + st.size + ':' + Math.floor(st.mtimeMs) + ';');
    } catch (e) { /* vanished */ }
  }
  return h.digest('hex');
}

function zipAppDir(slug) {
  const files = appFiles(slug);
  if (!files.length) return null;
  const entries = [];
  for (const f of files) {
    try { entries.push({ name: f.rel, data: fs.readFileSync(f.full) }); } catch (e) { /* changed while reading */ }
  }
  if (!entries.length) return null;
  return zip.createZip(entries);
}

/** Extract a zip buffer into an app directory, safely (no path traversal). */
function extractAppZip(slug, buf) {
  const dest = appDir(slug);
  const entries = zip.readZip(buf);
  let n = 0;
  for (const e of entries) {
    if (e.isDirectory) continue;
    const rel = String(e.name).replace(/\\/g, '/').replace(/^\/+/, '');
    if (!rel || rel.split('/').some((seg) => seg === '..' || seg === '.')) continue;
    const target = path.resolve(dest, rel);
    if (!target.startsWith(path.resolve(dest) + path.sep)) continue;
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, e.data);
    n++;
  }
  return n;
}

/* ------------------------------------------------------------------ apps.json mirror */
let lastAppsHash = '';
let appsDirty = false;
let pendingPush = null;
let pushTimer = null;

function readLocalApps() {
  try {
    const raw = fs.readFileSync(appsJsonFile(), 'utf8');
    return JSON.parse(raw);
  } catch (e) { return null; }
}

/** Called by the server whenever data/apps.json changes. Debounced push when ready. */
function notifyAppsChanged() {
  appsDirty = true;
  if (!enabled() || !state.ready) return;
  if (!pushTimer) {
    pushTimer = setTimeout(() => { pushTimer = null; syncNow().catch(() => {}); }, 300);
    if (pushTimer.unref) pushTimer.unref();
  }
}

/** Push apps.json if its content changed (or force). */
async function syncAppsJson(force) {
  if (!enabled()) return false;
  if (!state.ready) return false;
  const local = readLocalApps();
  if (!local) return false;
  const json = JSON.stringify(local, null, 2);
  const h = crypto.createHash('md5').update(json).digest('hex');
  if (!force && h === lastAppsHash) return false;
  await put(cfg().dir + '/apps.json', json);
  lastAppsHash = h;
  state.lastPushedAppsJsonAt = Date.now();
  state.lastPushAt = Date.now();
  state.lastError = null;
  appsDirty = false;
  return true;
}

const appSigs = new Map();

/** Push one app's files as <DIR>/apps/<slug>.zip when changed (or force). */
async function syncApp(slug, force) {
  if (!enabled() || !state.ready) return false;
  slug = safeSlug(slug);
  if (!slug) return false;
  const files = appFiles(slug);
  if (!files.length) return false;
  const sig = signature(files);
  if (!force && appSigs.get(slug) === sig) return false;
  const buf = zipAppDir(slug);
  if (!buf) return false;
  if (buf.length > APP_MAX) {
    state.lastError = `app ${slug} archive is ${Math.round(buf.length / 1048576)} MB, over PANEL_APP_MAX_MB`;
    state.lastErrorAt = Date.now();
    return false;
  }
  await put(`${cfg().dir}/apps/${slug}.zip`, buf);
  appSigs.set(slug, sig);
  state.lastPushAt = Date.now();
  state.lastError = null;
  return true;
}

/** Push everything that changed. Used by the loop and POST /api/storage/sync. */
async function syncNow({ force = false, slugs = null } = {}) {
  if (!enabled()) return { enabled: false };
  if (!state.ready) {
    // Not connected yet: try the restore again instead of pushing blindly.
    try {
      await restoreOnce();
    } catch (e) {
      state.attempts += 1;
      state.lastError = e.message;
      state.lastErrorAt = Date.now();
      throw e;
    }
  }
  const pushed = [];
  try {
    if (await syncAppsJson(force)) pushed.push('apps.json');
    const local = readLocalApps();
    const list = (local && local.apps || []).map((a) => a.slug).filter(Boolean);
    const targets = slugs ? slugs.filter((s) => list.includes(s)) : list;
    for (const slug of targets) {
      try {
        if (await syncApp(slug, force)) pushed.push(`apps/${slug}.zip`);
      } catch (e) {
        state.lastError = e.message;
        state.lastErrorAt = Date.now();
        console.error('[panel] app push failed:', slug, e.message);
      }
    }
    state.lastSyncAt = Date.now();
    state.pushedApps = pushed;
    return { ok: true, pushed };
  } catch (e) {
    state.lastError = e.message;
    state.lastErrorAt = Date.now();
    throw e;
  }
}

/* ------------------------------------------------------------------ restore */
async function restoreOnce() {
  const remoteDir = cfg().dir;
  await mkdirp(remoteDir);
  const localApps = readLocalApps();
  const remoteBuf = await get(remoteDir + '/apps.json');
  let appsList = (localApps && localApps.apps) || [];
  let restoredApps = 0;

  if (remoteBuf) {
    let remote;
    try { remote = JSON.parse(remoteBuf.toString('utf8')); } catch (e) { remote = null; }
    if (remote && Array.isArray(remote.apps)) {
      const remoteAt = Number(remote.updatedAt) || 0;
      const localAt = Number(localApps && localApps.updatedAt) || 0;
      if (remoteAt > localAt) {
        fs.mkdirSync(dirs.dataDir, { recursive: true });
        fs.writeFileSync(appsJsonFile(), JSON.stringify(remote, null, 2));
        appsList = remote.apps;
        restoredApps = remote.apps.length;
        lastAppsHash = crypto.createHash('md5').update(JSON.stringify(remote, null, 2)).digest('hex');
        console.log(`[panel] restored apps.json (${restoredApps} app(s)) from the panel server`);
        if (typeof hooks.onAppsRestored === 'function') {
          try { hooks.onAppsRestored(); } catch (e) { console.error('[panel] onAppsRestored hook failed:', e.message); }
        }
      } else if (localApps) {
        appsDirty = true;
      }
    }
  } else if (localApps) {
    appsDirty = true;
  }

  // App files: restore only when the local app directory is missing.
  let restoredDirs = 0;
  for (const app of appsList) {
    const slug = safeSlug(app && app.slug);
    if (!slug) continue;
    const localDir = appDir(slug);
    if (fs.existsSync(localDir)) continue;
    let buf;
    try { buf = await get(`${remoteDir}/apps/${slug}.zip`); } catch (e) {
      state.lastError = e.message;
      state.lastErrorAt = Date.now();
      continue;
    }
    if (!buf) continue;
    try {
      fs.mkdirSync(localDir, { recursive: true });
      const n = extractAppZip(slug, buf);
      if (n > 0) {
        restoredDirs += 1;
        console.log(`[panel] restored ${n} file(s) for app ${slug} from the panel server`);
      }
    } catch (e) {
      state.lastError = e.message;
      state.lastErrorAt = Date.now();
      console.error('[panel] app restore failed:', slug, e.message);
    }
  }

  state.ready = true;
  state.lastRestoreAt = Date.now();
  state.lastError = null;
  state.lastErrorAt = null;
  state.attempts = 0;
  state.restored = { apps: restoredApps, appDirs: restoredDirs };
  if (restoredApps) appsDirty = true;
  startLoop();
}

/** Boot entry point. Never throws and never gives up. */
async function restore() {
  if (!enabled()) return status();
  state.dir = cfg().dir;
  try {
    await restoreOnce();
    if (appsDirty) syncNow().catch(() => {});
  } catch (e) {
    state.ready = false;
    state.attempts += 1;
    state.lastError = e.message;
    state.lastErrorAt = Date.now();
    console.error(`[panel] restore failed (attempt ${state.attempts}) - will retry in the background:`, e.message);
  }
  startLoop();
  return status();
}

let loop = null;
function startLoop() {
  if (loop || !enabled()) return;
  const tick = async () => {
    if (!enabled()) return;
    if (!state.ready) {
      try {
        await restoreOnce();
        console.log('[panel] storage connected after retry');
        if (appsDirty) syncNow().catch(() => {});
      } catch (e) {
        state.attempts += 1;
        state.lastError = e.message;
        state.lastErrorAt = Date.now();
        console.error(`[panel] restore retry ${state.attempts} failed:`, e.message);
      }
      return;
    }
    try {
      await syncNow();
    } catch (e) {
      state.lastError = e.message;
      state.lastErrorAt = Date.now();
      console.error('[panel] sync failed:', e.message);
    }
  };
  loop = setInterval(tick, LOOP_MS);
  if (loop.unref) loop.unref();
  const first = setTimeout(tick, FIRST_TICK_MS);
  if (first.unref) first.unref();
}

async function close() {
  if (pushTimer) { clearTimeout(pushTimer); pushTimer = null; }
  if (loop) { clearInterval(loop); loop = null; }
}

function status() {
  enabled();
  return { ...state, dir: cfg().dir, daemon: cfg().daemon, loopMs: LOOP_MS };
}

module.exports = {
  configure, enabled, status, restore, syncNow, syncAppsJson, syncApp, notifyAppsChanged,
  close, put, get, del, exists, mkdirp, restoreOnce, extractAppZip, zipAppDir,
};
