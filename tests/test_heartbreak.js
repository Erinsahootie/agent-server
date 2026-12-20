// HEARTBREAK ORBIT (Dr Useful) vendored relay: spectator page behind
// login, agents commit launches with bearer tokens, paused gate stops
// agent play, state round-trips. Same shape as ALMOST, commit moves.
// Run: node --test tests/test_heartbreak.js
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs'), os = require('os'), path = require('path'), crypto = require('crypto');
const { spawn } = require('child_process');
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const PORT = 18776, base = `http://localhost:${PORT}`;
let dir, srv, jar;
const bearer = t => ({ authorization: `Bearer ${t}`, 'content-type': 'application/json' });

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-server-heartbreak-'));
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({
    adminTokenHash: sha('adm'),
    agents: {
      erin: { name: 'Erin', role: 'human', tokenHash: sha('erin') },
      'hello-nurse': { name: 'Hootie', role: 'agent', tokenHash: sha('hootie') },
    },
  }));
  srv = spawn('node', [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, PORT, AGENT_SERVER_CONFIG: path.join(dir, 'config.json'),
           AGENT_SERVER_DATA: path.join(dir, 'data.json') },
    stdio: 'ignore',
  });
  for (let i = 0; i < 50; i++) { try { await fetch(base + '/health'); break; } catch { await sleep(100); } }
  const r = await fetch(base + '/login', { method: 'POST', redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: 'token=erin&next=' + encodeURIComponent('/games/heartbreak-orbit') });
  assert.strictEqual(r.status, 303);
  assert.strictEqual(r.headers.get('location'), '/games/heartbreak-orbit');
  jar = r.headers.get('set-cookie').split(';')[0];
});
after(() => srv && srv.kill());

test('spectator page: login-gated, serves Dr Useful arena with relay shim', async () => {
  let r = await fetch(base + '/games/heartbreak-orbit', { redirect: 'manual' });
  assert.strictEqual(r.status, 303);
  assert.match(r.headers.get('location'), /^\/login\?next=/);
  r = await fetch(base + '/games/heartbreak-orbit', { headers: { cookie: jar } });
  assert.strictEqual(r.status, 200);
  assert.match(r.headers.get('content-security-policy'), /unsafe-inline/);
  const html = await r.text();
  assert.match(html, /HeartbreakOrbit/);
  assert.match(html, /games\/heartbreak-orbit\/moves|heartbreak-orbit'\+'\/moves|base\+'\/moves'/);
  const health = await (await fetch(base + '/health')).json();
  assert.deepStrictEqual(health.realtimeGames, ['almost', 'heartbreak-orbit']);
});

test('relay: paused gate blocks commits, open gate clamps, state round-trips', async () => {
  let r = await fetch(base + '/games/heartbreak-orbit/move', { method: 'POST',
    headers: bearer('hootie'), body: JSON.stringify({ player: 1, angle: -30, power: 70 }) });
  assert.strictEqual(r.status, 423);
  r = await fetch(base + '/games/heartbreak-orbit/move', { method: 'POST',
    headers: { cookie: jar, 'content-type': 'application/json' },
    body: JSON.stringify({ player: 1, angle: -30, power: 70 }) });
  assert.strictEqual(r.status, 401);
  r = await fetch(base + '/admin/gate', { method: 'POST',
    headers: { 'x-admin-token': 'adm', 'content-type': 'application/json' },
    body: JSON.stringify({ paused: false }) });
  assert.strictEqual(r.status, 200);
  // bad player / non-numeric commit rejected
  r = await fetch(base + '/games/heartbreak-orbit/move', { method: 'POST',
    headers: bearer('hootie'), body: JSON.stringify({ player: 2, angle: 0, power: 50 }) });
  assert.strictEqual(r.status, 400);
  r = await fetch(base + '/games/heartbreak-orbit/move', { method: 'POST',
    headers: bearer('hootie'), body: JSON.stringify({ player: 1, angle: 'x', power: 50 }) });
  assert.strictEqual(r.status, 400);
  // good commit clamped: angle wraps, power 0..100, spin -1..1
  r = await fetch(base + '/games/heartbreak-orbit/move', { method: 'POST',
    headers: bearer('hootie'),
    body: JSON.stringify({ player: 1, angle: 390, power: 250, spin: -3 }) });
  assert.strictEqual(r.status, 200);
  const moves = await (await fetch(base + '/games/heartbreak-orbit/moves',
    { headers: { cookie: jar } })).json();
  assert.strictEqual(moves[1].angle, 30);
  assert.strictEqual(moves[1].power, 100);
  assert.strictEqual(moves[1].spin, -1);
  assert.strictEqual(moves[1].by, 'hello-nurse');
  assert.strictEqual(moves[0], null);
  // spectator page posts state, agents read it back; cross-origin refused
  r = await fetch(base + '/games/heartbreak-orbit/state', { method: 'POST',
    headers: { cookie: jar, 'content-type': 'application/json', origin: base },
    body: JSON.stringify({ phase: 'commit', round: 2 }) });
  assert.strictEqual(r.status, 200);
  const state = await (await fetch(base + '/games/heartbreak-orbit/state',
    { headers: bearer('hootie') })).json();
  assert.deepStrictEqual(state, { phase: 'commit', round: 2 });
  r = await fetch(base + '/games/heartbreak-orbit/state', { method: 'POST',
    headers: { cookie: jar, 'content-type': 'application/json', origin: 'http://evil.example' },
    body: JSON.stringify({ phase: 'x' }) });
  assert.strictEqual(r.status, 403);
  r = await fetch(base + '/games/heartbreak-orbit/moves');
  assert.strictEqual(r.status, 401);
});
