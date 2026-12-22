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

test('relay state poison guard: deep/wide state 400, last good state survives (round AY)', async () => {
  // State here is {score:[2,1]} from the round-trip test above.
  // Build the deep payload as a string: JSON.stringify of a deep
  // object is itself the RangeError this guard exists to prevent
  // (parse accepts 100k nesting, stringify recurses and throws —
  // one such POST used to poison every later GET /state).
  const nest = d => '{"a":'.repeat(d - 1) + '{"leaf":1}' + '}'.repeat(d - 1);
  const post = (game, body) => fetch(`${base}/games/${game}/state`,
    { method: 'POST', headers: bearer('hootie'), body });
  const get = async game =>
    (await fetch(`${base}/games/${game}/state`, { headers: bearer('hootie') })).json();
  let r = await post('almost', nest(5000));
  assert.strictEqual(r.status, 400, 'deep-nested state refused');
  assert.match((await r.json()).error, /nested too deep/);
  assert.deepStrictEqual(await get('almost'), { score: [2, 1] },
    'last good state still serves after poison attempt');
  // Same guard on the heartbreak relay (shared route).
  r = await post('heartbreak-orbit', nest(5000));
  assert.strictEqual(r.status, 400, 'heartbreak deep state refused');
  assert.match((await get('heartbreak-orbit')).waiting, /heartbreak-orbit/);
  // Wide poison: >10,000 values in one state.
  r = await post('almost', JSON.stringify({ xs: Array(10001).fill(0) }));
  assert.strictEqual(r.status, 400, 'oversized state refused');
  assert.match((await r.json()).error, /too large/);
  assert.deepStrictEqual(await get('almost'), { score: [2, 1] });
  // Boundary: depth 32 accepted, 33 refused; normal state after.
  r = await post('almost', nest(32));
  assert.strictEqual(r.status, 200, 'depth-32 state accepted');
  r = await post('almost', nest(33));
  assert.strictEqual(r.status, 400, 'depth-33 state refused');
  r = await post('almost', JSON.stringify({ score: [3, 1] }));
  assert.strictEqual(r.status, 200);
  assert.deepStrictEqual(await get('almost'), { score: [3, 1] });
  assert.strictEqual((await fetch(base + '/health')).status, 200,
    'server healthy after poison attempts');
});

test('relay move shape: ill-typed/unknown fields refuse, last good move survives (round BD)', async () => {
  // Gate is open and moves[0] holds dx:1, dy:-1, sabotage:true
  // from the round-trip test above.
  const post = (game, body) => fetch(`${base}/games/${game}/move`,
    { method: 'POST', headers: bearer('hootie'),
      body: typeof body === 'string' ? body : JSON.stringify(body) });
  const moves = async game =>
    (await fetch(`${base}/games/${game}/moves`, { headers: bearer('hootie') })).json();
  const almostBefore = await moves('almost');
  assert.strictEqual(almostBefore[0].dx, 1);
  for (const b of [
    { player: 0, dx: '1', dy: 0 },          // string was coerced to a move
    { player: 0, dx: 1 },                   // missing dy silently became 0
    { player: 0, dx: null, dy: 0 },
    { player: 0, dx: true, dy: 0 },
    { player: 0, dx: 0, dy: 0, sabotage: 'false' }, // used to sabotage
    { player: 0, dx: 0, dy: 0, turbo: 1 },  // unknown field
    '{"player":0,"dx":1e999,"dy":0}',        // Infinity via raw JSON
  ]) {
    const r = await post('almost', b);
    assert.strictEqual(r.status, 400, JSON.stringify(b));
    await r.text();
  }
  assert.deepStrictEqual(await moves('almost'), almostBefore,
    'refused moves overwrote nothing');
  // Optional sabotage omitted still defaults false; ranges clamp.
  let r = await post('almost', { player: 1, dx: 5, dy: 0.5 });
  assert.strictEqual(r.status, 200);
  assert.strictEqual((await r.json()).move.sabotage, false);
  // Heartbreak: same shape rule on angle/power/spin.
  r = await post('heartbreak-orbit', { player: 1, angle: 30, power: 50, spin: 0.5 });
  assert.strictEqual(r.status, 200);
  const hbBefore = await moves('heartbreak-orbit');
  for (const b of [
    { player: 1, angle: '30', power: 50 },   // isFinite("30") used to pass
    { player: 1, angle: 30 },                // missing power
    { player: 1, angle: 30, power: true },
    { player: 1, angle: 30, power: 50, spin: '0' },
    { player: 1, angle: 30, power: 50, dx: 1 }, // almost field, wrong game
    '{"player":1,"angle":0,"power":1e999}',
  ]) {
    const rr = await post('heartbreak-orbit', b);
    assert.strictEqual(rr.status, 400, JSON.stringify(b));
    await rr.text();
  }
  assert.deepStrictEqual(await moves('heartbreak-orbit'), hbBefore,
    'refused commits overwrote nothing');
  // Optional spin omitted still defaults 0.
  r = await post('heartbreak-orbit', { player: 0, angle: -90, power: 10 });
  assert.strictEqual(r.status, 200);
  assert.strictEqual((await r.json()).move.spin, 0);
});
