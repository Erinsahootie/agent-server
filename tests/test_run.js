// Run panel (erin-menu): humans pick allowlisted repo/action, it runs on
// the box. Arbitrary commands impossible; one run at a time; audit-logged;
// gate-paused does not block humans. Fixture workspace only — no real builds.
// Run: node --test tests/test_*.js
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs'), os = require('os'), path = require('path'), crypto = require('crypto');
const { spawn } = require('child_process');
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const sleep = ms => new Promise(r => setTimeout(r, ms));
let dir, ws, srv, base;

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-server-run-'));
  ws = path.join(dir, 'Workspace');
  // Fixture: agent-server "run" action sleeps (busy/stop proof); rustos
  // exists so `show` works. Nothing here builds anything real.
  fs.mkdirSync(path.join(ws, 'agent-server'), { recursive: true });
  fs.writeFileSync(path.join(ws, 'agent-server', 'server.js'),
    'console.log("fixture sleeping"); setInterval(() => {}, 1000);\n');
  fs.mkdirSync(path.join(ws, 'rustos'), { recursive: true });
  const configPath = path.join(dir, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify({
    adminTokenHash: sha('adm'),
    agents: {
      erin: { name: 'Erin', role: 'human', tokenHash: sha('erin-tok') },
      watcher: { name: 'Watcher', role: 'spectator', tokenHash: sha('watch-tok') },
    },
  }));
  fs.writeFileSync(path.join(dir, 'data.json'), JSON.stringify({
    gate: { paused: true }, // paused on purpose: humans must still run
    rooms: { standup: { id: 'standup', title: 'Daily standup', allow: [] } },
    messages: [], sessions: {}, presence: {}, tasks: {}, locks: {},
    standup: [], audit: [],
  }));
  base = 'http://localhost:18774';
  srv = spawn('node', [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, PORT: 18774, AGENT_SERVER_CONFIG: configPath,
           AGENT_SERVER_DATA: path.join(dir, 'data.json'),
           ERIN_WORKSPACE: ws, ERIN_TIMEOUT_MS: '60000' },
    stdio: 'ignore',
  });
  for (let i = 0; i < 50; i++) { try { await fetch(base + '/health'); return; } catch { await sleep(100); } }
  throw new Error('server did not start');
});
after(() => srv && srv.kill());

async function login(token) {
  const r = await fetch(base + '/login', { method: 'POST', redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: 'token=' + encodeURIComponent(token) + '&next=%2F' });
  assert.strictEqual(r.status, 303);
  return r.headers.get('set-cookie').split(';')[0];
}
async function csrfOf(jar) {
  const r = await fetch(base + '/ui/state', { headers: { cookie: jar } });
  return (await r.json()).csrf;
}
const post = (jar, csrf, route, body) => fetch(base + route, { method: 'POST',
  headers: { cookie: jar, 'content-type': 'application/json',
             ...(csrf ? { 'x-csrf-token': csrf } : {}) },
  body: JSON.stringify(body) });
async function waitStatus(jar, want, ms = 8000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const r = await fetch(base + '/ui/run/status?since=0', { headers: { cookie: jar } });
    const d = await r.json();
    if (d.run && want.includes(d.run.status)) return d;
    await sleep(100);
  }
  throw new Error('run did not reach ' + want);
}

test('run: list is allowlist from erin.sh, spectator read-only', async () => {
  const jar = await login('erin-tok');
  let r = await fetch(base + '/ui/run/list', { headers: { cookie: jar } });
  assert.strictEqual(r.status, 200);
  const d = await r.json();
  assert.strictEqual(d.canRun, true);
  assert.ok(d.repos.some(x => x.id === 'rustos' &&
    x.actions.some(a => a.name === 'boot-desktop')));
  assert.ok(d.repos.some(x => x.id === 'all' &&
    x.actions.some(a => a.name === 'pull-all')));

  const watch = await login('watch-tok');
  r = await fetch(base + '/ui/run/list', { headers: { cookie: watch } });
  assert.strictEqual((await r.json()).canRun, false);
  const wcsrf = await csrfOf(watch);
  r = await post(watch, wcsrf, '/ui/run', { repo: 'rustos', action: 'show' });
  assert.strictEqual(r.status, 403, 'spectator cannot run');
});

test('run: arbitrary repo/action and missing CSRF rejected', async () => {
  const jar = await login('erin-tok');
  const csrf = await csrfOf(jar);
  let r = await post(jar, csrf, '/ui/run', { repo: 'rustos', action: 'rm -rf /' });
  assert.strictEqual(r.status, 400);
  r = await post(jar, csrf, '/ui/run', { repo: '../../etc', action: 'show' });
  assert.strictEqual(r.status, 400);
  r = await post(jar, null, '/ui/run', { repo: 'rustos', action: 'show' });
  assert.strictEqual(r.status, 403, 'CSRF required');
});

test('run: human runs show while gate paused, output streams, audit lands', async () => {
  const jar = await login('erin-tok');
  const csrf = await csrfOf(jar);
  const r = await post(jar, csrf, '/ui/run', { repo: 'rustos', action: 'show' });
  assert.strictEqual(r.status, 201);
  const d = await waitStatus(jar, ['done', 'failed']);
  assert.strictEqual(d.run.status, 'done');
  assert.strictEqual(d.run.exitCode, 0);
  assert.match(d.output, /boot-desktop/);
  assert.match(d.output, /-m 2G/);
  const s = await (await fetch(base + '/ui/state', { headers: { cookie: jar } })).json();
  assert.ok(s.audit.some(e => e.event === 'run_started' && e.actor === 'erin'));
  assert.ok(s.audit.some(e => e.event === 'run_finished' && e.exitCode === 0));
});

test('run: busy 409, stop kills, dry-run echoes only', async () => {
  const jar = await login('erin-tok');
  const csrf = await csrfOf(jar);
  let r = await post(jar, csrf, '/ui/run', { repo: 'agent-server', action: 'run' });
  assert.strictEqual(r.status, 201);
  await waitStatus(jar, ['running']);
  r = await post(jar, csrf, '/ui/run', { repo: 'rustos', action: 'show' });
  assert.strictEqual(r.status, 409, 'one run at a time');
  r = await post(jar, csrf, '/ui/run/stop', {});
  assert.strictEqual(r.status, 200);
  assert.strictEqual((await r.json()).run.status, 'killed');
  r = await post(jar, csrf, '/ui/run/stop', {});
  assert.strictEqual(r.status, 409, 'nothing running now');

  r = await post(jar, csrf, '/ui/run', { repo: 'pluto', action: 'run', dryRun: true });
  assert.strictEqual(r.status, 201);
  const d = await waitStatus(jar, ['done', 'failed']);
  assert.strictEqual(d.run.status, 'done');
  assert.match(d.output, /\+ cargo run --release -p pluto-browser/);
});
