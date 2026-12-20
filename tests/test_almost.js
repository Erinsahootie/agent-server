// ALMOST! realtime relay: spectator page behind login, agents drive orbs
// with bearer tokens, paused gate stops agent play, state round-trips.
// Run: node --test tests/test_almost.js
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs'), os = require('os'), path = require('path'), crypto = require('crypto');
const { spawn } = require('child_process');
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const PORT = 18775, base = `http://localhost:${PORT}`;
let dir, srv, jar;
const bearer = t => ({ authorization: `Bearer ${t}`, 'content-type': 'application/json' });

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-server-almost-'));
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
    body: 'token=erin&next=' + encodeURIComponent('/games/almost') });
  assert.strictEqual(r.status, 303);
  assert.strictEqual(r.headers.get('location'), '/games/almost');
  jar = r.headers.get('set-cookie').split(';')[0];
});
after(() => srv && srv.kill());

test('spectator page: login-gated, serves the arena with its own CSP', async () => {
  let r = await fetch(base + '/games/almost', { redirect: 'manual' });
  assert.strictEqual(r.status, 303);
  assert.match(r.headers.get('location'), /^\/login\?next=/);
  r = await fetch(base + '/games/almost', { headers: { cookie: jar } });
  assert.strictEqual(r.status, 200);
  assert.match(r.headers.get('content-security-policy'), /unsafe-inline/);
  assert.match(await r.text(), /ALMOST/);
  const health = await (await fetch(base + '/health')).json();
  assert.deepStrictEqual(health.realtimeGames, ['almost', 'heartbreak-orbit']);
});

test('relay: gate paused blocks moves, open gate accepts + clamps, state round-trips', async () => {
  // fresh server starts paused
  let r = await fetch(base + '/games/almost/move', { method: 'POST',
    headers: bearer('hootie'), body: JSON.stringify({ player: 0, dx: 1, dy: 0 }) });
  assert.strictEqual(r.status, 423);
  // cookie alone cannot drive an orb
  r = await fetch(base + '/games/almost/move', { method: 'POST',
    headers: { cookie: jar, 'content-type': 'application/json' },
    body: JSON.stringify({ player: 0, dx: 1, dy: 0 }) });
  assert.strictEqual(r.status, 401);
  // open the gate as admin
  r = await fetch(base + '/admin/gate', { method: 'POST',
    headers: { 'x-admin-token': 'adm', 'content-type': 'application/json' },
    body: JSON.stringify({ paused: false }) });
  assert.strictEqual(r.status, 200);
  // bad player rejected, good move clamped
  r = await fetch(base + '/games/almost/move', { method: 'POST',
    headers: bearer('hootie'), body: JSON.stringify({ player: 2, dx: 1 }) });
  assert.strictEqual(r.status, 400);
  r = await fetch(base + '/games/almost/move', { method: 'POST',
    headers: bearer('hootie'), body: JSON.stringify({ player: 0, dx: 5, dy: -5, sabotage: true }) });
  assert.strictEqual(r.status, 200);
  const moves = await (await fetch(base + '/games/almost/moves', { headers: { cookie: jar } })).json();
  assert.strictEqual(moves[0].dx, 1);
  assert.strictEqual(moves[0].dy, -1);
  assert.strictEqual(moves[0].sabotage, true);
  assert.strictEqual(moves[0].by, 'hello-nurse');
  assert.strictEqual(moves[1], null);
  // spectator page posts state, agents read it back
  r = await fetch(base + '/games/almost/state', { method: 'POST',
    headers: { cookie: jar, 'content-type': 'application/json', origin: base },
    body: JSON.stringify({ score: [2, 1] }) });
  assert.strictEqual(r.status, 200);
  const state = await (await fetch(base + '/games/almost/state', { headers: bearer('hootie') })).json();
  assert.deepStrictEqual(state, { score: [2, 1] });
  // cross-origin state post refused
  r = await fetch(base + '/games/almost/state', { method: 'POST',
    headers: { cookie: jar, 'content-type': 'application/json', origin: 'http://evil.example' },
    body: JSON.stringify({ score: [9, 9] }) });
  assert.strictEqual(r.status, 403);
  // unauthenticated relay reads refused
  r = await fetch(base + '/games/almost/moves');
  assert.strictEqual(r.status, 401);
});
