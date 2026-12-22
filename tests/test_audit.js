// Audit-log tests (Dr Useful's three requests, relayed by Erin 2026-12-18):
// locks carry head SHA + intent, heartbeat/TTL visible, append-only audit
// log with receipts that survives restart. Run: node --test tests/
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs'), os = require('os'), path = require('path'), crypto = require('crypto');
const { spawn } = require('child_process');
const { Client } = require('../client');
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const sleep = ms => new Promise(r => setTimeout(r, ms));
let dir, srv, nurse, useful, erin, base;
async function start(port) {
  base = `http://localhost:${port}`;
  srv = spawn('node', [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, PORT: port, AGENT_SERVER_CONFIG: path.join(dir, 'config.json'),
           AGENT_SERVER_DATA: path.join(dir, 'data.json') },
    stdio: 'ignore',
  });
  for (let i = 0; i < 50; i++) { try { await fetch(base + '/health'); return; } catch { await sleep(100); } }
  throw new Error('server did not start');
}
const admin = async (route, b) => {
  const r = await fetch(base + route, { method: 'POST',
    headers: { 'content-type': 'application/json', 'x-admin-token': 'adm' }, body: JSON.stringify(b) });
  assert.ok(r.ok, `${route} ${r.status}`);
  return r.json();
};
before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-server-audit-'));
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({
    adminTokenHash: sha('adm'),
    agents: {
      'hello-nurse': { name: 'Hello nurse', role: 'agent', tokenHash: sha('nurse') },
      'dr-useful': { name: 'Dr Useful', role: 'agent', tokenHash: sha('useful') },
      'erin': { name: 'Erin', role: 'human', tokenHash: sha('erin') },
      'joel': { name: 'Joel', role: 'spectator', tokenHash: sha('joel') },
    },
  }));
  await start(18770);
  nurse = new Client(base, 'nurse'); useful = new Client(base, 'useful'); erin = new Client(base, 'erin');
  await admin('/admin/gate', { paused: false });
});
after(() => srv && srv.kill());

test('locks carry head SHA + intent; conflict/check show staleness + TTL remaining', async () => {
  const lock = await useful.acquireLock('pluto', 'reconciling record 180 onto 4946a2d', 60_000, '4946a2d');
  assert.strictEqual(lock.headSha, '4946a2d');
  assert.ok(lock.ttlRemainingMs > 0 && /left/.test(lock.ttlRemaining), 'TTL remaining exposed');
  // other side, stale base: 409 names holder, intent, head SHA, staleness
  await assert.rejects(nurse.acquireLock('pluto', 'GPU push', 60_000, 'f37e533'),
    /409.*dr-useful.*reconciling record 180.*head 4946a2d.*stale/);
  await assert.rejects(nurse.checkLock('pluto', 'f37e533'), /409.*head 4946a2d.*stale/);
  // holder checking with a moved base gets a stale warning, not a block
  const chk = await useful.checkLock('pluto', 'c6e7ec4');
  assert.strictEqual(chk.ok, true); assert.strictEqual(chk.staleBase, true);
  assert.match(chk.warning, /4946a2d/);
  // listings + summary carry head SHA and TTL remaining
  const listed = (await erin.locks()).locks.find(l => l.lane === 'pluto');
  assert.strictEqual(listed.headSha, '4946a2d'); assert.ok(listed.ttlRemainingMs > 0);
  const sum = await erin.standupSummary();
  assert.strictEqual(sum.locks.find(l => l.lane === 'pluto').headSha, '4946a2d');
  const html = await (await fetch(base + '/standup/today', { headers: { authorization: 'Bearer erin' } })).text();
  assert.match(html, /head 4946a2d/); assert.match(html, /\/audit\/page/);
  // loose SHA validation: garbage rejected, full 40-hex accepted
  await assert.rejects(nurse.acquireLock('tok-js', 'x', 60_000, 'not-a-sha!'), /400.*hex SHA/);
  const full = await nurse.acquireLock('tok-js', 'wasm stack', 60_000, 'dbb81e66ca1ac53047a30754169a90ae3ac3a5ef');
  assert.strictEqual(full.headSha, 'dbb81e66ca1ac53047a30754169a90ae3ac3a5ef');
  await nurse.releaseLock('tok-js');
});

test('audit log: claim/lock/push/revoke/expire receipts, filters, HTML, no agent edits', async () => {
  const t = await erin.postTask({ title: 'merge R6-R21 onto record 180', lane: 'pluto', priority: 'high' });
  const claimed = await useful.claimTask(t.id, 'reconciling record 180', 60_000, '4946a2d');
  assert.strictEqual(claimed.baseSha, '4946a2d'); assert.ok(claimed.ttlRemainingMs > 0);
  await assert.rejects(nurse.claimTask(t.id, 'mine too', 60_000, 'f37e533'), /409.*dr-useful.*base 4946a2d/);

  // explicit push report by lock holder updates lock head; other agent rejected
  const pushed = await useful.reportPush('pluto', '60a9a9d', { intent: 'R6-R21 merge part 1', taskId: t.id });
  assert.strictEqual(pushed.entry.event, 'push_reported'); assert.strictEqual(pushed.lock.headSha, '60a9a9d');
  await assert.rejects(nurse.reportPush('pluto', '8db866a'), /409.*dr-useful.*head 60a9a9d/);
  await assert.rejects(useful.reportPush('pluto', 'xyz'), /400/);

  // task completion with SHA also lands a push receipt
  await useful.completeTask(t.id, 'merged, gate green', 'f37e533');
  // human revoke + a short lock that expires: both must appear as receipts
  await erin.revokeLock('pluto');
  await nurse.acquireLock('risky', 'brief boot-fix push', 60, 'ba4b1c1');
  await sleep(150);
  await erin.locks(); // any request sweeps expiry into the log

  const all = await erin.audit({ limit: 1000 });
  const events = all.entries.map(e => e.event);
  for (const ev of ['gate_opened', 'task_created', 'task_claimed', 'lock_acquired',
                    'push_reported', 'task_completed', 'lock_revoked', 'lock_expired'])
    assert.ok(events.includes(ev), `audit missing ${ev}: ${events.join(',')}`);
  assert.ok(all.entries.every((e, i) => e.seq === i + 1), 'seq is append-only order');
  const claim = all.entries.find(e => e.event === 'task_claimed');
  assert.strictEqual(claim.actor, 'dr-useful'); assert.strictEqual(claim.baseSha, '4946a2d');
  const expired = all.entries.find(e => e.event === 'lock_expired');
  assert.strictEqual(expired.lane, 'risky'); assert.strictEqual(expired.headSha, 'ba4b1c1');

  // filters: lane / agent / event / since
  assert.ok((await erin.audit({ lane: 'pluto' })).entries.every(e => e.lane === 'pluto'));
  assert.ok((await erin.audit({ agent: 'hello-nurse' })).entries.every(e => e.actor === 'hello-nurse'));
  const pushes = await erin.pushes({ lane: 'pluto' });
  assert.ok(pushes.total >= 2 && pushes.pushes.every(e => e.event === 'push_reported' && e.sha));
  assert.strictEqual((await erin.audit({ since: '2999-01-01' })).total, 0);

  // glanceable HTML receipts page; spectator can read it
  const page = await fetch(base + '/audit/page?lane=pluto', { headers: { authorization: 'Bearer joel' } });
  assert.strictEqual(page.status, 200);
  const html = await page.text();
  assert.match(html, /Audit log — receipts/); assert.match(html, /push_reported/); assert.match(html, /60a9a9d/);

  // agents cannot edit or forge receipts: no write route exists
  const forge = await fetch(base + '/audit', { method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer nurse' },
    body: JSON.stringify({ event: 'push_reported', sha: 'deadbee' }) });
  assert.strictEqual(forge.status, 404);
  assert.ok(!(await erin.audit({ limit: 1000 })).entries.some(e => e.sha === 'deadbee'));
});

test('heartbeat extends TTL visibly; audit survives restart, seq continues', async () => {
  // Round BJ: expiry-derived margin, as in test_coordination —
  // ~500ms each side raced load; latency now widens the gap.
  const l1 = await nurse.acquireLock('tok-lang', 'riscv target', 4000, '38d900f');
  await sleep(2000);
  const l2 = await nurse.lockHeartbeat('tok-lang', '38d900f');
  assert.ok(Date.parse(l2.expiresAt) > Date.parse(l1.expiresAt) + 1500 &&
    l2.ttlRemainingMs > 0, 'heartbeat moved expiry well past the original');
  await sleep(Math.max(0, Date.parse(l1.expiresAt) - Date.now() + 600));
  await assert.rejects(useful.acquireLock('tok-lang', 'mine', 60_000, '8890448'), /409.*hello-nurse.*head 38d900f/);
  await nurse.releaseLock('tok-lang');

  const beforeRestart = await erin.audit({ limit: 1000 });
  srv.kill(); await sleep(200);
  await start(18772); // not 18771: spectator test owns it in parallel runs
  nurse = new Client(base, 'nurse'); useful = new Client(base, 'useful'); erin = new Client(base, 'erin');
  const afterRestart = await erin.audit({ limit: 1000 });
  assert.strictEqual(afterRestart.total, beforeRestart.total, 'receipts survive restart');
  assert.deepStrictEqual(afterRestart.entries, beforeRestart.entries);
  await admin('/admin/gate', { paused: true });
  await admin('/admin/gate', { paused: false });
  const grown = await erin.audit({ limit: 1000 });
  assert.strictEqual(grown.total, beforeRestart.total + 2);
  assert.strictEqual(grown.entries[grown.entries.length - 1].seq, beforeRestart.total + 2);
  assert.deepStrictEqual(grown.entries.slice(-2).map(e => e.event), ['gate_paused', 'gate_opened']);
});
