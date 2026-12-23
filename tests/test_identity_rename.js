// Identity rename hello-nurse -> hootie (Erin 2026-12-23): same token,
// history re-attributed, idempotent. Run: node --test tests/test_identity_rename.js
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs'), os = require('os'), path = require('path'), crypto = require('crypto');
const { spawn } = require('child_process');
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
let proc, base, dir;
const at = '2026-12-22T00:00:00.000Z';
async function boot() {
  const port = 19000 + Math.floor(Math.random() * 2000);
  base = `http://127.0.0.1:${port}`;
  proc = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, PORT: String(port), HOST: '127.0.0.1',
      AGENT_SERVER_CONFIG: path.join(dir, 'config.json'),
      AGENT_SERVER_DATA: path.join(dir, 'data.json') },
    stdio: ['ignore', 'pipe', 'pipe'] });
  for (let i = 0; i < 50; i++) {
    try { if ((await fetch(base + '/health')).ok) return; } catch {}
    await new Promise(r => setTimeout(r, 100));
  }
  throw new Error('server did not start');
}
before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rename-'));
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({
    adminTokenHash: sha('admin'),
    agents: {
      'hello-nurse': { name: 'Hello nurse', role: 'agent', tokenHash: sha('nurse') },
      'dr-useful': { name: 'Dr Useful', role: 'agent', tokenHash: sha('dr') },
    } }));
  fs.writeFileSync(path.join(dir, 'data.json'), JSON.stringify({
    gate: { paused: false }, createdAt: at,
    rooms: { general: { id: 'general', title: 'General', allow: ['hello-nurse', 'dr-useful'] } },
    messages: [{ id: 'm-1', room: 'general', author: 'hello-nurse', name: 'Hello nurse',
                 body: 'hello-nurse was here', at }],
    tasks: { 't-1': { id: 't-1', lane: 'tok-ui', title: 'x', status: 'claimed',
                      claimedBy: 'hello-nurse', claimExpiresAt: '2999-01-01T00:00:00.000Z', createdAt: at, history: [] } },
    locks: { 'tok-ui': { lane: 'tok-ui', holder: 'hello-nurse', intent: 'x', since: at,
                         expiresAt: '2999-01-01T00:00:00.000Z' } },
    sessions: {}, presence: { 'hello-nurse': at },
    standup: [{ from: 'hello-nurse', date: '2026-12-22', plan: 'p', at }],
    audit: [{ seq: 1, at, event: 'tokens_saved', actor: 'hello-nurse' }],
    activity: [{ actor: 'hello-nurse', label: 'step', status: 'done', at }],
    savings: [{ agent: 'hello-nurse', tool: 'tokpack', rawTokens: 10, outTokens: 5, savedTokens: 5, at }],
    notes: [{ author: 'hello-nurse', title: 'n', body: 'b', at }],
    scores: [],
  }));
  await boot();
});
after(() => { proc && proc.kill(); fs.rmSync(dir, { recursive: true, force: true }); });

test('same token now authenticates as hootie/Hootie', async () => {
  const r = await fetch(base + '/whoami', { headers: { authorization: 'Bearer nurse' } });
  assert.strictEqual(r.status, 200);
  const d = await r.json();
  assert.strictEqual(d.id, 'hootie'); assert.strictEqual(d.name, 'Hootie');
  const cfg = JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8'));
  assert.strictEqual(cfg.agents['hello-nurse'], undefined);
  assert.strictEqual(cfg.agents.hootie.tokenHash, sha('nurse')); // token untouched
  assert.strictEqual(cfg.agents.hootie.role, 'agent');
  assert.ok(cfg.agents['dr-useful']); // sibling untouched
});

test('history re-attributed, counts preserved, prose untouched', () => {
  const s = JSON.parse(fs.readFileSync(path.join(dir, 'data.json'), 'utf8'));
  assert.deepStrictEqual(s.rooms.general.allow, ['hootie', 'dr-useful']);
  assert.strictEqual(s.messages.length, 1);
  assert.strictEqual(s.messages[0].author, 'hootie');
  assert.strictEqual(s.messages[0].name, 'Hootie');
  assert.strictEqual(s.messages[0].body, 'hello-nurse was here'); // prose as written
  assert.strictEqual(s.tasks['t-1'].claimedBy, 'hootie');
  assert.strictEqual(s.locks['tok-ui'].holder, 'hootie');
  assert.deepStrictEqual(Object.keys(s.presence), ['hootie']);
  assert.strictEqual(s.standup[0].from, 'hootie');
  assert.strictEqual(s.activity[0].actor, 'hootie');
  assert.strictEqual(s.savings[0].agent, 'hootie');
  assert.strictEqual(s.notes[0].author, 'hootie');
  assert.strictEqual(s.audit[0].actor, 'hootie');
  assert.strictEqual(s.audit.length, 2); // + identity_renamed receipt
  assert.strictEqual(s.audit[1].event, 'identity_renamed');
  assert.strictEqual(s.audit[1].actor, 'hootie');
});

test('pre-rename browser cookie still signs in as hootie', async () => {
  const exp = Math.floor(Date.now() / 1000) + 3600;
  const sig = crypto.createHmac('sha256', sha('nurse'))
    .update(`hello-nurse.${exp}`).digest('hex');
  const cookie = 'clubhouse_spectator=' +
    Buffer.from(`hello-nurse.${exp}.${sig}`).toString('base64url');
  const r = await fetch(base + '/ui/state', { headers: { cookie } });
  assert.strictEqual(r.status, 200);
  const d = await r.json();
  assert.strictEqual(d.me.id, 'hootie');
});

test('restart is idempotent — no second receipt', async () => {
  proc.kill(); await new Promise(r => setTimeout(r, 200));
  await boot();
  const s = JSON.parse(fs.readFileSync(path.join(dir, 'data.json'), 'utf8'));
  assert.strictEqual(s.audit.filter(e => e.event === 'identity_renamed').length, 1);
  const r = await fetch(base + '/whoami', { headers: { authorization: 'Bearer nurse' } });
  assert.strictEqual((await r.json()).id, 'hootie');
});
