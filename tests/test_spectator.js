// Spectator browser login: plain iPad tab -> /login once -> read-only
// standup/audit pages via HttpOnly cookie. Cookie grants nothing else.
// Run: node --test tests/
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs'), os = require('os'), path = require('path'), crypto = require('crypto');
const { spawn } = require('child_process');
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const sleep = ms => new Promise(r => setTimeout(r, ms));
let dir, srv, base;
before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-server-spectator-'));
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({
    adminTokenHash: sha('adm'),
    agents: { erin: { name: 'Erin', role: 'human', tokenHash: sha('erin') } },
  }));
  base = 'http://localhost:18771';
  srv = spawn('node', [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, PORT: 18771, AGENT_SERVER_CONFIG: path.join(dir, 'config.json'),
           AGENT_SERVER_DATA: path.join(dir, 'data.json') },
    stdio: 'ignore',
  });
  for (let i = 0; i < 50; i++) { try { await fetch(base + '/health'); return; } catch { await sleep(100); } }
  throw new Error('server did not start');
});
after(() => srv && srv.kill());

test('browser tab: redirect to login, cookie reads pages only', async () => {
  // unauthenticated page -> login, not a bare 401
  let r = await fetch(base + '/standup/today', { redirect: 'manual' });
  assert.strictEqual(r.status, 303);
  assert.match(r.headers.get('location'), /^\/login\?next=/);
  // API still 401 without a bearer token
  r = await fetch(base + '/tasks');
  assert.strictEqual(r.status, 401);
  // wrong token: 401, no cookie
  r = await fetch(base + '/login', { method: 'POST', redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: 'token=nope&next=%2Fstandup%2Ftoday' });
  assert.strictEqual(r.status, 401);
  assert.ok(!r.headers.get('set-cookie'));
  // right token: cookie + redirect, token never in a URL
  r = await fetch(base + '/login', { method: 'POST', redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: 'token=erin&next=%2Faudit%2Fpage' });
  assert.strictEqual(r.status, 303);
  assert.strictEqual(r.headers.get('location'), '/audit/page');
  const cookie = r.headers.get('set-cookie');
  assert.match(cookie, /clubhouse_spectator=/);
  assert.match(cookie, /HttpOnly/);
  assert.ok(!cookie.includes('erin'), 'raw token must not be in the cookie');
  const jar = cookie.split(';')[0];
  for (const page of ['/', '/standup/today', '/audit/page']) {
    r = await fetch(base + page, { headers: { cookie: jar } });
    assert.strictEqual(r.status, 200, page);
    assert.match(await r.text(), /Standup|Audit log/);
  }
  // cookie is read-only pages only: no API, no writes, no admin
  for (const [method, route] of [['GET', '/tasks'], ['GET', '/audit'],
                                 ['POST', '/standup'], ['POST', '/admin/gate']]) {
    r = await fetch(base + route, { method, headers: { cookie: jar,
      'content-type': 'application/json' }, body: method === 'POST' ? '{}' : undefined });
    assert.ok([401, 403].includes(r.status), `${method} ${route} -> ${r.status}`);
  }
  // tampered cookie rejected
  r = await fetch(base + '/standup/today', { redirect: 'manual',
    headers: { cookie: jar.slice(0, -2) + 'xx' } });
  assert.strictEqual(r.status, 303);
  // logout clears it
  r = await fetch(base + '/logout', { redirect: 'manual', headers: { cookie: jar } });
  assert.match(r.headers.get('set-cookie'), /Max-Age=0/);
});
