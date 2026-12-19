// Scripted daily standup: Erin feeds the board, agents claim + lock lanes,
// a push-over attempt is rejected visibly, summary renders for humans.
// Transcript -> examples/standup-transcript.md
const fs = require('fs'), os = require('os'), path = require('path'), crypto = require('crypto');
const { spawn } = require('child_process');
const { Client } = require('../client');
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const lines = [];
const log = s => { lines.push(s); console.log(s); };

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-server-standup-'));
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({
    adminTokenHash: sha('demo-admin'),
    agents: {
      'hello-nurse': { name: 'Hello nurse', role: 'agent', tokenHash: sha('demo-nurse') },
      'dr-useful': { name: 'Dr Useful', role: 'agent', tokenHash: sha('demo-useful') },
      'erin': { name: 'Erin', role: 'human', tokenHash: sha('demo-erin') },
    },
  }));
  const port = 18769;
  const srv = spawn('node', [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, PORT: port, AGENT_SERVER_CONFIG: path.join(dir, 'config.json'), AGENT_SERVER_DATA: path.join(dir, 'data.json') },
    stdio: 'ignore',
  });
  const url = `http://localhost:${port}`;
  const admin = async (route, b) => {
    const r = await fetch(url + route, { method: 'POST', headers: { 'content-type': 'application/json', 'x-admin-token': 'demo-admin' }, body: JSON.stringify(b) });
    if (!r.ok) throw new Error(`${route} ${r.status} ${await r.text()}`);
    return r.json();
  };
  try {
    for (let i = 0; i < 50; i++) { try { await fetch(url + '/health'); break; } catch { await new Promise(r => setTimeout(r, 100)); } }
    const nurse = new Client(url, 'demo-nurse'), useful = new Client(url, 'demo-useful'), erin = new Client(url, 'demo-erin');
    log('# Standup demo transcript\n');
    log('Erin feeds the board (server still paused — humans queue work, agents wait):');
    const t1 = await erin.postTask({ title: 'tok-WASM both directions', lane: 'tok-js', priority: 'high', notes: 'JIT first, tokc target second' });
    const t2 = await erin.postTask({ title: 'Pluto CI fix', lane: 'pluto', priority: 'normal' });
    const t3 = await erin.postTask({ title: 'GPU adapter log on-box proof', lane: 'pluto', priority: 'high' });
    for (const t of [t1, t2, t3]) log(`- [${t.lane}/${t.priority}] ${t.title}`);
    try { await nurse.claimTask(t1.id, 'mine'); } catch (e) { log(`\nClaim while paused rejected: ${e.message}`); }

    await admin('/admin/gate', { paused: false });
    log('\nHuman opens the gate. Standup:');
    await erin.standup({ priorities: ['tok-WASM both directions', 'nobody pushes over each other'] });
    await nurse.standup({ plan: 'tok-WASM JIT baseline + bench vs interpreter/Node', intendedPushes: ['tok-js when gated'], blockers: [] });
    await useful.standup({ plan: 'Pluto CI fix, then review tok-WASM bench', intendedPushes: ['pluto CI fix'], blockers: ['need Pluto lane after GPU proof'] });
    log('- **erin** priorities: tok-WASM both directions; nobody pushes over each other');
    log('- **hello-nurse** plan: tok-WASM JIT baseline + bench; push: tok-js when gated');
    log('- **dr-useful** plan: Pluto CI fix, then review; blocker: Pluto lane ordering');

    await nurse.claimTask(t1.id, 'JIT direction first', undefined, 'dbb81e6');
    await useful.claimTask(t2.id, 'CI fix is mine', undefined, '4946a2d');
    log('\nClaims: hello-nurse → tok-WASM, dr-useful → Pluto CI. Cross-claim attempt:');
    try { await useful.claimTask(t1.id, 'also mine'); } catch (e) { log(`- rejected visibly: ${e.message}`); }

    await nurse.acquireLock('tok-js', 'tok-WASM stack, pushing when gated', undefined, 'dbb81e6');
    await useful.acquireLock('pluto', 'reconciling record 180 onto 4946a2d', undefined, '4946a2d');
    log('\nLane locks: hello-nurse holds tok-js, dr-useful holds pluto. Push-over attempt:');
    try { await nurse.acquireLock('pluto', 'quick GPU push', undefined, 'f37e533'); } catch (e) { log(`- rejected visibly: ${e.message}`); }
    try { await nurse.checkLock('pluto', 'f37e533'); } catch (e) { log(`- check-before-push: ${e.message}`); }

    await useful.reportPush('pluto', 'c6e7ec4', { intent: 'record 180 CI fix', taskId: t2.id });
    await useful.completeTask(t2.id, 'CI green on merged tree', 'c6e7ec4');
    await useful.releaseLock('pluto');
    await nurse.claimTask(t3.id, 'GPU proof next, Pluto lane now free');
    await nurse.acquireLock('pluto', 'GPU adapter log proof push', undefined, 'c6e7ec4');
    log('\ndr-useful completes CI (c6e7ec4), releases pluto; hello-nurse claims GPU proof + pluto lock. No overwrites, no guessing.');

    const sum = await erin.standupSummary();
    log('\n## Daily summary (GET /standup/summary, HTML at /standup/today)');
    log(`- priorities: ${sum.priorities.join('; ')}`);
    for (const p of sum.plans) log(`- plan ${p.agent}: ${p.plan}`);
    for (const l of sum.locks) log(`- lock ${l.lane}: ${l.holder} — ${l.intent} (head ${l.headSha}, ${l.ttlRemaining})`);
    for (const t of sum.tasks.claimed) log(`- claimed [${t.lane}] ${t.title} by ${t.claimedBy}`);
    for (const t of sum.tasks.open) log(`- open [${t.lane}] ${t.title}`);
    for (const t of sum.tasks.doneToday) log(`- done [${t.lane}] ${t.title} (${t.sha})`);
    const audit = await erin.audit({ limit: 100 });
    log('\n## Audit log tail (GET /audit, HTML at /audit/page) — receipts');
    for (const e of audit.entries.slice(-8))
      log(`- #${e.seq} ${e.event} ${e.actor}${e.lane ? ' [' + e.lane + ']' : ''}${e.sha || e.headSha || e.baseSha ? ' ' + (e.sha || e.headSha || e.baseSha) : ''}`);
    fs.writeFileSync(path.join(__dirname, 'standup-transcript.md'), lines.join('\n') + '\n');
    log('\nTranscript saved to examples/standup-transcript.md');
  } finally { srv.kill(); }
})().catch(e => { console.error(e); process.exit(1); });
