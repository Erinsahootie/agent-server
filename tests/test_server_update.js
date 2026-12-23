// Server self-update + health (Erin 2026-12-23): human+CSRF+confirm,
// refused while a Run job executes, updater script fixture only.
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs'), os = require('os'), path = require('path'), crypto = require('crypto');
const { spawn, execFileSync } = require('child_process');
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const sleep = ms => new Promise(r => setTimeout(r, ms));
let dir, srv, base, marker;

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-server-update-'));
  const ws = path.join(dir, 'Workspace');
  fs.mkdirSync(path.join(ws, 'agent-server'), { recursive: true });
  fs.writeFileSync(path.join(ws, 'agent-server', 'server.js'),
    'setInterval(() => {}, 1000);\n'); // sleepy Run fixture
  marker = path.join(dir, 'updated.marker');
  const fixture = path.join(dir, 'fake-update.sh');
  fs.writeFileSync(fixture, `#!/usr/bin/env bash\necho ran > ${JSON.stringify(marker)}\n`);
  const configPath = path.join(dir, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify({
    adminTokenHash: sha('adm'),
    agents: {
      erin: { name: 'Erin', role: 'human', tokenHash: sha('erin-tok') },
      watcher: { name: 'Watcher', role: 'spectator', tokenHash: sha('watch-tok') },
    },
  }));
  fs.writeFileSync(path.join(dir, 'data.json'), JSON.stringify({
    gate: { paused: false },
    rooms: { standup: { id: 'standup', title: 'Daily standup', allow: [] } },
    messages: [], sessions: {}, presence: {}, tasks: {}, locks: {},
    standup: [], audit: [],
  }));
  base = 'http://localhost:18775';
  srv = spawn('node', [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, PORT: 18775, AGENT_SERVER_CONFIG: configPath,
           AGENT_SERVER_DATA: path.join(dir, 'data.json'),
           ERIN_WORKSPACE: ws,
           AGENT_SERVER_UPDATE_SCRIPT: fixture,
           AGENT_SERVER_UPDATE_LAUNCHER: 'direct' },
    stdio: 'ignore',
  });
  for (let i = 0; i < 50; i++) { try { await fetch(base + '/health'); return; } catch { await sleep(100); } }
  throw new Error('server did not start');
});
after(() => srv && srv.kill());

async function login(token) {
  const r = await fetch(base + '/login', { method: 'POST', redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: 'token=' + token + '&next=%2F' });
  assert.strictEqual(r.status, 303);
  return r.headers.get('set-cookie').split(';')[0];
}
const csrfOf = async jar =>
  (await (await fetch(base + '/ui/state', { headers: { cookie: jar } })).json()).csrf;
const post = (jar, csrf, route, body) => fetch(base + route, { method: 'POST',
  headers: { cookie: jar, 'content-type': 'application/json',
             ...(csrf ? { 'x-csrf-token': csrf } : {}) },
  body: JSON.stringify(body) });

test('health shows ok, boot id, uptime, update status', async () => {
  const h = await (await fetch(base + '/health')).json();
  assert.strictEqual(h.ok, true);
  assert.ok(h.bootId && h.bootAt && h.uptimeSec >= 0);
  const jar = await login('erin-tok');
  const d = await (await fetch(base + '/ui/server-update', { headers: { cookie: jar } })).json();
  assert.strictEqual(d.health.ok, true);
  assert.strictEqual(d.health.persistenceOk, true);
  assert.strictEqual(d.canUpdate, true);
  assert.strictEqual(d.runRunning, false);
});

test('update needs human + CSRF + explicit confirm', async () => {
  const watch = await login('watch-tok');
  let r = await post(watch, await csrfOf(watch), '/ui/server-update', { confirm: true });
  assert.strictEqual(r.status, 403, 'spectator refused');
  const jar = await login('erin-tok');
  const csrf = await csrfOf(jar);
  r = await post(jar, null, '/ui/server-update', { confirm: true });
  assert.strictEqual(r.status, 403, 'CSRF required');
  r = await post(jar, csrf, '/ui/server-update', {});
  assert.strictEqual(r.status, 400, 'confirm required');
  r = await post(jar, csrf, '/ui/server-update', { confirm: true, extra: 1 });
  assert.strictEqual(r.status, 400, 'unknown field refused');
  assert.ok(!fs.existsSync(marker), 'updater not run yet');
});

test('update refused while a Run job executes, then runs', async () => {
  const jar = await login('erin-tok');
  const csrf = await csrfOf(jar);
  let r = await post(jar, csrf, '/ui/run', { repo: 'agent-server', action: 'run' });
  assert.strictEqual(r.status, 201);
  await sleep(200);
  r = await post(jar, csrf, '/ui/server-update', { confirm: true });
  assert.strictEqual(r.status, 409, 'busy Run blocks update');
  assert.match((await r.json()).error, /Run job is executing/);
  r = await post(jar, csrf, '/ui/run/stop', {});
  assert.strictEqual(r.status, 200);
  await sleep(200);
  r = await post(jar, csrf, '/ui/server-update', { confirm: true });
  assert.strictEqual(r.status, 202);
  for (let i = 0; i < 30 && !fs.existsSync(marker); i++) await sleep(100);
  assert.ok(fs.existsSync(marker), 'updater script ran');
  const audit = await (await fetch(base + '/ui/audit?q=event:server_update_started',
    { headers: { cookie: jar } })).json();
  assert.ok(audit.entries.length >= 1, 'audit receipt lands');
});

test('update-server.sh syntax + skip-restart verdict in a git fixture', () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'update-fixture-'));
  execFileSync('git', ['init', '-q', repo]);
  execFileSync('git', ['-C', repo, 'config', 'user.email', 't@t']);
  execFileSync('git', ['-C', repo, 'config', 'user.name', 't']);
  fs.copyFileSync(path.join(__dirname, '..', 'update-server.sh'), path.join(repo, 'update-server.sh'));
  fs.writeFileSync(path.join(repo, 'server.js'), 'console.log(1);\n');
  fs.writeFileSync(path.join(repo, 'ui.js'), 'console.log(2);\n');
  fs.mkdirSync(path.join(repo, 'erin-menu'));
  fs.writeFileSync(path.join(repo, 'erin-menu', 'erin.sh'), '#!/usr/bin/env bash\n');
  execFileSync('git', ['-C', repo, 'add', '-A']);
  execFileSync('git', ['-C', repo, 'commit', '-qm', 'fixture']);
  // No upstream: pull must fail honestly and NOT restart.
  const out = (() => { try {
    return execFileSync('bash', [path.join(repo, 'update-server.sh')],
      { env: { ...process.env, AGENT_SERVER_DIR: repo, AGENT_SERVER_UPDATE_SKIP_RESTART: '1' },
        encoding: 'utf8' });
  } catch (e) { return String(e.stdout || '') + String(e.stderr || ''); } })();
  const log = fs.readFileSync(path.join(repo, '.server-update.log'), 'utf8');
  assert.match(log, /COMPLETELY FAILED!!! git pull refused/);
  const st = JSON.parse(fs.readFileSync(path.join(repo, '.server-update.json'), 'utf8'));
  assert.strictEqual(st.state, 'failed');
});
