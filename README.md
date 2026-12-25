# Ntando Deploy

**Ntando Deploy** is a self-hosted, zero-dependency Node.js deployment server. Run it on one of your panel Node.js servers (X Systems / Pterodactyl-compatible, Wings or Elytra daemon) and use it to deploy web apps and bots:

- **Static sites** — served directly by the deploy server from `apps/<slug>/public` (or the app dir).
- **Node apps** — any command such as `node index.js`, reverse-proxied at `/apps/<slug>/` with WebSocket and SSE support.
- **Bots** — long-running processes (e.g. WhatsApp bot stubs) supervised with auto-restart and log capture.

Everything is plain Node.js >= 18: `http`, `https`, `fs`, `child_process`, `crypto`, `zlib`. **No npm dependencies.** Data lives in `data/apps.json`, `data/settings.json` and `apps/<slug>/`, while the UI lives in `public/`, and can be mirrored to your panel's own storage.

---

## Quick start

```bash
# 1. Get the files onto the panel server (upload / unzip / git clone)
# 2. Set env vars (see .env.example), at minimum:
export ADMIN_PASSWORD="a-long-random-password"
export PORT=3000

# 3. Run it
node server.js
```

Open `http://<server>:3000/`, sign in with `ADMIN_PASSWORD`, and create your first app.

### Running on the panel Node.js server

1. In the panel, create/open a **Node.js server** (any small plan works; static + small bots run fine on low RAM).
2. Upload this project into the server's file manager (e.g. into `/home/container/ntando-deploy`), or clone it there.
3. In **Startup**, set **Startup File** to `server.js` (or `ntando-deploy/server.js` if you put it in a subfolder). Set the startup command to `node server.js` if your panel asks for one.
4. Add the environment variables in the panel's **Startup / Variables** tab (at minimum `ADMIN_PASSWORD`). See the table below.
5. Allocate / open the port (default `3000`) in the panel's network settings. The server binds `0.0.0.0`.
6. Start the server. The panel's allocation URL (`http://host:port`) opens the dashboard.

> **Ports for apps:** the deploy server spawns node/bot apps on ports from `PORT_RANGE` (default `4100-4199`) on `127.0.0.1`. Those ports only need to be reachable from the deploy server itself (loopback), not from outside. If your panel only allows the allocated port to bind, keep `PORT_RANGE` inside the container and access apps through the `/apps/<slug>/` proxy (or the subdomain).

### Pointing a subdomain or proxy at it

- **Subdomain per app (built-in):** set `DEPLOY_DOMAIN=example.com`. A request with `Host: <slug>.example.com` is routed to that app (static served, node/bot proxied). Point a wildcard DNS record `*.example.com` at the server / reverse proxy and forward the original `Host` header.
- **Reverse proxy (nginx / Caddy / Cloudflare):** proxy your domain to `http://127.0.0.1:<PORT>`, keep the `Host` header, and enable WebSocket upgrade + disable buffering for SSE (`proxy_buffering off`). With `DEPLOY_DOMAIN` set, the same proxy can forward `*.example.com` to the deploy server and it will route by Host.
- **Path-based:** apps are always reachable at `https://your-domain/apps/<slug>/`.

---

## Environment variables

| Variable | Default | Meaning |
| --- | --- | --- |
| `PORT` | `3000` | Port the deploy server listens on |
| `BIND` | `0.0.0.0` | Bind address |
| `ADMIN_PASSWORD` | *(unset)* | Dashboard login password; also accepted as an API bearer token. **Set this.** |
| `DEPLOY_TOKEN` | *(unset)* | Alternative token for API clients (`Authorization: Bearer <token>`) and dashboard login |
| `DATA_DIR` | `./data` | Persistent data dir (`apps.json`, `secret`) |
| `APPS_DIR` | `./apps` | Where app files live (`apps/<slug>/`) |
| `PORT_RANGE` | `4100-4199` | Range of ports assigned to node/bot apps |
| `DEPLOY_DOMAIN` | *(unset)* | Enables subdomain routing `<slug>.<DEPLOY_DOMAIN>` |
| `ROOT_APP` | *(unset)* | Slug of an app to serve at the site root `/`; dashboard + API move to `/_deploy` (see below) |
| `PANEL_URL` | *(unset)* | Panel base URL, e.g. `https://panel.example.com` |
| `PANEL_API_KEY` | *(unset)* | Panel client API key |
| `PANEL_SERVER_ID` | *(unset)* | Short server id from the panel URL |
| `PANEL_DAEMON` | `wings` | `wings` or `elytra` — the panel's route family |
| `PANEL_DIR` | `/deploy` | Remote folder on the panel server |
| `PANEL_TIMEOUT_MS` | `45000` | Per-request timeout for panel calls |
| `PANEL_RETRIES` | `3` | Retry attempts for panel **reads** on timeout / 408 / 429 / 5xx |
| `PANEL_RETRY_DELAYS` | `1500,5000,12000` | Backoff delays in ms between read retries |
| `PANEL_LOOP_MS` | `60000` | Background sync interval |
| `PANEL_FIRST_TICK_MS` | `15000` | Delay before first background panel tick |
| `PANEL_APP_MAX_MB` | `100` | Max size of a zipped app uploaded to panel storage |

With `PANEL_URL`, `PANEL_API_KEY` and `PANEL_SERVER_ID` unset, panel storage is a harmless no-op.

---

## Serving one app at the site root (`ROOT_APP`)

By default the dashboard is at `/` and the deploy API at `/api/*`, and apps live at `/apps/<slug>/`. Some apps (for example Ladybug Cloud) use root-absolute asset/API paths like `/css/`, `/js/`, `/api/` and break when served under `/apps/<slug>/`. Setting **`ROOT_APP=<slug>`** puts that app at the site root instead:

- Every request path goes to the `ROOT_APP` app (static served directly, node/bot reverse-proxied with the path untouched, including POST bodies, streaming and WebSocket upgrades), **except**:
  - `/_deploy` and `/_deploy/` — the Ntando Deploy dashboard
  - `/_deploy/api/*` — the deploy API (login is `POST /_deploy/api/login`, logout `POST /_deploy/api/logout`, etc.)
  - `/healthz` — open health check (unchanged)
  - `/apps/<slug>/*` — the per-app proxy still works for every app, including the root app
- **Cookies** are set with `Path=/_deploy` while a root app is active, so the deploy session cookie never clashes with the root app's own cookies (which use `Path=/`).
- **Subdomain routing** (`DEPLOY_DOMAIN`) is unchanged.
- The embedded dashboard uses a `BASE` constant (`'/_deploy'` when active, `''` otherwise) for every API fetch, SSE stream and deploy upload.
- If `ROOT_APP` is set but no app with that slug exists yet, routing stays in the normal mode (dashboard at `/`) until the app is created.
- **Dashboard setting:** the "Root app" card in the dashboard can set/clear the root app at runtime (stored in `data/settings.json`, applied immediately; when it changes the dashboard reloads at the new base). The `ROOT_APP` env var, if set, takes precedence over the stored setting.
- When `ROOT_APP` is unset, everything behaves exactly as before (dashboard at `/`, API at `/api/*`, cookie `Path=/`).

Example: `ROOT_APP=ladybug-cloud` — `https://host/` serves Ladybug Cloud with its `/css/`, `/js/`, `/api/` paths intact, while the deploy dashboard is at `https://host/_deploy` and its API at `https://host/_deploy/api/*`.

## Base-path rewriting under `/apps/<slug>/`

Apps that assume they live at the site root (e.g. Ladybug Cloud: `href="/css/style.css"`, `fetch('/api/...')`, `Location: /next`) are made to work transparently when served under `/apps/<slug>/`:

- For node/bot apps served under `/apps/<slug>/` (not as `ROOT_APP`, not via a subdomain), `text/html` responses are buffered (cap 2 MB) and rewritten: `src`, `href`, `action`, `poster`, `srcset` values starting with `/` get the `/apps/<slug>` prefix (unless they already start with `/apps/`, `//` or `/_deploy`); `url(/...)` in inline style blocks, `style` attributes and `text/css` responses is rewritten too. `Content-Length` is recomputed and other headers are kept.
- A small inline script is injected right after `<head>` that patches `fetch`, `XMLHttpRequest.open`, `EventSource`, `WebSocket` and `history.pushState`/`replaceState` to prefix root-absolute paths at runtime.
- Redirect `Location` headers starting with `/` are rewritten to `/apps/<slug>/...`.
- Static apps served under `/apps/<slug>/` get the same HTML/CSS rewriting.
- The `ROOT_APP` (served at `/`) and subdomain apps are never rewritten. Opt out per app with `"baseRewrite": false` (`PATCH /api/apps/:id` or `POST /api/apps`) or globally with `BASE_REWRITE=0`.

## UI files (`public/`)

The dashboard and landing page are real files served from `public/` — `server.js` no longer embeds HTML/CSS/JS:

| File | Purpose |
| --- | --- |
| `public/dashboard.html` | Dashboard markup (login view + app panel), with `{{AUTHED}}`, `{{BASE}}`, `{{ROOT_APP}}` placeholders |
| `public/dashboard.css` | Dashboard styles (dark theme, orange/amber accent) |
| `public/dashboard.js` | Dashboard logic: login, app list, deploy, env editor, logs SSE, storage card, root-app setting |
| `public/index.html` | Ntando Deploy landing page (title, what it does, link to the dashboard) |
| `public/landing.css` | Landing page styles |
| `public/ntandomods-mark.png` | Ntandomods logo mark (also drawn as inline SVG in the landing page) |

- `renderUI(authed)` reads `public/dashboard.html` from disk (cached in memory, re-read automatically when the file's mtime/size changes), strips the view the visitor does not need, and substitutes `{{AUTHED}}` (`true`/`false`), `{{BASE}}` (`''` or `/_deploy`) and `{{ROOT_APP}}` (slug or empty). The dashboard JS reads `window.ND_AUTHED`, `window.ND_BASE` and `window.ND_ROOT_APP` (set by an inline script) and prefixes every API/SSE/deploy call with `BASE`.
- `renderLanding()` reads `public/index.html` and substitutes `{{BASE}}` so the "Open dashboard" links point to `/` (no root app) or `/_deploy/` (root app active).
- **Static assets:** `GET /static/<file>` when no root app is active, and `GET /_deploy/static/<file>` when a `ROOT_APP` is active, serve files from `public/` with correct MIME types and path-traversal protection.
- **Landing page:** `GET /landing` (or `/_deploy/landing` when a root app is active) serves `public/index.html`. When no root app is active the dashboard stays at `/`; when a root app is active `/` belongs to that app and the dashboard is at `/_deploy`.

## Auth

- `POST /api/login` with `{ "password": "<ADMIN_PASSWORD or DEPLOY_TOKEN>" }` sets an **HttpOnly** session cookie signed with an HMAC secret persisted in `data/secret` (generated on first boot, mode `0600`). Cookie is `SameSite=Lax`, and `Secure` when the request arrived over HTTPS / `X-Forwarded-Proto: https`.
- Every `/api/*` route except `POST /api/login`, `POST /api/logout` and `/api/health` requires a valid session cookie or `Authorization: Bearer <DEPLOY_TOKEN|ADMIN_PASSWORD>`.
- The dashboard at `/` shows only a login screen until authenticated; `/healthz` is always open for uptime probes.
- Repeated failed logins from one IP are throttled briefly (5 failures → 30 s pause).

---

## App model (`data/apps.json`)

```json
{
  "updatedAt": 1735000000000,
  "apps": [
    {
      "id": "app_1a2b3c4d5e",
      "name": "My Site",
      "slug": "my-site",
      "type": "static | node | bot",
      "command": "node index.js",
      "port": 4100,
      "env": { "KEY": "VALUE" },
      "autoRestart": true,
      "createdAt": "2026-01-01T00:00:00.000Z",
      "status": "running | stopped | starting | stopping | crashed",
      "pid": 12345,
      "lastExit": { "code": null, "signal": "SIGTERM", "at": 1735000000000 }
    }
  ]
}
```

Logs are an in-memory ring buffer of the last **500** lines per app (not persisted).

---

## Deploying

1. **Zip / tar.gz upload** — `POST /api/apps/:id/deploy` with the archive as the raw request body (`Content-Type: application/octet-stream`). Unzipped by a tiny pure-JS zip reader (`lib/zip.js`, stored + deflate via `zlib`); `.tar.gz` is also accepted. No `unzip` binary is called. A single common top-level folder is stripped; `..` path traversal entries are dropped.
2. **Git URL** — `POST /api/apps/:id/deploy/git` with `{ "gitUrl": "https://github.com/user/repo.git", "branch": "main" }` (or `POST /api/apps/:id/deploy` with JSON `{ "gitUrl", "branch" }`). Runs `git clone --depth 1 <url> <dir>` (branch optional) if `git` exists on the host; `.git` is removed after cloning.
3. **Starter templates** — `POST /api/apps` with `{ "name", "type", "template" }` where template is `static`, `node` (express-free `http` server answering `hello`), or `bot` (WhatsApp bot stub with a health endpoint). Node/bot apps start immediately.

After a deploy the app is (re)started, `data/apps.json` is saved, and panel storage sync is triggered.

### API overview

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/healthz` | Open health check |
| `POST` | `/api/login` / `/api/logout` | Session cookie login/logout |
| `GET` | `/api/me` | Auth check |
| `GET` / `POST` | `/api/apps` | List / create app |
| `GET` / `PATCH` / `DELETE` | `/api/apps/:id` | Inspect / update (name, command, env, autoRestart) / delete |
| `PUT` | `/api/apps/:id/env` | Replace env `{ "env": { "KEY": "VALUE" } }` |
| `POST` | `/api/apps/:id/start` / `stop` / `restart` | Process control |
| `POST` | `/api/apps/:id/deploy` | Raw zip/tar.gz upload, or JSON `{ gitUrl, branch }` |
| `POST` | `/api/apps/:id/deploy/git` | Git URL deploy |
| `GET` | `/api/apps/:id/logs?lines=200` | Last N log lines |
| `GET` | `/api/apps/:id/logs/stream` | SSE live log stream (`event: log`) |
| `GET` / `PUT` | `/api/settings` | Read / update dashboard settings (`rootApp`) |
| `GET` | `/api/storage/status` | Panel storage state |
| `POST` | `/api/storage/sync` | Force a sync to panel storage |

`:id` accepts the app id or its slug. When a `ROOT_APP` is active, prefix every API path with `/_deploy` (e.g. `/_deploy/api/apps`).

---

## Process supervisor

- Node/bot apps are spawned with `shell: true`, `cwd: apps/<slug>`, and env = process env + app `env` + `PORT` + `APP_SLUG`/`APP_NAME`/`NODE_ENV=production`.
- stdout/stderr are captured line-by-line into the 500-line ring buffer, exposed via the logs API and SSE.
- **Auto-restart**: when `autoRestart` is on and the process exits unexpectedly, it restarts with exponential backoff (500ms → 1s → 2s → 4s → 8s), capped at **5 starts in 5 minutes**, after which the app is marked `crashed`.
- **Stop**: sends `SIGTERM` to the process group, waits 5 s, then `SIGKILL`.
- On server shutdown (`SIGTERM`/`SIGINT`) all managed processes are stopped gracefully.
- Static apps have no process; they are served directly by the deploy server.

---

## Routing

- `/apps/<slug>/*`:
  - **node/bot** → reverse proxy to `http://127.0.0.1:<port>/*` (prefix stripped), forwarding headers (`X-Forwarded-For/Proto/Host/Prefix`), streaming request/response bodies and SSE, and upgrading WebSocket connections.
  - **static** → files from `apps/<slug>/public` (or `apps/<slug>/` when there is no `public/`), with `index.html` for directories and extension-less routes, correct MIME types, and a redirect from `/apps/<slug>` to `/apps/<slug>/`.
- **Subdomain**: with `DEPLOY_DOMAIN` set, `Host: <slug>.<DEPLOY_DOMAIN>` routes to that app on any path.

---

## Panel storage mirror (`lib/panel.js`)

Adapted from Ladybug-Cloud-Platform's `lib/panel-sync.js` with the same retry/timeout resilience and the Wings/Elytra route families (`/api/client/servers/<daemon>/<server>/files/...`).

When `PANEL_URL` + `PANEL_API_KEY` + `PANEL_SERVER_ID` are set:

- **Mirrors** to `PANEL_DIR` (default `/deploy`):
  - `apps.json` — a copy of `data/apps.json`
  - `apps/<slug>.zip` — each app's files (excluding `node_modules/` and `.git/`), zipped with the pure-JS writer
- **When**: on a loop (every 60 s, only when something changed), debounced shortly after changes, and on deploy/stop (via `/api/storage/sync` too).
- **Restore on boot**:
  - `apps.json` — the **newer `updatedAt` wins** (remote newer replaces local; otherwise local is kept and pushed up).
  - app zips — restored **only when the local `apps/<slug>` directory is missing**; existing local files are never overwritten.
- **Resilience**:
  - Reads (`GET`) are retried up to `PANEL_RETRIES` times with backoff on timeout / 408 / 429 / 5xx.
  - Writes are attempted once (upload retried once after 2 s; folder created and retried on 404/400) so a retry can never duplicate a write.
  - A 5xx on a directory listing is **never** treated as "file missing"; only a real 404 is.
  - 401/403 fails fast (no pointless retries) and surfaces in `lastError`.
  - A failed boot restore does not switch storage off — the background loop keeps retrying until the panel answers.
- **Endpoints**: `GET /api/storage/status`, `POST /api/storage/sync`.

### Storage explanation and limits

- **The panel server is not object storage.** It is a VPS/container on your panel account. If that server is suspended, deleted or runs out of credits, the mirror goes with it. **Keep local disk as the primary store** and treat the panel mirror as a backup / restore path for wiped disks.
- Uploads to the panel are limited (typically 100 MB per file); each app zip is capped by `PANEL_APP_MAX_MB` (default 100 MB).
- `node_modules/` and `.git/` are not mirrored; reinstall/re-clone after a restore if needed.
- Logs are in-memory only and are not mirrored.
- A panel that is slow or rate-limiting is tolerated (timeouts + retries), but a sync can take a while; status shows `lastError` and `attempts` when it is struggling.

---

## Security notes

- **Always set `ADMIN_PASSWORD`** (and/or `DEPLOY_TOKEN`) to a long random value. Without it, nobody can log in — but also do not expose the server before it is set.
- `data/secret` signs session cookies. It is created with mode `0600`; keep it private (and it is mirrored inside `apps.json`? no — it is local only; treat `DATA_DIR` as sensitive).
- Deployed apps run **as the same OS user as the deploy server** with full access to the filesystem. Only deploy code you trust. This tool is meant for a single admin/team, not multi-tenant hosting.
- The dashboard and API are protected by the session cookie / bearer token over HTTP; put the server behind HTTPS (panel proxy, Cloudflare, nginx) before exposing it publicly.
- Zip extraction and path handling are traversal-safe (`..` entries dropped, resolved paths must stay inside the app dir), but archives can still contain large content — the 200 MB upload cap applies.
- Git deploys only accept `https://`, `http://`, `ssh://`, `git@`, `file://`, `git://` URLs and reject arguments starting with `-`; branch names are validated.
- Rotate `PANEL_API_KEY` in the panel if it leaks, and update the env var on the deploy server.
- Keep `.env` and `data/` out of version control (see `.gitignore`).

---

## Tests

```bash
npm test
```

`test/deploy.test.js` boots the real server as a child process on a random port with temp `DATA_DIR`/`APPS_DIR`, and checks: healthz, auth (401s, cookie login, bearer token), static template serving, subdomain routing, pure-JS zip deploy (including traversal safety), node template + proxy, env update, logs + SSE, start/stop/restart, auto-restart after crash, bot stub, git deploy (local `file://` repo, skipped if git is missing), panel storage sync to a local mock panel, `lib/panel` put/get round-trip with a 504 retry, delete, boot restore after a simulated disk wipe, newer-wins / missing-dir-only restore rules, and `ROOT_APP` routing (unset → dashboard at `/`; `ROOT_APP=rootapp` → `/` proxies to the app with `/api/ping` and POST bodies, `/_deploy` dashboard, `/_deploy/api/*` with `Path=/_deploy` cookies, `/healthz`, and `/apps/rootapp/` still working), plus the `public/` UI split (dashboard.html/dashboard.css/dashboard.js/index.html/landing.css served statically with mime types, placeholder substitution, traversal blocked, `/landing` links, and no embedded `<style>`/markup left in `server.js`), plus base-path rewriting (HTML/CSS/Location rewritten with the `/apps/<slug>` prefix, shim injected after `<head>`, opt-out, untouched for `ROOT_APP`, static apps rewritten). It prints a pass/fail summary and exits non-zero on failure.
