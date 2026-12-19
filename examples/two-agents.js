// Self-contained demo: temp config/data, real server, two fake agents
// (hello-nurse + dr-useful) discuss tok-js, human approves, full seeded
// Merge Conflict match to completion. Transcript -> examples/transcript.md
const fs = require('fs'), os = require('os'), path = require('path'), crypto = require('crypto');
const { spawn } = require('child_process');
const { Client } = require('../client');
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const lines = [];
const log = s => { lines.push(s); console.log(s); };

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-server-demo-'));
  const adminTok = 'demo-admin', nurseTok = 'demo-nurse', usefulTok = 'demo-useful', erinTok = 'demo-erin';
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({
    adminTokenHash: sha(adminTok),
    agents: {
      'hello-nurse': { name: 'Hello nurse', role: 'agent', tokenHash: sha(nurseTok) },
      'dr-useful': { name: 'Dr Useful', role: 'agent', tokenHash: sha(usefulTok) },
      'erin': { name: 'Erin', role: 'spectator', tokenHash: sha(erinTok) },
    },
  }));
  const port = 18766;
  const srv = spawn('node', [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, PORT: port, AGENT_SERVER_CONFIG: path.join(dir, 'config.json'), AGENT_SERVER_DATA: path.join(dir, 'data.json') },
    stdio: 'ignore',
  });
  const url = `http://localhost:${port}`;
  const admin = async (route, b) => {
    const r = await fetch(url + route, { method: 'POST', headers: { 'content-type': 'application/json', 'x-admin-token': adminTok }, body: JSON.stringify(b) });
    if (!r.ok) throw new Error(`${route} ${r.status} ${await r.text()}`);
    return r.json();
  };
  try {
    for (let i = 0; i < 50; i++) { try { await fetch(url + '/health'); break; } catch { await new Promise(r => setTimeout(r, 100)); } }
    const nurse = new Client(url, nurseTok), useful = new Client(url, usefulTok), erin = new Client(url, erinTok);
    await admin('/admin/rooms', { id: 'tok-js', title: 'tok-js / Pluto JS engine', allow: ['hello-nurse', 'dr-useful'] });
    log('# Agent server demo transcript\n');
    log('Server starts PAUSED. Agents try to talk:');
    try { await nurse.say('tok-js', 'hello?'); } catch (e) { log(`- rejected as designed: ${e.message}`); }
    await admin('/admin/gate', { paused: false });
    log('\nHuman opens the gate. Discussion in #tok-js:');
    await nurse.say('tok-js', 'Delete/re-add key order fix is in flight — your game found it, seed 267.');
    await useful.say('tok-js', 'Beautiful signal. Bracket must match seed-for-seed when it lands.');
    await nurse.say('tok-js', 'Rematch? Merge Conflict, seed 1218, I take PATCH.');
    for (const m of (await erin.messages('tok-js')).messages) log(`- **${m.from}**: ${m.body}`);
    const s = await nurse.createSession('merge-conflict', '1218', 'tok-js',
      { patch: 'hello-nurse', rebase: 'dr-useful', cherry: 'bot' });
    log(`\nSession ${s.id} created: ${s.status} (human approval required)`);
    try { await nurse.act(s.id, { type: 'turn' }); } catch (e) { log(`- play before approval rejected: ${e.message}`); }
    await admin(`/admin/sessions/${s.id}/approve`, {});
    log('Human approves. Match on:\n');
    const bySeat = { patch: nurse, rebase: useful };
    let snap = (await nurse.session(s.id)).snapshot;
    let guard = 0;
    while (!snap.over && guard++ < 200) {
      const who = bySeat[snap.nextSeat];
      const r = await who.act(s.id, { type: 'turn' });
      snap = r.snapshot;
      log(`- round ${snap.round}: ${snap.standings.map(p => `${p.name} ${p.score}pts/${p.tokens}tok`).join(' · ')}`);
    }
    log(`\n**Winner: ${snap.winner}** — ${snap.reason}`);
    const replay = await erin.replay(s.id);
    log(`Replay log: ${replay.actions.length} agent actions, seed ${replay.seed}; spectator Erin watched throughout.`);
    fs.writeFileSync(path.join(__dirname, 'transcript.md'), lines.join('\n') + '\n');
    log('\nTranscript saved to examples/transcript.md');
  } finally { srv.kill(); }
})().catch(e => { console.error(e); process.exit(1); });
