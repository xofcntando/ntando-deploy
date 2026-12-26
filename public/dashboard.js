(function () {
  var AUTHED = window.ND_AUTHED === true;
  var BASE = window.ND_BASE || '';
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

  function setStats() {
    var running = state.apps.filter(function (a) { return a.status === 'running'; }).length;
    var bad = state.apps.filter(function (a) { return a.status === 'crashed'; }).length;
    if ($('stat-apps')) { $('stat-apps').textContent = state.apps.length; $('stat-running').textContent = running; $('stat-attention').textContent = bad; }
  }

  function renderApps() {
    var list = $('app-list');
    $('app-count').textContent = state.apps.length + ' app' + (state.apps.length === 1 ? '' : 's');
    if (!state.apps.length) {
      list.innerHTML = '<div class="empty">Nothing is deployed yet. Create an app above, or deploy a zip or Git URL.</div>';
      setStats();
      return;
    }
    list.innerHTML = state.apps.map(function (a) {
      var pillCls = statusClass(a.status);
      var active = a.id === state.selectedId ? ' active' : '';
      var sub = a.type + ' | ' + (a.type === 'static' ? 'served directly' : ('port ' + (a.port || '-') + ' | ' + esc(a.command))) + ' | /apps/' + esc(a.slug) + '/';
      return '<div class="app-row is-' + esc(a.status) + active + '" data-id="' + esc(a.id) + '">' +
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
    setStats();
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
      $('env-editor').value = Object.keys(app.env || {}).map(function (k) { return k + '=' + app.env[k]; }).join('\n');
    }
    if (document.activeElement !== $('domains-input')) $('domains-input').value = (app.domains || []).join(', ');
    $('domains-hint').textContent = app.domain ? 'Also served at ' + app.domain + '. ' : 'Point the domain at this server first, then add it here.';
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
      line.textContent = '[' + new Date(e.t).toLocaleTimeString() + '] [' + e.s + '] ' + e.m + '\n';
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

  $('btn-save-domains').addEventListener('click', function () {
    var a = selectedApp();
    if (!a) return;
    var list = $('domains-input').value.split(/[\s,]+/).filter(Boolean);
    api('/api/apps/' + encodeURIComponent(a.id), { method: 'PATCH', body: JSON.stringify({ domains: list }) })
      .then(function () { $('domains-msg').textContent = 'Saved. Each domain now opens this app at its root.'; return loadApps(); })
      .catch(function (e) { $('domains-msg').textContent = e.message; });
  });

  $('btn-save-env').addEventListener('click', function () {
    var a = selectedApp();
    if (!a) return;
    var env = {};
    var bad = null;
    $('env-editor').value.split(/\r?\n/).forEach(function (line) {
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
