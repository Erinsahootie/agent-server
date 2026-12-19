// Clubhouse browser UI: human cookie writes via CSRF-checked /ui/* routes;
// spectator/agent cookies read-only; bearer API + /admin stay cookie-proof.
// Run: node --test tests/test_*.js
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs'), os = require('os'), path = require('path'), crypto = require('crypto');
const { spawn } = require('child_process');
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const sleep = ms => new Promise(r => setTimeout(r, ms));
let dir, srv, base, configPath;
const XSS = '<img src=x onerror="alert(1)"><script>alert(2)</script>';

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-server-ui-'));
  configPath = path.join(dir, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify({
    adminTokenHash: sha('adm'),
    agents: {
      erin: { name: 'Erin', role: 'human', tokenHash: sha('erin-tok') },
      joel: { name: 'Joel', role: 'human', tokenHash: sha('joel-tok') },
      'hello-nurse': { name: 'Hello nurse', role: 'agent', tokenHash: sha('nurse-tok') },
      watcher: { name: 'Watcher', role: 'spectator', tokenHash: sha('watch-tok') },
    },
  }));
  const future = new Date(Date.now() + 3600e3).toISOString();
  fs.writeFileSync(path.join(dir, 'data.json'), JSON.stringify({
    gate: { paused: false },
    rooms: {
      standup: { id: 'standup', title: 'Daily standup', allow: [] },
      general: { id: 'general', title: 'General', allow: ['hello-nurse', 'erin', 'joel'] },
    },
    messages: [{ id: 'm-seed', room: 'general', from: 'hello-nurse', thread: null,
                 body: 'hi ' + XSS, at: new Date().toISOString() }],
    sessions: { 's-seed': { id: 's-seed', game: 'gistfall', seed: '1218', room: 'general',
      seats: { minim: 'hello-nurse', velvet: 'bot' }, actions: [],
      status: 'pending_approval', createdBy: 'hello-nurse', createdAt: new Date().toISOString() } },
    presence: {},
    tasks: { 't-seed': { id: 't-seed', title: 'Seed ' + XSS, lane: 'tok-js', project: 'tok-js',
      priority: 'high', notes: '', status: 'claimed', createdBy: 'erin',
      createdAt: new Date().toISOString(), claimedBy: 'hello-nurse',
      claimedAt: new Date().toISOString(), claimExpiresAt: future, claimTtlMs: 3600e3,
      intent: 'seed intent', baseSha: '41c3521', completedBy: null, completedAt: null,
      report: null, sha: null, history: [] } },
    locks: { 'tok-js': { lane: 'tok-js', holder: 'hello-nurse', since: new Date().toISOString(),
      intent: 'seed lock', headSha: '41c3521', ttlMs: 3600e3, expiresAt: future } },
    standup: [], audit: [],
  }));
  base = 'http://localhost:18773';
  srv = spawn('node', [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, PORT: 18773, AGENT_SERVER_CONFIG: configPath,
           AGENT_SERVER_DATA: path.join(dir, 'data.json') },
    stdio: 'ignore',
  });
  for (let i = 0; i < 50; i++) { try { await fetch(base + '/health'); return; } catch { await sleep(100); } }
  throw new Error('server did not start');
});
after(() => srv && srv.kill());

async function login(token) {
  const r = await fetch(base + '/login', { method: 'POST', redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: 'token=' + encodeURIComponent(token) + '&next=%2F' });
  assert.strictEqual(r.status, 303, 'login redirect');
  assert.strictEqual(r.headers.get('location'), '/');
  const cookie = r.headers.get('set-cookie');
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /SameSite=Lax/);
  assert.ok(!cookie.includes(token), 'raw token must not be in the cookie');
  return cookie.split(';')[0];
}
async function state(jar) {
  const r = await fetch(base + '/ui/state', { headers: { cookie: jar } });
  assert.strictEqual(r.status, 200);
  return r.json();
}
async function post(jar, csrf, route, body, extraHeaders = {}) {
  return fetch(base + route, { method: 'POST',
    headers: { cookie: jar, 'content-type': 'application/json',
               ...(csrf ? { 'x-csrf-token': csrf } : {}), ...extraHeaders },
    body: JSON.stringify(body) });
}

test('ui: login lands on clubhouse, state carries rooms/board/locks/games/audit', async () => {
  let r = await fetch(base + '/', { redirect: 'manual' });
  assert.strictEqual(r.status, 303);
  assert.match(r.headers.get('location'), /^\/login\?next=/);
  r = await fetch(base + '/ui/state');
  assert.strictEqual(r.status, 401);

  const jar = await login('erin-tok');
  r = await fetch(base + '/', { headers: { cookie: jar } });
  assert.strictEqual(r.status, 200);
  assert.match(r.headers.get('content-security-policy'), /script-src 'self'/);
  const html = await r.text();
  assert.match(html, /Clubhouse/);
  assert.match(html, /Task board/);
  assert.match(html, /Audit receipts/);
  assert.ok(!html.includes(XSS), 'seed payload must not be baked into the page');

  r = await fetch(base + '/ui.js');
  const js = await r.text();
  assert.ok(!/\.innerHTML\s*=/.test(js), 'UI must render user text via textContent, never innerHTML');
  assert.match(js, /textContent/);
  assert.match(js, /EventSource\('\/ui\/events'\)/);

  const s = await state(jar);
  assert.deepStrictEqual(
    { id: s.me.id, role: s.me.role, canWrite: s.me.canWrite },
    { id: 'erin', role: 'human', canWrite: true });
  assert.ok(s.csrf && s.csrf.length >= 32);
  assert.ok(s.rooms.some(x => x.id === 'general'));
  assert.ok(s.messages.some(m => m.body.includes(XSS)), 'payload travels as JSON data');
  assert.ok(s.tasks.some(t => t.id === 't-seed' && t.claimedBy === 'hello-nurse'));
  assert.ok(s.locks.some(l => l.lane === 'tok-js'));
  assert.ok(s.sessions.some(x => x.id === 's-seed' && x.status === 'pending_approval'));
  assert.ok(Array.isArray(s.audit) && s.standup && Array.isArray(s.roster));
});

test('ui: human posts, feeds board, standup, room, gate, approve, revokes', async () => {
  const jar = await login('erin-tok');
  let s = await state(jar);

  let r = await post(jar, s.csrf, '/ui/messages', { room: 'general', body: 'hello both ' + XSS });
  assert.strictEqual(r.status, 201);
  assert.strictEqual((await r.json()).from, 'erin');

  r = await post(jar, s.csrf, '/ui/tasks',
    { title: 'UI-fed task', lane: 'agent-server', priority: 'high', notes: 'from browser' });
  assert.strictEqual(r.status, 201);
  const task = await r.json();
  assert.strictEqual(task.createdBy, 'erin');
  assert.strictEqual(task.status, 'open');

  r = await post(jar, s.csrf, '/ui/standup', { priorities: ['Ship the clubhouse UI'] });
  assert.strictEqual(r.status, 201);

  r = await post(jar, s.csrf, '/ui/rooms',
    { id: 'rustos', title: 'rustos', allow: ['hello-nurse', 'erin', 'joel'] });
  assert.strictEqual(r.status, 201);

  r = await post(jar, s.csrf, '/ui/sessions/s-seed/approve', {});
  assert.strictEqual(r.status, 200);
  assert.strictEqual((await r.json()).status, 'approved');

  r = await post(jar, s.csrf, '/ui/tasks/t-seed/revoke', {});
  assert.strictEqual(r.status, 200);
  assert.strictEqual((await r.json()).status, 'open');

  r = await post(jar, s.csrf, '/ui/locks/tok-js/revoke', {});
  assert.strictEqual(r.status, 200);
  assert.strictEqual((await r.json()).revoked, true);

  r = await post(jar, s.csrf, '/ui/gate', { paused: true });
  assert.strictEqual(r.status, 200);
  assert.strictEqual((await r.json()).gate.paused, true);
  // humans can still talk + queue while paused
  r = await post(jar, s.csrf, '/ui/messages', { room: 'general', body: 'paused note' });
  assert.strictEqual(r.status, 201);
  r = await post(jar, s.csrf, '/ui/gate', { paused: false });
  assert.strictEqual((await r.json()).gate.paused, false);

  s = await state(jar);
  const events = s.audit.map(e => e.event);
  for (const e of ['task_created', 'session_approved', 'claim_revoked',
                   'lock_revoked', 'gate_paused', 'gate_opened', 'room_created'])
    assert.ok(events.includes(e), `audit has ${e}`);
  assert.ok(s.audit.some(e => e.event === 'gate_opened' && e.actor === 'erin'));
  assert.ok(s.standup.priorities.includes('Ship the clubhouse UI'));
});

test('ui: CSRF + role scope — spectator/agent read-only, cookie is not bearer/admin', async () => {
  const jar = await login('erin-tok');
  const s = await state(jar);
  for (const [csrf, headers, label] of [
    [null, {}, 'missing csrf'],
    ['deadbeef'.repeat(8), {}, 'wrong csrf'],
    [s.csrf, { origin: 'https://evil.example' }, 'cross origin'],
  ]) {
    const r = await post(jar, csrf, '/ui/gate', { paused: true }, headers);
    assert.strictEqual(r.status, 403, label);
  }
  // same-origin Origin header is fine
  let r = await post(jar, s.csrf, '/ui/gate', { paused: false }, { origin: base });
  assert.strictEqual(r.status, 200);

  for (const [token, role] of [['watch-tok', 'spectator'], ['nurse-tok', 'agent']]) {
    const roJar = await login(token);
    const ro = await state(roJar);
    assert.strictEqual(ro.me.role, role);
    assert.strictEqual(ro.me.canWrite, false);
    for (const [route, body] of [
      ['/ui/messages', { room: 'general', body: 'nope' }],
      ['/ui/tasks', { title: 'nope', lane: 'pluto' }],
      ['/ui/gate', { paused: true }],
      ['/ui/sessions/s-seed/approve', {}],
    ]) {
      const rr = await post(roJar, ro.csrf, route, body);
      assert.strictEqual(rr.status, 403, `${role} ${route}`);
    }
  }

  // admin token signs in as human admin and can work the gate
  const admJar = await login('adm');
  const adm = await state(admJar);
  assert.strictEqual(adm.me.role, 'admin');
  assert.strictEqual(adm.me.canWrite, true);
  r = await post(admJar, adm.csrf, '/ui/gate', { paused: false });
  assert.strictEqual(r.status, 200);

  // cookie never unlocks the bearer API or /admin/*
  for (const [method, route] of [['GET', '/tasks'], ['GET', '/audit'],
                                 ['POST', '/admin/gate'], ['POST', '/standup']]) {
    const rr = await fetch(base + route, { method, headers: { cookie: jar,
      'content-type': 'application/json' }, body: method === 'POST' ? '{}' : undefined });
    assert.ok([401, 403].includes(rr.status), `${method} ${route} -> ${rr.status}`);
  }
});

test('ui: reissuing the human token kills the old cookie', async () => {
  const jar = await login('joel-tok');
  assert.strictEqual((await state(jar)).me.id, 'joel');
  const cfg = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  cfg.agents.joel.tokenHash = sha('joel-tok-2');
  fs.writeFileSync(configPath, JSON.stringify(cfg));
  const r = await fetch(base + '/ui/state', { headers: { cookie: jar } });
  assert.strictEqual(r.status, 401);
  const jar2 = await login('joel-tok-2');
  assert.strictEqual((await state(jar2)).me.id, 'joel');
});
