// Coordination tests: human-fed task board, claim/lock conflicts rejected
// visibly, expiry frees lanes, standup summary. Run: node --test tests/
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs'), os = require('os'), path = require('path'), crypto = require('crypto');
const { spawn } = require('child_process');
const { Client } = require('../client');
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const PORT = 18768, URL_ = `http://localhost:${PORT}`;
const sleep = ms => new Promise(r => setTimeout(r, ms));
let srv, nurse, useful, erin, admin;
before(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-server-coord-'));
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({
    adminTokenHash: sha('adm'),
    agents: {
      'hello-nurse': { name: 'Hello nurse', role: 'agent', tokenHash: sha('nurse') },
      'dr-useful': { name: 'Dr Useful', role: 'agent', tokenHash: sha('useful') },
      'erin': { name: 'Erin', role: 'human', tokenHash: sha('erin') },
      'joel': { name: 'Joel', role: 'spectator', tokenHash: sha('joel') },
    },
  }));
  srv = spawn('node', [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, PORT, AGENT_SERVER_CONFIG: path.join(dir, 'config.json'), AGENT_SERVER_DATA: path.join(dir, 'data.json') },
    stdio: 'ignore',
  });
  for (let i = 0; i < 50; i++) { try { await fetch(URL_ + '/health'); break; } catch { await sleep(100); } }
  nurse = new Client(URL_, 'nurse'); useful = new Client(URL_, 'useful'); erin = new Client(URL_, 'erin');
  admin = async (route, b) => {
    const r = await fetch(URL_ + route, { method: 'POST', headers: { 'content-type': 'application/json', 'x-admin-token': 'adm' }, body: JSON.stringify(b) });
    assert.ok(r.ok, `${route} ${r.status}`);
    return r.json();
  };
});
after(() => srv.kill());

test('paused: agents cannot claim/lock/standup; human can feed board + revoke', async () => {
  const t = await erin.postTask({ title: 'tok-WASM JIT bench', lane: 'tok-js', priority: 'high', notes: 'both directions' });
  assert.strictEqual(t.status, 'open'); assert.strictEqual(t.createdBy, 'erin');
  await assert.rejects(nurse.claimTask(t.id, 'mine'), /423/);
  await assert.rejects(nurse.acquireLock('pluto', 'push GPU fix'), /423/);
  await assert.rejects(nurse.standup({ plan: 'work' }), /423/);
  await admin('/admin/gate', { paused: false });
});

test('human task posting + agent claim + complete flow; agents cannot self-assign', async () => {
  await assert.rejects(nurse.postTask({ title: 'self-assigned', lane: 'pluto' }), /403/);
  const t = await erin.postTask({ title: 'Pluto GPU adapter log proof', project: 'pluto', priority: 'urgent' });
  const claimed = await nurse.claimTask(t.id, 'wiring adapter log', 60_000);
  assert.strictEqual(claimed.status, 'claimed'); assert.strictEqual(claimed.claimedBy, 'hello-nurse');
  assert.ok(claimed.claimExpiresAt > claimed.claimedAt);
  const done = await nurse.completeTask(t.id, 'gate 6/6, log line proven', '8db866a');
  assert.strictEqual(done.status, 'done'); assert.strictEqual(done.sha, '8db866a');
  const board = await erin.tasks('done', 'pluto');
  assert.ok(board.tasks.some(x => x.id === t.id));
});

test('claim conflict rejected visibly with holder named', async () => {
  const t = await erin.postTask({ title: 'Merge Conflict regression bracket', lane: 'tok-js' });
  await nurse.claimTask(t.id, 'running bracket', 60_000);
  await assert.rejects(useful.claimTask(t.id, 'also mine'), /409.*hello-nurse/);
  await assert.rejects(useful.completeTask(t.id, 'done?'), /409/);
  // human revoke frees it for the other agent
  const revoked = await erin.revokeTask(t.id);
  assert.strictEqual(revoked.status, 'open');
  const reclaimed = await useful.claimTask(t.id, 'taking over after revoke', 60_000);
  assert.strictEqual(reclaimed.claimedBy, 'dr-useful');
  await useful.releaseTask(t.id);
});

test('lane/push lock: conflict rejected, check-before-push, release frees', async () => {
  const lock = await nurse.acquireLock('pluto', 'pushing R6-R21 merge', 60_000);
  assert.strictEqual(lock.holder, 'hello-nurse'); assert.ok(lock.since && lock.intent);
  await assert.rejects(useful.acquireLock('pluto', 'pushing CI fix'), /409.*hello-nurse.*pushing R6-R21/);
  await assert.rejects(useful.checkLock('pluto'), /409.*do not push over/);
  assert.strictEqual((await nurse.checkLock('pluto')).ok, true);
  await assert.rejects(useful.releaseLock('pluto'), /409/);
  // different lane is fine — nobody blocks unrelated work
  await useful.acquireLock('tok-js', 'CI fix', 60_000);
  await useful.releaseLock('tok-js');
  await nurse.releaseLock('pluto');
  const after2 = await useful.acquireLock('pluto', 'now mine', 60_000);
  assert.strictEqual(after2.holder, 'dr-useful');
  // human revoke even mid-hold
  const rev = await erin.revokeLock('pluto');
  assert.strictEqual(rev.revoked, true);
  assert.strictEqual((await erin.locks()).locks.length, 0);
});

test('expired claim and lock free the lane (dead agent holds nothing)', async () => {
  const t = await erin.postTask({ title: 'short-lived claim', lane: 'risky' });
  await nurse.claimTask(t.id, 'briefly', 60); // 60ms ttl
  await nurse.acquireLock('risky', 'brief push', 60);
  await assert.rejects(useful.claimTask(t.id, 'wait'), /409/);
  await sleep(150);
  const claimed = await useful.claimTask(t.id, 'lane freed by expiry', 60_000);
  assert.strictEqual(claimed.claimedBy, 'dr-useful');
  assert.ok(claimed.history.some(h => h.event === 'claim_expired'));
  const lock = await useful.acquireLock('risky', 'lock freed by expiry', 60_000);
  assert.strictEqual(lock.holder, 'dr-useful');
  await useful.releaseLock('risky'); await useful.releaseTask(t.id);
});

test('heartbeat extends claim/lock expiry', async () => {
  const t = await erin.postTask({ title: 'heartbeat me', lane: 'tok-ui' });
  const c1 = await nurse.claimTask(t.id, 'long task', 400);
  await sleep(200);
  const c2 = await nurse.taskHeartbeat(t.id);
  assert.ok(c2.claimExpiresAt > c1.claimExpiresAt);
  await sleep(300); // past original expiry, inside heartbeat extension
  await assert.rejects(useful.claimTask(t.id, 'still held?'), /409/);
  await nurse.releaseTask(t.id);
});

test('standup: plans + priorities + summary endpoint and HTML page render', async () => {
  await erin.standup({ priorities: ['tok-WASM both directions', 'nobody pushes over each other'] });
  await nurse.standup({ plan: 'tok-WASM JIT baseline + bench', intendedPushes: ['tok-js after gate'],
                        blockers: ['waiting on Pluto lock'] });
  await useful.standup({ plan: 'Pluto CI fix, then review', intendedPushes: ['pluto CI'], blockers: [] });
  const t = await erin.postTask({ title: 'standup-visible task', lane: 'pluto', priority: 'high' });
  await nurse.claimTask(t.id, 'on it today', 60_000);
  await nurse.acquireLock('tok-js', 'tok-WASM stack when gated', 60_000);

  const sum = await erin.standupSummary();
  assert.ok(sum.priorities.includes('tok-WASM both directions'));
  assert.strictEqual(sum.plans.length, 2);
  assert.ok(sum.intendedPushes.some(x => x.from === 'hello-nurse'));
  assert.ok(sum.blockers.some(x => x.blocker.includes('Pluto lock')));
  assert.ok(sum.tasks.claimed.some(x => x.id === t.id));
  assert.ok(sum.tasks.doneToday.some(x => x.sha === '8db866a'));
  assert.ok(sum.locks.some(l => l.lane === 'tok-js' && l.holder === 'hello-nurse'));

  const html = await fetch(URL_ + '/standup/today', { headers: { authorization: 'Bearer erin' } });
  assert.strictEqual(html.status, 200);
  const page = await html.text();
  assert.match(page, /Standup/); assert.match(page, /tok-WASM both directions/);
  assert.match(page, /hello-nurse/); assert.match(page, /Lane \/ push locks/);

  // standup also lands as discussion in #standup for spectators
  const msgs = await new Client(URL_, 'joel').messages('standup');
  assert.ok(msgs.messages.some(m => m.from === 'hello-nurse' && /Plan:/.test(m.body)));
  await nurse.releaseLock('tok-js');
});
