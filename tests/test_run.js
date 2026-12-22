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
  // Erin 2026-12-20: verdict is the LAST line, ANSI-coloured, and the
  // run view carries verdict + elapsed so the panel never guesses.
  assert.strictEqual(d.run.verdict, 'COMPLETED SUCCESS!!!');
  assert.ok(d.run.elapsedMs >= 0);
  const lastLine = d.output.trimEnd().split('\n').pop();
  assert.match(lastLine, /COMPLETED SUCCESS!!! — rustos show \(exit 0, /);
  assert.ok(lastLine.includes('\x1b[1;32m'), 'success verdict is green ANSI');
  assert.match(d.output, /RUNNING: rustos show/);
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
  // Stopped run: server appends the FAILED verdict as the last line.
  const stopped = await waitStatus(jar, ['killed']);
  assert.strictEqual(stopped.run.verdict, 'COMPLETELY FAILED!!!');
  assert.match(stopped.output.trimEnd().split('\n').pop(),
    /COMPLETELY FAILED!!! — agent-server run \(stopped by human, /);
  r = await post(jar, csrf, '/ui/run/stop', {});
  assert.strictEqual(r.status, 409, 'nothing running now');

  r = await post(jar, csrf, '/ui/run', { repo: 'pluto', action: 'run', dryRun: true });
  assert.strictEqual(r.status, 201);
  const d = await waitStatus(jar, ['done', 'failed']);
  assert.strictEqual(d.run.status, 'done');
  assert.match(d.output, /\+ cargo run --release -p pluto-browser/);
});

test('run: failed action ends COMPLETELY FAILED!!! last line', async () => {
  const jar = await login('erin-tok');
  const csrf = await csrfOf(jar);
  // pluto dir does not exist in the fixture workspace -> exit 1.
  const r = await post(jar, csrf, '/ui/run', { repo: 'pluto', action: 'build' });
  assert.strictEqual(r.status, 201);
  const d = await waitStatus(jar, ['done', 'failed']);
  assert.strictEqual(d.run.status, 'failed');
  assert.strictEqual(d.run.verdict, 'COMPLETELY FAILED!!!');
  const lastLine = d.output.trimEnd().split('\n').pop();
  assert.match(lastLine, /COMPLETELY FAILED!!! — pluto build \(exit 1, /);
  assert.ok(lastLine.includes('\x1b[1;31m'), 'failure verdict is red ANSI');
});

test('ui: ANSI renderer colours safely, strips escapes, \\r overwrites', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'ui.js'), 'utf8');
  const block = src.split('/* ansi-renderer:start */')[1]
    .split('/* ansi-renderer:end */')[0];
  assert.ok(!/innerHTML/.test(block), 'renderer must never use innerHTML');
  const ansiToSegments = new Function(
    block + '; return ansiToSegments;')();
  const segs = ansiToSegments(
    '\x1b[1;32mgreen\x1b[0m plain \x1b[38;5;196mred256\x1b[48;2;1;2;3m bg' +
    '\x1b]8;;http://evil\x07link\x1b]8;;\x07 <script>alert(1)</script>');
  const text = segs.map(x => x.text).join('');
  assert.ok(text.includes('<script>alert(1)</script>'), 'markup stays literal text');
  assert.ok(!text.includes('evil') && !text.includes('\x1b'), 'OSC/escapes stripped');
  assert.strictEqual(segs.find(x => x.text === 'green').style.bold, true);
  assert.ok(segs.find(x => x.text === 'green').style.fg);
  assert.ok(segs.some(x => x.style.fg === 'rgb(255,0,0)'), '256-colour fg');
  assert.ok(segs.some(x => x.style.bg === 'rgb(1,2,3)'), 'truecolour bg');
  const prog = ansiToSegments('10%\r20%\r100%\ndone');
  assert.strictEqual(prog.map(x => x.text).join(''), '100%\ndone');
  const highlightSegments = new Function(
    block + '; return highlightSegments;')();
  const plain = highlightSegments(ansiToSegments(
    '+ cargo test --release\nwarning: unused /home/erin/src/main.rs:42 in 3.5s\n' +
    'error: failed <img src=x onerror=alert(1)>\nCOMPLETED SUCCESS!!!\nCOMPLETELY FAILED!!!'));
  const cls = t => plain.find(x => x.text.includes(t))?.cls;
  assert.strictEqual(cls('cargo test'), 'log-cmd');
  assert.strictEqual(cls('warning'), 'log-warn');
  assert.strictEqual(cls('/home/erin/src/main.rs:42'), 'log-path');
  assert.strictEqual(cls('3.5s'), 'log-num');
  assert.strictEqual(cls('error'), 'log-error');
  assert.strictEqual(cls('COMPLETED SUCCESS!!!'), 'log-verdict-ok');
  assert.strictEqual(cls('COMPLETELY FAILED!!!'), 'log-verdict-bad');
  assert.ok(plain.map(x => x.text).join('').includes('<img src=x onerror=alert(1)>'),
    'plain-log markup stays literal');
  const ansiWins = highlightSegments(ansiToSegments('\x1b[35merror plain\x1b[0m'));
  assert.ok(!ansiWins.some(x => x.cls), 'real ANSI colour wins over syntax layer');
  const css = fs.readFileSync(path.join(__dirname, '..', 'ui.css'), 'utf8');
  for (const c of ['log-cmd','log-error','log-warn','log-verdict-ok','log-verdict-bad'])
    assert.ok(css.includes('.' + c), 'css has ' + c);
});

test('run: last verdict persists across server restart; running restores interrupted (round R)', async () => {
  const jar = await login('erin-tok');
  const csrf = await csrfOf(jar);
  let r = await post(jar, csrf, '/ui/run', { repo: 'rustos', action: 'show' });
  assert.strictEqual(r.status, 201);
  const done = await waitStatus(jar, ['done']);
  assert.strictEqual(done.run.verdict, 'COMPLETED SUCCESS!!!');
  // Persisted into data.json, not just memory.
  const onDisk = JSON.parse(fs.readFileSync(path.join(dir, 'data.json'), 'utf8'));
  assert.strictEqual(onDisk.lastRun.repo, 'rustos');
  assert.strictEqual(onDisk.lastRun.status, 'done');
  assert.match(onDisk.lastRun.output, /COMPLETED SUCCESS!!!/);
  assert.ok(onDisk.lastRun.output.length <= 32768, 'persisted output tail capped');

  // Fresh server process over a copy of the data: reload sees the verdict.
  async function bootCopy(port, mutate) {
    const data = JSON.parse(fs.readFileSync(path.join(dir, 'data.json'), 'utf8'));
    if (mutate) mutate(data);
    const dataPath = path.join(dir, `data-${port}.json`);
    fs.writeFileSync(dataPath, JSON.stringify(data));
    const proc = spawn('node', [path.join(__dirname, '..', 'server.js')], {
      env: { ...process.env, PORT: port,
             AGENT_SERVER_CONFIG: path.join(dir, 'config.json'),
             AGENT_SERVER_DATA: dataPath, ERIN_WORKSPACE: ws },
      stdio: 'ignore' });
    const b = `http://localhost:${port}`;
    for (let i = 0; i < 50; i++) {
      try { await fetch(b + '/health'); break; } catch { await sleep(100); }
    }
    const lr = await fetch(b + '/login', { method: 'POST', redirect: 'manual',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'token=erin-tok&next=%2F' });
    const jar2 = lr.headers.get('set-cookie').split(';')[0];
    const st = await (await fetch(b + '/ui/run/status?since=0',
      { headers: { cookie: jar2 } })).json();
    proc.kill();
    return st;
  }
  const restored = await bootCopy(18775);
  assert.strictEqual(restored.run.status, 'done');
  assert.strictEqual(restored.run.verdict, 'COMPLETED SUCCESS!!!');
  assert.strictEqual(restored.run.repo, 'rustos');
  assert.ok(restored.run.finishedAt, 'finishedAt survives for the finished-ago line');
  assert.match(restored.output.trimEnd().split('\n').pop(),
    /COMPLETED SUCCESS!!! — rustos show/);

  // A run marked running at boot was interrupted by the restart:
  // FAILED verdict last line + audit receipt, never phantom-running.
  const cut = await bootCopy(18776, d => {
    d.lastRun = { id: 'run-cut', repo: 'pluto', action: 'build', by: 'erin',
      startedAt: new Date().toISOString(), finishedAt: null, status: 'running',
      exitCode: null, pull: false, dryRun: false,
      output: 'compiling…\n', totalBytes: 12 };
  });
  assert.strictEqual(cut.run.status, 'interrupted');
  assert.strictEqual(cut.run.verdict, 'COMPLETELY FAILED!!!');
  assert.match(cut.output.trimEnd().split('\n').pop(),
    /COMPLETELY FAILED!!! — pluto build \(interrupted by server restart, /);
  const cutDisk = JSON.parse(fs.readFileSync(path.join(dir, 'data-18776.json'), 'utf8'));
  assert.strictEqual(cutDisk.lastRun.status, 'interrupted');
  assert.ok(cutDisk.audit.some(e => e.event === 'run_interrupted'));
});

test('run: pull-first refuses with show/pull/pull-all, spawns nothing (round BJ)', async () => {
  const jar = await login('erin-tok'), csrf = await csrfOf(jar);
  for (const [repo, action] of [['rustos', 'show'], ['rustos', 'pull'],
                                ['all', 'pull-all']]) {
    const r = await post(jar, csrf, '/ui/run', { repo, action, pull: true });
    assert.strictEqual(r.status, 400, `${repo} ${action} --pull refuses`);
    assert.match((await r.json()).error, /--pull does not combine/);
  }
  const st = await (await fetch(base + '/ui/run/status?since=0',
    { headers: { cookie: jar } })).json();
  assert.ok(!st.run || st.run.status !== 'running', 'nothing spawned');
});
