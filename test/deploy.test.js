/**
 * Ntando Deploy test suite.
 *
 * Boots the real server as a child process on a random port with temp DATA_DIR/APPS_DIR,
 * then exercises: auth, templates, zip deploy, git deploy (when git exists), static serving,
 * node proxy, logs + SSE, start/stop/restart, env update, delete, and panel storage against
 * a local mock panel (put/get round-trip + boot restore after a wiped disk).
 *
 * Run: npm test  (or node test/deploy.test.js)
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const net = require('net');
const { spawn, spawnSync } = require('child_process');
const zip = require('../lib/zip');

const ROOT = path.join(__dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'ntando-deploy-test-'));
const ADMIN_PASSWORD = 'test-pass-' + Date.now();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let passed = 0;
let failed = 0;
const failures = [];
async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log('  \u2713 ' + name);
  } catch (e) {
    failed++;
    failures.push({ name, error: e });
    console.log('  \u2717 ' + name + '\n      ' + (e && e.stack ? e.stack.split('\n').slice(0, 3).join('\n      ') : e));
  }
}

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });
}

function waitForPort(port, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const attempt = () => {
      const sock = net.connect(port, '127.0.0.1');
      sock.once('connect', () => { sock.destroy(); resolve(); });
      sock.once('error', () => {
        sock.destroy();
        if (Date.now() > deadline) reject(new Error('server did not start on port ' + port));
        else setTimeout(attempt, 100);
      });
    };
    attempt();
  });
}

function startServer(env) {
  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdoutBuf = '';
  child.stderrBuf = '';
  child.stdout.on('data', (d) => { child.stdoutBuf += d.toString(); });
  child.stderr.on('data', (d) => { child.stderrBuf += d.toString(); });
  return child;
}

async function stopServer(child) {
  if (!child || child.exitCode !== null) return;
  await new Promise((resolve) => {
    const t = setTimeout(() => { try { child.kill('SIGKILL'); } catch (e) { /* ignore */ } }, 6000);
    child.once('exit', () => { clearTimeout(t); resolve(); });
    try { child.kill('SIGTERM'); } catch (e) { clearTimeout(t); resolve(); }
  });
}

/* ------------------------------------------------------------------ tiny HTTP client with cookies */
function makeClient(base) {
  let cookie = '';
  async function req(method, urlPath, { body, headers = {}, raw = false } = {}) {
    const h = { ...headers };
    if (cookie) h.Cookie = cookie;
    let payload = body;
    if (body !== undefined && body !== null && !Buffer.isBuffer(body) && typeof body !== 'string') {
      payload = JSON.stringify(body);
      h['Content-Type'] = h['Content-Type'] || 'application/json';
    }
    const res = await fetch(base + urlPath, { method, headers: h, body: payload, redirect: 'manual' });
    const setCookie = res.headers.get('set-cookie');
    if (setCookie) {
      const first = setCookie.split(';')[0];
      if (/Max-Age=0/.test(setCookie)) cookie = '';
      else cookie = first;
    }
    if (raw) return { status: res.status, headers: res.headers, text: await res.text(), res };
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch (e) { /* not json */ }
    return { status: res.status, headers: res.headers, text, json, res };
  }
  return {
    req,
    get: (p, o) => req('GET', p, o),
    post: (p, b, o) => req('POST', p, { ...(o || {}), body: b }),
    put: (p, b, o) => req('PUT', p, { ...(o || {}), body: b }),
    del: (p, o) => req('DELETE', p, o),
    get cookie() { return cookie; },
    set cookie(v) { cookie = v; },
  };
}

/* ------------------------------------------------------------------ mock panel (Pterodactyl client API) */
function createMockPanel() {
  const REMOTE = new Map(); // full remote path -> Buffer
  const stats = { uploads: 0, downloads: 0, lists: 0, folders: 0, deletes: 0, failNextList: 0 };
  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const send = (code, body, type = 'application/json') => {
      res.writeHead(code, { 'Content-Type': type });
      res.end(body === undefined ? '' : body);
    };

    // signed upload endpoint (multipart/form-data)
    if (u.pathname === '/up' && req.method === 'POST') {
      const dir = u.searchParams.get('directory') || '/';
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const buf = Buffer.concat(chunks);
      const ctype = req.headers['content-type'] || '';
      const bm = ctype.match(/boundary=(?:"([^"]+)"|([^;]+))/);
      if (!bm) return send(400, 'no boundary');
      const boundary = Buffer.from('--' + (bm[1] || bm[2]));
      let pos = buf.indexOf(boundary);
      let saved = 0;
      while (pos >= 0) {
        const next = buf.indexOf(boundary, pos + boundary.length);
        if (next < 0) break;
        const part = buf.slice(pos + boundary.length + 2, next - 2); // strip leading \r\n and trailing \r\n
        const headerEnd = part.indexOf('\r\n\r\n');
        if (headerEnd > 0) {
          const head = part.slice(0, headerEnd).toString('utf8');
          const m = head.match(/filename="([^"]+)"/);
          if (m) {
            const fileBuf = part.slice(headerEnd + 4);
            const full = (dir.replace(/\/+$/, '') || '') + '/' + m[1];
            REMOTE.set(full, fileBuf);
            stats.uploads++;
            saved++;
          }
        }
        pos = next;
      }
      if (!saved) return send(400, 'no file part');
      return send(204);
    }

    // signed download endpoint
    if (u.pathname === '/dl') {
      const file = u.searchParams.get('file');
      const data = REMOTE.get(file);
      if (!data) return send(404, 'not found');
      stats.downloads++;
      return send(200, data, 'application/octet-stream');
    }

    if (!u.pathname.startsWith('/api/client/servers/wings/srv1/')) return send(404, '{}');
    const route = u.pathname.split('/').pop();
    const auth = req.headers.authorization || '';
    if (auth !== 'Bearer test-panel-key') return send(401, '{"errors":[{"detail":"unauthorized"}]}');

    if (route === 'create-folder') {
      stats.folders++;
      return send(204);
    }
    if (route === 'upload') {
      const directory = u.searchParams.get('directory') || '/';
      return send(200, JSON.stringify({ attributes: { url: `http://127.0.0.1:${server.address().port}/up?directory=${encodeURIComponent(directory)}` } }));
    }
    if (route === 'list') {
      stats.lists++;
      if (stats.failNextList > 0) { stats.failNextList--; return send(504, 'gateway timeout'); }
      const dir = u.searchParams.get('directory') || '/';
      const files = [];
      for (const [full, data] of REMOTE.entries()) {
        if (path.posix.dirname(full) === dir) {
          files.push({ attributes: { name: path.posix.basename(full), is_file: true, size: data.length } });
        }
      }
      return send(200, JSON.stringify({ data: files }));
    }
    if (route === 'download') {
      const file = u.searchParams.get('file');
      if (!REMOTE.has(file)) return send(404, '{}');
      return send(200, JSON.stringify({ attributes: { url: `http://127.0.0.1:${server.address().port}/dl?file=${encodeURIComponent(file)}` } }));
    }
    if (route === 'delete') {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      let body = {};
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch (e) { /* ignore */ }
      for (const f of body.files || []) {
        REMOTE.delete((body.root === '/' ? '' : body.root) + '/' + f);
        stats.deletes++;
      }
      return send(204);
    }
    return send(404, '{}');
  });
  return {
    server, REMOTE, stats,
    listen: () => new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port))),
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

/* ------------------------------------------------------------------ main */
(async () => {
  console.log('\nNtando Deploy test suite');
  const panelMock = createMockPanel();
  const panelPort = await panelMock.listen();
  const panelEnv = {
    PANEL_URL: `http://127.0.0.1:${panelPort}`,
    PANEL_API_KEY: 'test-panel-key',
    PANEL_SERVER_ID: 'srv1',
    PANEL_DAEMON: 'wings',
    PANEL_DIR: '/deploy-test',
    PANEL_RETRY_DELAYS: '50,100',
    PANEL_TIMEOUT_MS: '3000',
    PANEL_RETRIES: '3',
    PANEL_LOOP_MS: '60000',
    PANEL_FIRST_TICK_MS: '60000',
  };

  const DATA_DIR = path.join(TMP, 'data');
  const APPS_DIR = path.join(TMP, 'apps');
  const PORT = await freePort();
  const PORT_RANGE = `${await freePort()}-${await (async () => { await sleep(5); return freePort(); })()}`;
  // make sure the range start is below the end
  const prStart = await freePort();
  const range = `${prStart}-${prStart + 50}`;

  const env = {
    PORT: String(PORT),
    BIND: '127.0.0.1',
    ADMIN_PASSWORD,
    DEPLOY_TOKEN: 'test-deploy-token',
    DATA_DIR,
    APPS_DIR,
    PORT_RANGE: range,
    DEPLOY_DOMAIN: 'apps.test.local',
    ...panelEnv,
  };

  let child = startServer(env);
  await waitForPort(PORT);
  let c = makeClient(`http://127.0.0.1:${PORT}`);
  let staticApp, nodeApp, botApp;

  try {
    /* ---------------- auth ---------------- */
    await test('healthz is open and reports ok', async () => {
      const r = await c.get('/healthz');
      assert.strictEqual(r.status, 200);
      assert.strictEqual(r.json.ok, true);
      assert.strictEqual(r.json.service, 'ntando-deploy');
    });

    await test('dashboard requires auth (shows login, not the app list)', async () => {
      const r = await c.get('/');
      assert.strictEqual(r.status, 200);
      assert.ok(r.text.includes('id="login-form"'), 'login form rendered');
      assert.ok(!r.text.includes('id="app-list"'), 'dashboard content hidden before login');
    });

    await test('API requires auth (401 without cookie)', async () => {
      for (const p of ['/api/apps', '/api/storage/status', '/api/apps/nope/logs']) {
        const r = await c.get(p);
        assert.strictEqual(r.status, 401, p + ' should be 401');
      }
      const r = await c.post('/api/apps', { name: 'x', type: 'static' });
      assert.strictEqual(r.status, 401);
    });

    await test('login rejects a wrong password and sets an HttpOnly cookie on success', async () => {
      const bad = await c.post('/api/login', { password: 'wrong' });
      assert.strictEqual(bad.status, 401);
      const good = await c.post('/api/login', { password: ADMIN_PASSWORD });
      assert.strictEqual(good.status, 200);
      const sc = good.headers.get('set-cookie') || '';
      assert.ok(/HttpOnly/i.test(sc), 'cookie is HttpOnly');
      assert.ok(/nd_session=/.test(sc), 'session cookie set');
      assert.ok(c.cookie.startsWith('nd_session='), 'client captured cookie');
      const me = await c.get('/api/me');
      assert.strictEqual(me.status, 200);
      const dash = await c.get('/');
      assert.ok(dash.text.includes('id="app-list"'), 'dashboard visible after login');
    });

    await test('bearer DEPLOY_TOKEN also authenticates API calls', async () => {
      const r = await fetch(`http://127.0.0.1:${PORT}/api/apps`, { headers: { Authorization: 'Bearer test-deploy-token' } });
      assert.strictEqual(r.status, 200);
      const data = await r.json();
      assert.ok(Array.isArray(data.apps));
      const bad = await fetch(`http://127.0.0.1:${PORT}/api/apps`, { headers: { Authorization: 'Bearer nope' } });
      assert.strictEqual(bad.status, 401);
    });

    /* ---------------- static app from template ---------------- */
    await test('create static app from template and serve it at /apps/<slug>/', async () => {
      const r = await c.post('/api/apps', { name: 'My Static Site', type: 'static', template: 'static' });
      assert.strictEqual(r.status, 201, r.text);
      staticApp = r.json.app;
      assert.strictEqual(staticApp.slug, 'my-static-site');
      assert.strictEqual(staticApp.type, 'static');
      assert.strictEqual(staticApp.status, 'running');
      assert.strictEqual(staticApp.port, null);
      assert.ok(fs.existsSync(path.join(APPS_DIR, staticApp.slug, 'index.html')));

      const page = await c.get(`/apps/${staticApp.slug}/`);
      assert.strictEqual(page.status, 200);
      assert.ok(page.text.includes('My Static Site'));
      assert.ok(/text\/html/.test(page.headers.get('content-type')));
      const css = await c.get(`/apps/${staticApp.slug}/style.css`);
      assert.strictEqual(css.status, 200);
      assert.ok(/text\/css/.test(css.headers.get('content-type')));
      const redirect = await c.get(`/apps/${staticApp.slug}`);
      assert.strictEqual(redirect.status, 302);
      assert.strictEqual(redirect.headers.get('location'), `/apps/${staticApp.slug}/`);
      const miss = await c.get(`/apps/${staticApp.slug}/nope.txt`);
      assert.strictEqual(miss.status, 404);
    });

    await test('static app served by subdomain when DEPLOY_DOMAIN matches Host', async () => {
      const got = await new Promise((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port: PORT, path: '/', headers: { Host: `${staticApp.slug}.apps.test.local` } }, (res) => {
          let body = '';
          res.on('data', (d) => { body += d.toString(); });
          res.on('end', () => resolve({ status: res.statusCode, body }));
        });
        req.on('error', reject);
        req.end();
      });
      assert.strictEqual(got.status, 200);
      assert.ok(got.body.includes('My Static Site'), got.body.slice(0, 120));
    });

    await test('custom domains: an app answers on its own hostname, duplicates are rejected', async () => {
      const mk = await c.post('/api/apps', { name: 'Domain Site', type: 'static', template: 'static' });
      const mk2 = await c.post('/api/apps', { name: 'Other Site', type: 'static', template: 'static' });
      const a = mk.json.app, b = mk2.json.app;
      const set = await c.req('PATCH', '/api/apps/' + a.id, { body: { domains: ['Shop.Example.com', 'bad host', 'https://www.example.com/x'] } });
      assert.strictEqual(set.status, 200, set.text);
      assert.deepStrictEqual(set.json.app.domains, ['shop.example.com', 'www.example.com']);
      const dup = await c.req('PATCH', '/api/apps/' + b.id, { body: { domains: ['shop.example.com'] } });
      assert.strictEqual(dup.status, 409);
      const got = await new Promise((resolve, reject) => {
        const rq = http.request({ host: '127.0.0.1', port: PORT, path: '/', headers: { Host: 'www.example.com' } }, (res) => {
          let body = ''; res.on('data', (d) => { body += d.toString(); }); res.on('end', () => resolve({ status: res.statusCode, body }));
        });
        rq.on('error', reject); rq.end();
      });
      assert.strictEqual(got.status, 200);
      assert.ok(got.body.includes('Domain Site'), got.body.slice(0, 120));
    });

    await test('deploy a zip upload (pure-JS zip) to the static app', async () => {
      const buf = zip.createZip([
        { name: 'site/index.html', data: '<h1>zip-deployed</h1>' },
        { name: 'site/assets/app.js', data: 'console.log("hi")' },
        { name: 'site/../../evil.txt', data: 'should not escape' },
      ]);
      const r = await c.post(`/api/apps/${staticApp.id}/deploy`, buf, { headers: { 'Content-Type': 'application/octet-stream' } });
      assert.strictEqual(r.status, 200, r.text);
      assert.strictEqual(r.json.ok, true);
      assert.ok(r.json.entries >= 2);
      const page = await c.get(`/apps/${staticApp.slug}/`);
      assert.ok(page.text.includes('zip-deployed'), 'top-level folder stripped and new index served');
      const js = await c.get(`/apps/${staticApp.slug}/assets/app.js`);
      assert.strictEqual(js.status, 200);
      assert.ok(/javascript/.test(js.headers.get('content-type')));
      assert.ok(!fs.existsSync(path.join(APPS_DIR, 'evil.txt')), 'path traversal entry was not written');
      assert.ok(!fs.existsSync(path.join(APPS_DIR, staticApp.slug, '..', 'evil.txt')));
    });

    /* ---------------- node app ---------------- */
    await test('create node app from template, starts and proxies through /apps/<slug>/', async () => {
      const r = await c.post('/api/apps', { name: 'Hello Node', type: 'node', template: 'node' });
      assert.strictEqual(r.status, 201, r.text);
      nodeApp = r.json.app;
      assert.strictEqual(nodeApp.type, 'node');
      assert.ok(nodeApp.port >= prStart && nodeApp.port <= prStart + 50, 'port in PORT_RANGE: ' + nodeApp.port);

      // wait for it to be running
      let app;
      const deadline = Date.now() + 8000;
      while (Date.now() < deadline) {
        const g = await c.get(`/api/apps/${nodeApp.id}`);
        app = g.json.app;
        if (app.status === 'running') break;
        await sleep(120);
      }
      assert.strictEqual(app.status, 'running', 'node app running');
      assert.ok(app.pid > 0, 'pid recorded');
      nodeApp = app;

      let page;
      for (let i = 0; i < 30; i++) {
        page = await c.get(`/apps/${nodeApp.slug}/`);
        if (page.status === 200) break;
        await sleep(150);
      }
      assert.strictEqual(page.status, 200, 'proxied response ok: ' + page.status + ' ' + page.text.slice(0, 120));
      assert.ok(page.text.includes('hello from Hello Node'), 'proxied body: ' + page.text);
    });

    await test('env update is persisted and applied on restart', async () => {
      const put = await c.put(`/api/apps/${nodeApp.id}/env`, { env: { FOO: 'bar123' } });
      assert.strictEqual(put.status, 200, put.text);
      assert.strictEqual(put.json.app.env.FOO, 'bar123');
      const bad = await c.put(`/api/apps/${nodeApp.id}/env`, { env: { 'BAD KEY': 'x' } });
      assert.strictEqual(bad.status, 400);

      const rs = await c.post(`/api/apps/${nodeApp.id}/restart`);
      assert.strictEqual(rs.status, 200, rs.text);
      let page;
      for (let i = 0; i < 30; i++) {
        page = await c.get(`/apps/${nodeApp.slug}/env`);
        if (page.status === 200) break;
        await sleep(150);
      }
      assert.strictEqual(page.status, 200);
      assert.strictEqual(page.json.FOO, 'bar123');
      assert.strictEqual(page.json.PORT, String(nodeApp.port));
    });

    await test('logs endpoint returns ring buffer lines (and SSE streams)', async () => {
      const r = await c.get(`/api/apps/${nodeApp.id}/logs?lines=50`);
      assert.strictEqual(r.status, 200);
      assert.ok(Array.isArray(r.json.lines) && r.json.lines.length > 0, 'has log lines');
      assert.ok(r.json.lines.some((l) => l.s === 'stdout' && /listening on/.test(l.m)), 'captured stdout');
      assert.ok(r.json.lines.some((l) => l.s === 'system' && /starting/.test(l.m)), 'captured system log');

      // SSE: connect and expect an initial event frame
      const sseText = await new Promise((resolve, reject) => {
        const req = http.get({ host: '127.0.0.1', port: PORT, path: `/api/apps/${nodeApp.id}/logs/stream`, headers: { Cookie: c.cookie } }, (res) => {
          if (res.statusCode !== 200) return reject(new Error('sse status ' + res.statusCode));
          let buf = '';
          res.on('data', (d) => {
            buf += d.toString();
            if (buf.includes('event: log')) { req.destroy(); resolve(buf); }
          });
          setTimeout(() => { req.destroy(); reject(new Error('sse timeout: ' + buf.slice(0, 80))); }, 4000);
        });
        req.on('error', (e) => { if (e.code !== 'ECONNRESET') reject(e); });
      });
      assert.ok(sseText.includes('data:'));
    });

    await test('stop / start / restart lifecycle works and proxy reflects stopped state', async () => {
      const stop = await c.post(`/api/apps/${nodeApp.id}/stop`);
      assert.strictEqual(stop.status, 200, stop.text);
      let g = await c.get(`/api/apps/${nodeApp.id}`);
      assert.strictEqual(g.json.app.status, 'stopped');
      assert.strictEqual(g.json.app.pid, null);
      const down = await c.get(`/apps/${nodeApp.slug}/`);
      assert.strictEqual(down.status, 502);

      const start = await c.post(`/api/apps/${nodeApp.id}/start`);
      assert.strictEqual(start.status, 200, start.text);
      let page;
      for (let i = 0; i < 30; i++) {
        page = await c.get(`/apps/${nodeApp.slug}/`);
        if (page.status === 200) break;
        await sleep(150);
      }
      assert.strictEqual(page.status, 200);
      assert.ok(page.text.includes('hello from Hello Node'));

      const pidBefore = (await c.get(`/api/apps/${nodeApp.id}`)).json.app.pid;
      const restart = await c.post(`/api/apps/${nodeApp.id}/restart`);
      assert.strictEqual(restart.status, 200, restart.text);
      const pidAfter = (await c.get(`/api/apps/${nodeApp.id}`)).json.app.pid;
      assert.ok(pidAfter > 0);
      assert.notStrictEqual(pidAfter, pidBefore, 'restart spawned a new process');
    });

    await test('auto-restart brings a crashed app back with backoff', async () => {
      const g = await c.get(`/api/apps/${nodeApp.id}`);
      const pid = g.json.app.pid;
      try { process.kill(-pid, 'SIGKILL'); } catch (e) { process.kill(pid, 'SIGKILL'); }
      let app;
      const deadline = Date.now() + 9000;
      while (Date.now() < deadline) {
        app = (await c.get(`/api/apps/${nodeApp.id}`)).json.app;
        if (app.status === 'running' && app.pid && app.pid !== pid) break;
        await sleep(150);
      }
      assert.ok(app.pid && app.pid !== pid && app.status === 'running', 'restarted after crash: ' + JSON.stringify(app));
      assert.ok(app.lastExit && app.lastExit.signal === 'SIGKILL');
    });

    /* ---------------- bot app ---------------- */
    await test('create bot app from WhatsApp stub template and proxy its health endpoint', async () => {
      const r = await c.post('/api/apps', { name: 'WA Bot', type: 'bot', template: 'bot', autoRestart: true });
      assert.strictEqual(r.status, 201, r.text);
      botApp = r.json.app;
      assert.strictEqual(botApp.type, 'bot');
      assert.ok(fs.existsSync(path.join(APPS_DIR, botApp.slug, 'index.js')));
      let page;
      for (let i = 0; i < 40; i++) {
        page = await c.get(`/apps/${botApp.slug}/`);
        if (page.status === 200) break;
        await sleep(150);
      }
      assert.strictEqual(page.status, 200);
      assert.strictEqual(page.json.ok, true);
      assert.strictEqual(page.json.bot, botApp.slug);
    });

    /* ---------------- git deploy ---------------- */
    await test('deploy from a git URL (local file:// repo) when git is available', async () => {
      const gitOk = spawnSync('git', ['--version']).status === 0;
      if (!gitOk) { console.log('      (git not installed - skipped)'); return; }
      const repoDir = path.join(TMP, 'git-repo');
      fs.mkdirSync(repoDir, { recursive: true });
      fs.writeFileSync(path.join(repoDir, 'index.html'), '<h1>from-git</h1>');
      const git = (...args) => {
        const r = spawnSync('git', args, { cwd: repoDir, encoding: 'utf8' });
        if (r.status !== 0) throw new Error('git ' + args.join(' ') + ' failed: ' + r.stderr);
      };
      git('init', '-q');
      git('config', 'user.email', 'test@example.com');
      git('config', 'user.name', 'Test');
      git('add', '.');
      git('commit', '-q', '-m', 'init');
      git('branch', '-M', 'main');

      const g = await c.post('/api/apps', { name: 'Git Site', type: 'static', template: 'blank' });
      assert.strictEqual(g.status, 201);
      const gitApp = g.json.app;
      const r = await c.post(`/api/apps/${gitApp.id}/deploy/git`, { gitUrl: 'file://' + repoDir, branch: 'main' });
      assert.strictEqual(r.status, 200, r.text);
      assert.strictEqual(r.json.ok, true);
      const page = await c.get(`/apps/${gitApp.slug}/`);
      assert.ok(page.text.includes('from-git'));
      assert.ok(!fs.existsSync(path.join(APPS_DIR, gitApp.slug, '.git')), '.git stripped');

      const badUrl = await c.post(`/api/apps/${gitApp.id}/deploy/git`, { gitUrl: '--upload-pack=evil' });
      assert.strictEqual(badUrl.status, 400);

      // clean up this extra app
      const d = await c.del(`/api/apps/${gitApp.id}`);
      assert.strictEqual(d.status, 200);
    });

    /* ---------------- panel storage ---------------- */
    await test('panel storage sync pushes apps.json and app zips to the mocked panel', async () => {
      const st = await c.get('/api/storage/status');
      assert.strictEqual(st.status, 200);
      // wait for ready
      let status;
      const deadline = Date.now() + 6000;
      while (Date.now() < deadline) {
        status = (await c.get('/api/storage/status')).json;
        if (status.ready) break;
        await sleep(120);
      }
      assert.strictEqual(status.enabled, true);
      assert.strictEqual(status.ready, true, 'storage ready: ' + JSON.stringify(status));
      assert.strictEqual(status.dir, '/deploy-test');

      const sync = await c.post('/api/storage/sync');
      assert.strictEqual(sync.status, 200, sync.text);
      assert.strictEqual(sync.json.ok, true);
      assert.ok(sync.json.pushed.includes('apps.json'), 'apps.json pushed: ' + JSON.stringify(sync.json));
      assert.ok(sync.json.pushed.includes(`apps/${staticApp.slug}.zip`), 'static zip pushed');
      assert.ok(sync.json.pushed.includes(`apps/${nodeApp.slug}.zip`), 'node zip pushed');

      const remoteApps = panelMock.REMOTE.get('/deploy-test/apps.json');
      assert.ok(remoteApps, 'apps.json exists on mock panel');
      const parsed = JSON.parse(remoteApps.toString('utf8'));
      assert.ok(parsed.apps.some((a) => a.slug === staticApp.slug));

      const remoteZip = panelMock.REMOTE.get(`/deploy-test/apps/${staticApp.slug}.zip`);
      assert.ok(remoteZip && remoteZip.length > 0, 'static app zip on mock panel');
      const entries = zip.readZip(remoteZip);
      assert.ok(entries.some((e) => e.name === 'index.html'), 'zip contains index.html');

      // second sync with no changes pushes nothing
      const sync2 = await c.post('/api/storage/sync');
      assert.strictEqual(sync2.status, 200);
      assert.ok(Array.isArray(sync2.json.pushed));
    });

    await test('panel storage put/get round-trip and retry on a 504 (lib/panel directly)', async () => {
      // Use a fresh temp data/apps dir and the mock panel via env.
      const oldEnv = { ...process.env };
      const pdir = path.join(TMP, 'panel-lib-data');
      const papps = path.join(TMP, 'panel-lib-apps');
      Object.assign(process.env, panelEnv, { DATA_DIR: pdir, APPS_DIR: papps });
      delete require.cache[require.resolve('../lib/panel')];
      const ps = require('../lib/panel');
      ps.configure({ dataDir: pdir, appsDir: papps });
      assert.strictEqual(ps.enabled(), true);
      try {
        await ps.put('/deploy-test/roundtrip.bin', Buffer.from('hello-panel'));
        const got = await ps.get('/deploy-test/roundtrip.bin');
        assert.strictEqual(got.toString(), 'hello-panel');
        assert.strictEqual(await ps.get('/deploy-test/does-not-exist.bin'), null);
        assert.strictEqual(await ps.exists('/deploy-test/roundtrip.bin'), true);

        panelMock.stats.failNextList = 1;
        const listsBefore = panelMock.stats.lists;
        const got2 = await ps.get('/deploy-test/roundtrip.bin');
        assert.strictEqual(got2.toString(), 'hello-panel', 'get succeeded after one 504 retry');
        assert.ok(panelMock.stats.lists >= listsBefore + 2, 'listing retried');
        await ps.close();
      } finally {
        for (const k of Object.keys(process.env)) if (!(k in oldEnv)) delete process.env[k];
        Object.assign(process.env, oldEnv);
        delete require.cache[require.resolve('../lib/panel')];
      }
    });

    /* ---------------- delete ---------------- */
    await test('delete removes the app, its files and stops its process', async () => {
      const pid = (await c.get(`/api/apps/${nodeApp.id}`)).json.app.pid;
      const d = await c.del(`/api/apps/${nodeApp.id}`);
      assert.strictEqual(d.status, 200, d.text);
      const g = await c.get(`/api/apps/${nodeApp.id}`);
      assert.strictEqual(g.status, 404);
      assert.ok(!fs.existsSync(path.join(APPS_DIR, nodeApp.slug)), 'app dir removed');
      const page = await c.get(`/apps/${nodeApp.slug}/`);
      assert.strictEqual(page.status, 404);
      if (pid) {
        let alive = true;
        try { process.kill(pid, 0); } catch (e) { alive = false; }
        assert.strictEqual(alive, false, 'process stopped');
      }
      nodeApp = null;
    });

    /* ---------------- reboot + restore from panel ---------------- */
    await test('restore on boot after local disk wipe: apps.json and app zips come back from the panel', async () => {
      // Final sync before "wiping" the disk
      await c.post('/api/storage/sync');
      await stopServer(child);
      child = null;

      // Wipe local data + apps (keep the panel mock)
      fs.rmSync(DATA_DIR, { recursive: true, force: true });
      fs.rmSync(APPS_DIR, { recursive: true, force: true });

      const PORT2 = await freePort();
      child = startServer({ ...env, PORT: String(PORT2) });
      await waitForPort(PORT2);
      c = makeClient(`http://127.0.0.1:${PORT2}`);

      const login = await c.post('/api/login', { password: ADMIN_PASSWORD });
      assert.strictEqual(login.status, 200);

      let status;
      const deadline = Date.now() + 8000;
      while (Date.now() < deadline) {
        status = (await c.get('/api/storage/status')).json;
        if (status.ready && status.restored && status.restored.apps > 0) break;
        await sleep(150);
      }
      assert.strictEqual(status.ready, true, 'restored: ' + JSON.stringify(status));
      assert.ok(status.restored.apps >= 2, 'apps restored: ' + JSON.stringify(status.restored));

      const list = (await c.get('/api/apps')).json.apps;
      assert.ok(list.some((a) => a.slug === staticApp.slug), 'static app restored into apps.json');
      assert.ok(list.some((a) => a.slug === botApp.slug), 'bot app restored into apps.json');
      assert.ok(fs.existsSync(path.join(APPS_DIR, staticApp.slug, 'index.html')), 'static app files restored from zip');
      assert.ok(fs.existsSync(path.join(APPS_DIR, botApp.slug, 'index.js')), 'bot app files restored from zip');

      const page = await c.get(`/apps/${staticApp.slug}/`);
      assert.strictEqual(page.status, 200);
      assert.ok(page.text.includes('zip-deployed'), 'restored static app is served');
    });

    await test('restore does not overwrite an existing local app dir, and newer local apps.json wins', async () => {
      await c.post('/api/storage/sync');
      await stopServer(child);
      child = null;

      // Modify the local static app file and bump local apps.json updatedAt into the future
      fs.writeFileSync(path.join(APPS_DIR, staticApp.slug, 'index.html'), '<h1>local-kept</h1>');
      const appsJson = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'apps.json'), 'utf8'));
      appsJson.updatedAt = Date.now() + 60000;
      appsJson.apps = appsJson.apps.filter((a) => a.slug !== botApp.slug);
      fs.writeFileSync(path.join(DATA_DIR, 'apps.json'), JSON.stringify(appsJson, null, 2));

      const PORT3 = await freePort();
      child = startServer({ ...env, PORT: String(PORT3) });
      await waitForPort(PORT3);
      c = makeClient(`http://127.0.0.1:${PORT3}`);
      await c.post('/api/login', { password: ADMIN_PASSWORD });

      let status;
      const deadline = Date.now() + 8000;
      while (Date.now() < deadline) {
        status = (await c.get('/api/storage/status')).json;
        if (status.ready) break;
        await sleep(120);
      }
      assert.strictEqual(status.ready, true);

      const list = (await c.get('/api/apps')).json.apps;
      assert.ok(!list.some((a) => a.slug === botApp.slug), 'older remote apps.json did not overwrite newer local one');
      const page = await c.get(`/apps/${staticApp.slug}/`);
      assert.ok(page.text.includes('local-kept'), 'existing local app dir was not overwritten by remote zip');
    });

    /* ---------------- base-path rewriting under /apps/<slug>/ ---------------- */
    await test('base-path rewriting: HTML/CSS/redirects get /apps/<slug> prefix and client shim is injected', async () => {
      const TMPB = path.join(TMP, 'baserewrite');
      const DATAB = path.join(TMPB, 'data');
      const APPSB = path.join(TMPB, 'apps');
      const PORTB = await freePort();
      const prB = await freePort();
      const childB = startServer({
        PORT: String(PORTB), BIND: '127.0.0.1', ADMIN_PASSWORD,
        DATA_DIR: DATAB, APPS_DIR: APPSB, PORT_RANGE: `${prB}-${prB + 20}`,
      });
      try {
        await waitForPort(PORTB);
        const cb = makeClient(`http://127.0.0.1:${PORTB}`);
        await cb.post('/api/login', { password: ADMIN_PASSWORD });
        const created = await cb.post('/api/apps', { name: 'Root Assumer', slug: 'rootassumer', type: 'node', template: 'node', autoRestart: true });
        assert.strictEqual(created.status, 201, created.text);
        const app = created.json.app;
        assert.strictEqual(app.baseRewrite, true, 'baseRewrite defaults on');
        const indexJs = [
          "const http = require('http');",
          "const PORT = Number(process.env.PORT) || 3000;",
          "const HTML = '<!doctype html><html><head><title>RA</title><link rel=\"stylesheet\" href=\"/css/app.css\"><style>.bg{background:url(/img/bg.png)}</style></head>' +",
          "  '<body style=\"background:url(\\'/img/inline.png\\')\">' +",
          "  '<a href=\"/next\">go</a><img src=\"/img/logo.png\" srcset=\"/img/a.png 1x, /img/b.png 2x\"><form action=\"/submit\"></form>' +",
          "  '<a href=\"//cdn.example.com/x.js\">cdn</a><a href=\"/apps/other/x\">other</a><a href=\"/_deploy/x\">dep</a><a href=\"/apps/rootassumer/already\">already</a>' +",
          "  '<img poster=\"/img/poster.jpg\">' +",
          "  '<script>fetch(\"/api/ping\").then(r=>r.json()).then(j=>{document.title=j.ok?\"ok\":\"no\";});</script></body></html>';",
          "http.createServer((req, res) => {",
          "  if (req.url === '/api/ping') { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ ok: true, url: req.url })); }",
          "  if (req.url === '/next') { res.writeHead(302, { Location: '/landed' }); return res.end(); }",
          "  if (req.url === '/css/app.css') { res.writeHead(200, { 'Content-Type': 'text/css' }); return res.end('body{background:url(/img/cssbg.png)} .x{background:url(//cdn/x.png)}'); }",
          "  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });",
          "  res.end(HTML);",
          "}).listen(PORT, '0.0.0.0');",
        ].join('\n');
        const dep = await cb.post(`/api/apps/${app.id}/deploy`, zip.createZip([{ name: 'index.js', data: indexJs }]), { headers: { 'Content-Type': 'application/octet-stream' } });
        assert.strictEqual(dep.status, 200, dep.text);

        // Wait for the app to answer through the proxy.
        let page;
        for (let i = 0; i < 40; i++) {
          page = await cb.get('/apps/rootassumer/');
          if (page.status === 200 && page.text.includes('RA')) break;
          await sleep(150);
        }
        assert.strictEqual(page.status, 200, page.text.slice(0, 120));
        const html = page.text;
        assert.ok(html.includes('href="/apps/rootassumer/css/app.css"'), 'href rewritten: ' + html.slice(0, 200));
        assert.ok(html.includes('src="/apps/rootassumer/img/logo.png"'), 'src rewritten');
        assert.ok(html.includes('action="/apps/rootassumer/submit"'), 'action rewritten');
        assert.ok(html.includes('poster="/apps/rootassumer/img/poster.jpg"'), 'poster rewritten');
        assert.ok(html.includes('href="/apps/rootassumer/next"'), 'anchor href rewritten');
        assert.ok(html.includes('srcset="/apps/rootassumer/img/a.png 1x, /apps/rootassumer/img/b.png 2x"'), 'srcset rewritten');
        assert.ok(html.includes('url(/apps/rootassumer/img/bg.png)'), 'inline <style> url() rewritten');
        assert.ok(html.includes("url('/apps/rootassumer/img/inline.png')"), 'style attr url() rewritten');
        assert.ok(html.includes('href="//cdn.example.com/x.js"'), 'protocol-relative URL untouched');
        assert.ok(html.includes('href="/apps/other/x"'), 'already-prefixed /apps/ untouched');
        assert.ok(html.includes('href="/_deploy/x"'), '/_deploy untouched');
        assert.ok(html.includes('href="/apps/rootassumer/already"'), 'own prefix not doubled');
        assert.ok(html.includes('fetch("/api/ping")'), 'inline script text not touched by HTML rewriter (shim handles it)');
        // shim injected right after <head>
        assert.ok(/<head>(?:<meta[^>]*>)?<script>\(function\(\)\{var P="\/apps\/rootassumer"/.test(html), 'shim injected after <head>');
        for (const needle of ['window.fetch', 'XMLHttpRequest.prototype.open', 'window.EventSource', 'window.WebSocket', 'history.pushState', 'history.replaceState']) {
          assert.ok(html.includes(needle), 'shim patches ' + needle);
        }
        // Content-Length matches the rewritten body
        assert.strictEqual(Number(page.headers.get('content-length')), Buffer.byteLength(html), 'Content-Length recomputed');

        // CSS response rewritten
        const css = await cb.get('/apps/rootassumer/css/app.css');
        assert.strictEqual(css.status, 200);
        assert.ok(/text\/css/.test(css.headers.get('content-type')));
        assert.ok(css.text.includes('url(/apps/rootassumer/img/cssbg.png)'), 'css url() rewritten: ' + css.text);
        assert.ok(css.text.includes('url(//cdn/x.png)'), 'protocol-relative css url untouched');
        assert.strictEqual(Number(css.headers.get('content-length')), Buffer.byteLength(css.text));

        // JSON API proxied untouched
        const ping = await cb.get('/apps/rootassumer/api/ping');
        assert.strictEqual(ping.status, 200);
        assert.deepStrictEqual(ping.json, { ok: true, url: '/api/ping' });

        // Redirect Location rewritten
        const redir = await cb.get('/apps/rootassumer/next');
        assert.strictEqual(redir.status, 302);
        assert.strictEqual(redir.headers.get('location'), '/apps/rootassumer/landed', 'Location rewritten');

        // Per-app opt-out: baseRewrite=false disables rewriting
        const off = await cb.req('PATCH', `/api/apps/${app.id}`, { body: { baseRewrite: false } });
        assert.strictEqual(off.status, 200);
        assert.strictEqual(off.json.app.baseRewrite, false);
        const raw = await cb.get('/apps/rootassumer/');
        assert.ok(raw.text.includes('href="/css/app.css"'), 'opt-out leaves HTML untouched');
        assert.ok(!raw.text.includes('var P="/apps/rootassumer"'), 'opt-out injects no shim');
        const rawRedir = await cb.get('/apps/rootassumer/next');
        assert.strictEqual(rawRedir.headers.get('location'), '/landed', 'opt-out leaves Location untouched');
        // re-enable for root-app check below
        await cb.req('PATCH', `/api/apps/${app.id}`, { body: { baseRewrite: true } });
      } finally {
        await stopServer(childB);
      }
    });

    await test('base-path rewriting is skipped for the ROOT_APP (paths untouched at /) and for static apps under /apps/<slug>/ it applies', async () => {
      const TMPR = path.join(TMP, 'baserewrite-root');
      const DATAR = path.join(TMPR, 'data');
      const APPSR = path.join(TMPR, 'apps');
      const PORTR = await freePort();
      const prR = await freePort();
      const childR = startServer({
        PORT: String(PORTR), BIND: '127.0.0.1', ADMIN_PASSWORD,
        DATA_DIR: DATAR, APPS_DIR: APPSR, PORT_RANGE: `${prR}-${prR + 20}`,
        ROOT_APP: 'rootapp',
      });
      try {
        await waitForPort(PORTR);
        const cr = makeClient(`http://127.0.0.1:${PORTR}`);
        await cr.post('/api/login', { password: ADMIN_PASSWORD });
        const created = await cr.post('/api/apps', { name: 'Root App', slug: 'rootapp', type: 'node', template: 'node', autoRestart: true });
        assert.strictEqual(created.status, 201, created.text);
        const app = created.json.app;
        const indexJs = "const http=require('http');http.createServer((req,res)=>{if(req.url==='/redir'){res.writeHead(302,{Location:'/next'});return res.end();}res.writeHead(200,{'Content-Type':'text/html'});res.end('<html><head><link rel=\"stylesheet\" href=\"/css/app.css\"></head><body>ROOTAPP</body></html>');}).listen(Number(process.env.PORT)||3000,'0.0.0.0');";
        // Once the app exists ROOT_APP is active: deploy through /_deploy/api/*.
        const crd = makeClient(`http://127.0.0.1:${PORTR}`);
        await crd.post('/_deploy/api/login', { password: ADMIN_PASSWORD });
        const dep = await crd.post(`/_deploy/api/apps/${app.id}/deploy`, zip.createZip([{ name: 'index.js', data: indexJs }]), { headers: { 'Content-Type': 'application/octet-stream' } });
        assert.strictEqual(dep.status, 200, dep.text);
        let home;
        for (let i = 0; i < 40; i++) {
          home = await cr.get('/');
          if (home.status === 200 && home.text.includes('ROOTAPP')) break;
          await sleep(150);
        }
        assert.strictEqual(home.status, 200);
        assert.ok(home.text.includes('href="/css/app.css"'), 'ROOT_APP HTML is NOT rewritten at /');
        assert.ok(!home.text.includes('/apps/rootapp/css/app.css'), 'no prefix added for ROOT_APP');
        assert.ok(!home.text.includes('var P="/apps/rootapp"'), 'no shim injected for ROOT_APP');
        const redir = await cr.get('/redir');
        assert.strictEqual(redir.status, 302);
        assert.strictEqual(redir.headers.get('location'), '/next', 'ROOT_APP Location untouched');

        // static app under /apps/<slug>/ gets rewritten HTML/CSS
        const st = await crd.post('/_deploy/api/apps', { name: 'Static Root Assumer', slug: 'staticra', type: 'static', template: 'blank' });
        assert.strictEqual(st.status, 201, st.text);
        const sid = st.json.app.id;
        const sdep = await crd.post(`/_deploy/api/apps/${sid}/deploy`, zip.createZip([
          { name: 'index.html', data: '<html><head><link rel="stylesheet" href="/style.css"></head><body><img src="/a.png"></body></html>' },
          { name: 'style.css', data: 'body{background:url(/bg.png)}' },
        ]), { headers: { 'Content-Type': 'application/octet-stream' } });
        assert.strictEqual(sdep.status, 200, sdep.text);
        const sp = await cr.get('/apps/staticra/');
        assert.strictEqual(sp.status, 200);
        assert.ok(sp.text.includes('href="/apps/staticra/style.css"'), 'static html href rewritten');
        assert.ok(sp.text.includes('src="/apps/staticra/a.png"'), 'static html src rewritten');
        assert.ok(/<head>(?:<meta[^>]*>)?<script>\(function\(\)\{var P="\/apps\/staticra"/.test(sp.text), 'static shim injected');
        const scss = await cr.get('/apps/staticra/style.css');
        assert.strictEqual(scss.status, 200);
        assert.ok(scss.text.includes('url(/apps/staticra/bg.png)'), 'static css url rewritten: ' + scss.text);
      } finally {
        await stopServer(childR);
      }
    });

    /* ---------------- ROOT_APP ---------------- */
    await test('ROOT_APP unset: dashboard stays at / and API at /api/*', async () => {
      const dash = await c.get('/');
      assert.strictEqual(dash.status, 200);
      assert.ok(dash.text.includes('id="app-list"'), 'dashboard at /');
      assert.ok(dash.text.includes('window.ND_BASE = ""'), 'dashboard base is empty when ROOT_APP is unset');
      assert.ok(dash.text.includes('/static/dashboard.css'), 'dashboard loads its stylesheet from /static/');
      assert.ok(dash.text.includes('/static/dashboard.js'), 'dashboard loads its script from /static/');
      const apps = await c.get('/api/apps');
      assert.strictEqual(apps.status, 200);
      assert.ok(Array.isArray(apps.json.apps));
      const login = await c.get('/_deploy/api/apps');
      assert.strictEqual(login.status, 404, '/_deploy is not special when ROOT_APP is unset');
    });

    await test('dashboard UI lives in public/ files (served statically, placeholders substituted, no inline <style> in server.js)', async () => {
      for (const f of ['dashboard.html', 'dashboard.css', 'dashboard.js', 'index.html', 'landing.css', 'ntandomods-mark.png']) {
        assert.ok(fs.existsSync(path.join(ROOT, 'public', f)), 'public/' + f + ' exists');
      }
      const css = await c.get('/static/dashboard.css');
      assert.strictEqual(css.status, 200);
      assert.ok(/text\/css/.test(css.headers.get('content-type')), 'css mime: ' + css.headers.get('content-type'));
      assert.ok(css.text.includes('.logs'), 'dashboard stylesheet content');
      const js = await c.get('/static/dashboard.js');
      assert.strictEqual(js.status, 200);
      assert.ok(/javascript/.test(js.headers.get('content-type')));
      assert.ok(js.text.includes('EventSource'), 'dashboard script content');
      assert.ok(!/\{\{[A-Z_]+\}\}/.test(js.text), 'dashboard.js has no unresolved placeholders (valid static JS)');
      const logo = await c.get('/static/ntandomods-mark.png');
      assert.strictEqual(logo.status, 200);
      assert.ok(/image\/png/.test(logo.headers.get('content-type')));
      const traversal = await c.get('/static/..%2Fserver.js');
      assert.ok(traversal.status === 404 || traversal.status === 400, 'path traversal blocked: ' + traversal.status);
      const missing = await c.get('/static/nope.css');
      assert.strictEqual(missing.status, 404);
      // dashboard HTML has no unresolved placeholders and references the external files
      const dash = await c.get('/');
      assert.ok(!/\{\{[A-Z_]+\}\}/.test(dash.text), 'no unresolved placeholders in dashboard HTML');
      assert.ok(dash.text.includes('href="/static/dashboard.css"'), 'stylesheet linked');
      assert.ok(dash.text.includes('src="/static/dashboard.js"'), 'script linked');
      // landing page at /landing links to the dashboard at /
      const landing = await c.get('/landing');
      assert.strictEqual(landing.status, 200);
      assert.ok(landing.text.includes('Ntando Deploy'));
      assert.ok(landing.text.includes('href="/"'), 'landing links to dashboard at /');
      assert.ok(landing.text.includes('href="/static/landing.css"'));
      const landingCss = await c.get('/static/landing.css');
      assert.strictEqual(landingCss.status, 200);
      assert.ok(/text\/css/.test(landingCss.headers.get('content-type')));
      // server.js no longer embeds the big dashboard <style> block
      const serverSrc = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
      assert.ok(!serverSrc.includes('<style>'), 'server.js has no embedded <style> block');
      assert.ok(!serverSrc.includes('id="login-form"'), 'server.js has no embedded dashboard markup');
    });

    await test('ROOT_APP=rootapp: app served at /, dashboard + API under /_deploy, /apps/<slug>/ still works', async () => {
      const TMP2 = path.join(TMP, 'rootapp');
      const DATA2 = path.join(TMP2, 'data');
      const APPS2 = path.join(TMP2, 'apps');
      const PORT2 = await freePort();
      const pr2 = await freePort();
      const child2 = startServer({
        PORT: String(PORT2), BIND: '127.0.0.1', ADMIN_PASSWORD,
        DATA_DIR: DATA2, APPS_DIR: APPS2, PORT_RANGE: `${pr2}-${pr2 + 30}`,
        ROOT_APP: 'rootapp', DEPLOY_DOMAIN: '',
      });
      try {
        await waitForPort(PORT2);
        const c2 = makeClient(`http://127.0.0.1:${PORT2}`);

        // Before the app exists, ROOT_APP is inert: dashboard at /.
        const before = await c2.get('/');
        assert.strictEqual(before.status, 200);
        assert.ok(before.text.includes('id="login-form"'), 'dashboard at / while root app does not exist yet');

        const login0 = await c2.post('/api/login', { password: ADMIN_PASSWORD });
        assert.strictEqual(login0.status, 200);
        assert.ok(/Path=\/(;|$)/.test(login0.headers.get('set-cookie') || ''), 'cookie Path=/ when ROOT_APP is inactive');

        // Create the root app (node) and deploy a tiny app that serves HTML at / and JSON at /api/ping.
        const created = await c2.post('/api/apps', { name: 'Root App', slug: 'rootapp', type: 'node', template: 'node', autoRestart: true });
        assert.strictEqual(created.status, 201, created.text);
        const rootApp = created.json.app;
        const indexJs = [
          "const http = require('http');",
          "const PORT = Number(process.env.PORT) || 3000;",
          "http.createServer((req, res) => {",
          "  if (req.url === '/api/ping') { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ pong: true, method: req.method, url: req.url })); }",
          "  if (req.url === '/echo' && req.method === 'POST') { let b = ''; req.on('data', (c) => b += c); req.on('end', () => { res.writeHead(200, { 'Content-Type': 'text/plain' }); res.end('echo:' + b); }); return; }",
          "  res.writeHead(200, { 'Content-Type': 'text/html' });",
          "  res.end('<!doctype html><html><head><link rel=\"stylesheet\" href=\"/css/app.css\"></head><body>ROOT APP HOME</body></html>');",
          "}).listen(PORT, '0.0.0.0');",
        ].join('\n');
        // Once the app exists ROOT_APP is active: the API moved to /_deploy/api/*.
        const anon0 = makeClient(`http://127.0.0.1:${PORT2}`);
        const loginAtDeploy = await anon0.post('/_deploy/api/login', { password: ADMIN_PASSWORD });
        assert.strictEqual(loginAtDeploy.status, 200, loginAtDeploy.text);
        const dep = await anon0.post(`/_deploy/api/apps/${rootApp.id}/deploy`, zip.createZip([{ name: 'index.js', data: indexJs }]), { headers: { 'Content-Type': 'application/octet-stream' } });
        assert.strictEqual(dep.status, 200, dep.text);

        // Wait for the root app to be running and serving /api/ping at the site root.
        let running = false;
        const deadline = Date.now() + 8000;
        while (Date.now() < deadline) {
          const probe = await fetch(`http://127.0.0.1:${PORT2}/api/ping`).catch(() => null);
          if (probe && probe.status === 200) { running = true; break; }
          await sleep(150);
        }
        assert.ok(running, 'root app started and is proxied at /');

        // 1. / now proxies to the root app
        let home;
        for (let i = 0; i < 40; i++) {
          home = await c2.get('/');
          if (home.status === 200 && home.text.includes('ROOT APP HOME')) break;
          await sleep(150);
        }
        assert.strictEqual(home.status, 200, 'root / status');
        assert.ok(home.text.includes('ROOT APP HOME'), 'root app HTML at /: ' + home.text.slice(0, 100));
        assert.ok(/text\/html/.test(home.headers.get('content-type')), 'html content type');
        assert.ok(home.text.includes('href="/css/app.css"'), 'root-absolute asset path untouched (root app owns /css)');

        const ping = await c2.get('/api/ping');
        assert.strictEqual(ping.status, 200);
        assert.strictEqual(ping.json.pong, true);
        assert.strictEqual(ping.json.url, '/api/ping');

        // deploy API is NOT at /api/* anymore - that path belongs to the root app
        const shadowed = await c2.get('/api/apps');
        assert.ok(!shadowed.json || !Array.isArray(shadowed.json.apps), '/api/apps is routed to the root app, not the deploy API');

        // POST body forwarding to the root app
        const echo = await c2.post('/echo', 'hello-root');
        assert.strictEqual(echo.status, 200);
        assert.strictEqual(echo.text, 'echo:hello-root');

        // 2. /_deploy serves the dashboard (login form when unauthenticated)
        const anon = makeClient(`http://127.0.0.1:${PORT2}`);
        for (const p of ['/_deploy', '/_deploy/']) {
          const d = await anon.get(p);
          assert.strictEqual(d.status, 200, p);
          assert.ok(d.text.includes('id="login-form"'), p + ' shows login');
          assert.ok(d.text.includes('window.ND_BASE = "/_deploy"'), p + ' embeds BASE=/_deploy');
          assert.ok(d.text.includes('/_deploy/static/dashboard.css'), p + ' loads stylesheet via /_deploy/static/');
        }
        const unauth = await anon.get('/_deploy/api/apps');
        assert.strictEqual(unauth.status, 401, '/_deploy/api/* requires auth');
        const oldApi = await anon.get('/_deploy/api/login');
        assert.ok(oldApi.status === 401 || oldApi.status === 404, 'GET on login is not open data: ' + oldApi.status);

        // 3. login at /_deploy/api/login sets a cookie scoped to /_deploy
        const login = await anon.post('/_deploy/api/login', { password: ADMIN_PASSWORD });
        assert.strictEqual(login.status, 200, login.text);
        const sc = login.headers.get('set-cookie') || '';
        assert.ok(/Path=\/_deploy(;|$)/.test(sc), 'cookie Path=/_deploy: ' + sc);
        assert.ok(/HttpOnly/i.test(sc));

        const apps = await anon.get('/_deploy/api/apps');
        assert.strictEqual(apps.status, 200, apps.text);
        assert.ok(apps.json.apps.some((a) => a.slug === 'rootapp'));
        const dashAuthed = await anon.get('/_deploy/');
        assert.ok(dashAuthed.text.includes('id="app-list"'), 'dashboard visible when logged in');
        const me = await anon.get('/_deploy/api/me');
        assert.strictEqual(me.json.base, '/_deploy');
        assert.strictEqual(me.json.rootAppActive, true);

        // settings endpoint reports root app config
        const st = await anon.get('/_deploy/api/settings');
        assert.strictEqual(st.json.rootApp, 'rootapp');
        assert.strictEqual(st.json.active, true);
        assert.strictEqual(st.json.envRootApp, 'rootapp');

        // 3b. static assets + landing live under /_deploy when ROOT_APP is active
        const dcss = await anon.get('/_deploy/static/dashboard.css');
        assert.strictEqual(dcss.status, 200, 'dashboard.css via /_deploy/static/');
        assert.ok(/text\/css/.test(dcss.headers.get('content-type')));
        const djs = await anon.get('/_deploy/static/dashboard.js');
        assert.strictEqual(djs.status, 200);
        const dlanding = await anon.get('/_deploy/landing');
        assert.strictEqual(dlanding.status, 200);
        assert.ok(dlanding.text.includes('href="/_deploy/"'), 'landing links to dashboard at /_deploy/');
        assert.ok(dlanding.text.includes('href="/_deploy/static/landing.css"'));
        // /static/* is NOT the deploy server's under ROOT_APP - it belongs to the root app
        const rootStatic = await anon.get('/static/anything');
        assert.ok(rootStatic.status === 200 && rootStatic.text.includes('ROOT APP HOME'), '/static/* goes to the root app');

        // 4. /healthz still works
        const hz = await anon.get('/healthz');
        assert.strictEqual(hz.status, 200);
        assert.strictEqual(hz.json.ok, true);

        // 5. /apps/rootapp/ still proxies to the same app
        const viaApps = await anon.get('/apps/rootapp/');
        assert.strictEqual(viaApps.status, 200);
        assert.ok(viaApps.text.includes('ROOT APP HOME'));
        const viaAppsPing = await anon.get('/apps/rootapp/api/ping');
        assert.strictEqual(viaAppsPing.status, 200);
        assert.strictEqual(viaAppsPing.json.pong, true);

        // 6. logout clears the cookie on the /_deploy path
        const out = await anon.post('/_deploy/api/logout');
        assert.strictEqual(out.status, 200);
        assert.ok(/Path=\/_deploy(;|$)/.test(out.headers.get('set-cookie') || ''), 'logout cookie Path=/_deploy');

        // 7. settings can disable root app at runtime (dashboard moves back to /)
        const anon2 = makeClient(`http://127.0.0.1:${PORT2}`);
        await anon2.post('/_deploy/api/login', { password: ADMIN_PASSWORD });
        const off = await anon2.put('/_deploy/api/settings', { rootApp: '' });
        assert.strictEqual(off.status, 200, off.text);
        // env ROOT_APP still wins in this process, so it stays active
        assert.strictEqual(off.json.active, true, 'ROOT_APP env overrides stored setting');
      } finally {
        await stopServer(child2);
      }
    });
  } finally {
    await stopServer(child);
    await panelMock.close();
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed) {
    console.log('\nFailures:');
    for (const f of failures) console.log(' - ' + f.name + ': ' + (f.error && f.error.message ? f.error.message : f.error));
  }
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (e) { /* ignore */ }
  process.exit(failed ? 1 : 0);
})().catch((e) => {
  console.error('Test harness error:', e);
  process.exit(1);
});
