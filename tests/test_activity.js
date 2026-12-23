// Worker activity checklist (Erin 2026-12-23): tiny heartbeat steps,
// no streaming. Run: node --test tests/test_activity.js
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs'), os = require('os'), path = require('path'), crypto = require('crypto');
const { spawn } = require('child_process');
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
let proc, base, dir;
const call = async (method, route, token, body) => {
  const r = await fetch(base + route, { method,
    headers: { 'content-type': 'application/json', ...(token && { authorization: `Bearer ${token}` }) },
    body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, data: await r.json().catch(() => ({})) };
};
before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'activity-'));
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({
    adminTokenHash: sha('admin'),
    agents: {
      'hello-nurse': { name: 'Hootie', role: 'agent', tokenHash: sha('hootie') },
      watcher: { name: 'Watcher', role: 'spectator', tokenHash: sha('watch') },
    } }));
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
});
after(() => { proc && proc.kill(); fs.rmSync(dir, { recursive: true, force: true }); });

test('activity: post step, dedupe identical, list, caps, spectator refused', async () => {
  const step = { label: 'Inspected tok-ui workspace', worker: 'SUBAGENT 01',
                 status: 'working', lane: 'tok-ui' };
  let r = await call('POST', '/activity', 'hootie', step);
  assert.strictEqual(r.status, 201); assert.strictEqual(r.data.deduped, false);
  assert.strictEqual(r.data.activity.actor, 'hello-nurse');
  r = await call('POST', '/activity', 'hootie', step);
  assert.strictEqual(r.status, 200); assert.strictEqual(r.data.deduped, true);
  r = await call('POST', '/activity', 'hootie',
    { label: 'Read tok.md topic file', worker: 'SUBAGENT 01', status: 'done' });
  assert.strictEqual(r.status, 201);
  r = await call('GET', '/activity?agent=hello-nurse&limit=10', 'hootie');
  assert.strictEqual(r.data.total, 2); assert.strictEqual(r.data.activity.length, 2);
  r = await call('POST', '/activity', 'watch', { label: 'nope' });
  assert.strictEqual(r.status, 403);
  r = await call('POST', '/activity', 'hootie', { label: 'x'.repeat(161) });
  assert.strictEqual(r.status, 400);
  r = await call('POST', '/activity', 'hootie', { label: 'ok', status: 'streaming' });
  assert.strictEqual(r.status, 400);
  r = await call('POST', '/activity', 'hootie', { label: 'ok', bogus: 1 });
  assert.strictEqual(r.status, 400);
});
