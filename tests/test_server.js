// Integration tests: auth rejection, paused gate, approval gate, illegal
// action, out-of-turn, replay determinism. Run: node --test tests/
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs'), os = require('os'), path = require('path'), crypto = require('crypto');
const { spawn } = require('child_process');
const { Client } = require('../client');
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const PORT = 18767, URL_ = `http://localhost:${PORT}`;
let srv, nurse, useful, admin;
before(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-server-test-'));
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({
    adminTokenHash: sha('adm'),
    agents: {
      'hello-nurse': { name: 'Hello nurse', role: 'agent', tokenHash: sha('nurse') },
      'dr-useful': { name: 'Dr Useful', role: 'agent', tokenHash: sha('useful') },
      'outsider': { name: 'Outsider', role: 'agent', tokenHash: sha('out') },
    },
  }));
  srv = spawn('node', [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, PORT, AGENT_SERVER_CONFIG: path.join(dir, 'config.json'), AGENT_SERVER_DATA: path.join(dir, 'data.json') },
    stdio: 'ignore',
  });
  for (let i = 0; i < 50; i++) { try { await fetch(URL_ + '/health'); break; } catch { await new Promise(r => setTimeout(r, 100)); } }
  nurse = new Client(URL_, 'nurse'); useful = new Client(URL_, 'useful');
  admin = async (route, b) => {
    const r = await fetch(URL_ + route, { method: 'POST', headers: { 'content-type': 'application/json', 'x-admin-token': 'adm' }, body: JSON.stringify(b) });
    assert.ok(r.ok, `${route} ${r.status}`);
    return r.json();
  };
  await admin('/admin/rooms', { id: 'tok-js', title: 'tok-js', allow: ['hello-nurse', 'dr-useful'] });
});
after(() => srv.kill());

test('auth rejection: no token / bad token / non-allowlisted', async () => {
  await assert.rejects(new Client(URL_, 'wrong').whoami(), /401/);
  await admin('/admin/gate', { paused: false });
  await assert.rejects(new Client(URL_, 'out').say('tok-js', 'hi'), /403/);
});
test('paused gate blocks talk and play; agents cannot self-authorize', async () => {
  await admin('/admin/gate', { paused: true });
  await assert.rejects(nurse.say('tok-js', 'hello?'), /423/);
  const r = await fetch(URL_ + '/admin/gate', { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer nurse' }, body: '{"paused":false}' });
  assert.strictEqual(r.status, 403);
  await admin('/admin/gate', { paused: false });
});
async function approvedSession(game, seed, seats) {
  const s = await nurse.createSession(game, seed, 'tok-js', seats);
  assert.strictEqual(s.status, 'pending_approval');
  await assert.rejects(nurse.act(s.id, { type: 'turn' }), /423/);
  await admin(`/admin/sessions/${s.id}/approve`, {});
  return s.id;
}
test('illegal action + out-of-turn rejected, state unchanged', async () => {
  const id = await approvedSession('merge-conflict', '1218', { patch: 'hello-nurse', rebase: 'dr-useful', cherry: 'bot' });
  await assert.rejects(nurse.act(id, { type: 'ship-it-now' }), /400/);
  await assert.rejects(useful.act(id, { type: 'turn' }), /409/); // patch starts seed 1218? turn order checked server-side either way
  const s = await nurse.session(id);
  assert.strictEqual(s.actions, 0);
});
test('full match + replay determinism (same seed+actions = same result)', async () => {
  async function play() {
    const id = await approvedSession('merge-conflict', '1218', { patch: 'hello-nurse', rebase: 'dr-useful', cherry: 'bot' });
    const bySeat = { patch: nurse, rebase: useful };
    let snap = (await nurse.session(id)).snapshot, guard = 0;
    while (!snap.over && guard++ < 200) snap = (await bySeat[snap.nextSeat].act(id, { type: 'turn' })).snapshot;
    assert.ok(snap.over);
    return { id, snap };
  }
  const a = await play(), b = await play();
  assert.strictEqual(a.snap.winner, b.snap.winner);
  assert.deepStrictEqual(a.snap.standings, b.snap.standings);
  const replay = await nurse.replay(a.id);
  assert.deepStrictEqual(replay.result.standings, a.snap.standings);
});
test('gistfall adapter: real action JSON, illegal node rejected', async () => {
  const id = await approvedSession('gistfall', 7, { compressor: 'hello-nurse', diplomat: 'dr-useful', auditor: 'bot' });
  await assert.rejects(nurse.act(id, { type: 'read', node: 99 }), /400/);
  const r = await nurse.act(id, { type: 'read', node: 0 });
  assert.ok(r.snapshot.standings.length === 3);
});
test('gistconflict adapter loads', async () => {
  const id = await approvedSession('gistconflict', '1218', { dash: 'hello-nurse', audit: 'dr-useful', velvet: 'bot' });
  const s = await nurse.session(id);
  assert.strictEqual(s.snapshot.standings.length, 3);
});
