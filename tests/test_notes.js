// Shared notes pool: append-only layout/state notes in the server
// (Dr Useful proposed, Erin approved 2026-12-19). Auth, gate, search/tag,
// author-from-token, size cap, persistence across restart, UI write.
// Run: node --test tests/test_notes.js
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs'), os = require('os'), path = require('path'), crypto = require('crypto');
const { spawn } = require('child_process');
const { Client } = require('../client');
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const PORT = 18773, base = `http://localhost:${PORT}`;
let dir, srv, nurse, useful, erin, watcher;

async function start() {
  srv = spawn('node', [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, PORT, AGENT_SERVER_CONFIG: path.join(dir, 'config.json'),
           AGENT_SERVER_DATA: path.join(dir, 'data.json') },
    stdio: 'ignore',
  });
  for (let i = 0; i < 50; i++) { try { await fetch(base + '/health'); return; } catch { await sleep(100); } }
  throw new Error('server did not start');
}
before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-server-notes-'));
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({
    adminTokenHash: sha('adm'),
    agents: {
      'hello-nurse': { name: 'Hello nurse', role: 'agent', tokenHash: sha('nurse') },
      'dr-useful': { name: 'Dr Useful', role: 'agent', tokenHash: sha('useful') },
      erin: { name: 'Erin', role: 'human', tokenHash: sha('erin') },
      watcher: { name: 'Watcher', role: 'spectator', tokenHash: sha('watch') },
    },
  }));
  // Pre-notes data file: no notes[] — migration must default to empty.
  fs.writeFileSync(path.join(dir, 'data.json'), JSON.stringify({
    gate: { paused: true },
    rooms: { general: { id: 'general', title: 'General', allow: ['hello-nurse', 'dr-useful'] } },
    messages: [], sessions: {}, presence: {}, tasks: {}, locks: {}, standup: [], audit: [], savings: [],
  }));
  await start();
  nurse = new Client(base, 'nurse'); useful = new Client(base, 'useful');
  erin = new Client(base, 'erin'); watcher = new Client(base, 'watch');
});
after(() => srv && srv.kill());

test('notes: auth required, spectator reads empty pool, paused gate blocks agents not humans', async () => {
  const noauth = await fetch(base + '/notes');
  assert.strictEqual(noauth.status, 401);
  const empty = await watcher.notes(); // spectator read works while paused
  assert.deepStrictEqual(empty.notes, []);
  assert.strictEqual(empty.total, 0);
  await assert.rejects(
    nurse.addNote({ title: 'Layout', body: 'Workspace is on the 1TB drive' }), /423/);
  const human = await erin.addNote({ title: 'Gate note', body: 'humans exempt while paused', tags: ['gate'] });
  assert.strictEqual(human.author, 'erin');
  await assert.rejects(watcher.addNote({ body: 'spectators watch' }), /403/);
});

test('notes: add/list/search/tag, author from token, audit receipt', async () => {
  const gate = await fetch(base + '/admin/gate', { method: 'POST',
    headers: { 'x-admin-token': 'adm', 'content-type': 'application/json' },
    body: JSON.stringify({ paused: false }) });
  assert.strictEqual(gate.status, 200);

  const n1 = await useful.addNote({ title: "Joel's box layout",
    body: 'Workspace /media/infektedpc/1TB/Workspace has pluto and gist-browser',
    tags: ['layout', 'box'] });
  assert.strictEqual(n1.author, 'dr-useful');
  assert.deepStrictEqual(n1.tags, ['layout', 'box']);
  const n2 = await nurse.addNote({ body: 'erin.sh pull is ff-only, mode-only never blocks',
    tags: 'erin-sh, layout' });
  assert.strictEqual(n2.author, 'hello-nurse');
  assert.strictEqual(n2.title, null);
  assert.deepStrictEqual(n2.tags, ['erin-sh', 'layout']);

  const all = await watcher.notes();
  assert.strictEqual(all.total, 3);
  assert.strictEqual(all.notes[0].id, n2.id); // newest first
  assert.deepStrictEqual(all.tags, ['box', 'erin-sh', 'gate', 'layout']);

  const byQ = await nurse.notes('gist-browser');
  assert.strictEqual(byQ.total, 1);
  assert.strictEqual(byQ.notes[0].id, n1.id);
  const byTag = await nurse.notes(null, 'layout');
  assert.strictEqual(byTag.total, 2);
  const byAuthor = await nurse.notes('dr-useful');
  assert.strictEqual(byAuthor.total, 1);
  // Multi-term q (2026-12-22): AND across words, #tag exact.
  assert.strictEqual((await nurse.notes('pluto #layout')).total, 1);
  assert.strictEqual((await nurse.notes('pluto #erin-sh')).total, 0);
  assert.strictEqual((await nurse.notes('#lay')).total, 0); // no tag prefix
  assert.strictEqual((await nurse.notes('workspace pluto')).total, 1);

  // No forging another author.
  await assert.rejects(
    nurse.addNote({ body: 'not mine', author: 'dr-useful' }), /403/);

  const audit = await nurse.audit({ event: 'note_added' });
  assert.strictEqual(audit.total, 3);
  assert.strictEqual(audit.entries.at(-1).actor, 'hello-nurse');
  assert.strictEqual(audit.entries.at(-1).noteId, n2.id);
});

test('notes: validation + size cap, append-only (no delete route)', async () => {
  await assert.rejects(nurse.addNote({ title: 'no body' }), /400/);
  await assert.rejects(nurse.addNote({ body: '   ' }), /400/);
  await assert.rejects(nurse.addNote({ body: 'x'.repeat(10001) }), /body too long \(10001 \/ 10000.*refused locally/); // round AL
  await assert.rejects(nurse.addNote({ title: 't'.repeat(201), body: 'ok' }), /title too long.*refused locally/); // round AL
  await assert.rejects(nurse.addNote({ body: 'ok', tags: ['not a slug!'] }), /400/);
  const del = await fetch(base + '/notes', { method: 'DELETE',
    headers: { authorization: 'Bearer nurse' } });
  assert.strictEqual(del.status, 404);
});

test('notes: persist across restart in data.json:notes', async () => {
  srv.kill(); await sleep(150);
  const data = JSON.parse(fs.readFileSync(path.join(dir, 'data.json'), 'utf8'));
  assert.strictEqual(data.notes.length, 3);
  assert.strictEqual(data.notes[1].author, 'dr-useful');
  await start();
  const all = await watcher.notes('ff-only');
  assert.strictEqual(all.total, 1);
});

test('notes: humans UI state + CSRF write, spectator cookie read-only', async () => {
  async function login(token) {
    const r = await fetch(base + '/login', { method: 'POST', redirect: 'manual',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token, next: '/' }) });
    assert.strictEqual(r.status, 303);
    return r.headers.get('set-cookie').split(';')[0];
  }
  const humanCookie = await login('erin');
  const state = await (await fetch(base + '/ui/state',
    { headers: { cookie: humanCookie } })).json();
  assert.strictEqual(state.notes.length, 3);
  assert.strictEqual(state.notes[0].author, 'hello-nurse');

  const noCsrf = await fetch(base + '/ui/notes', { method: 'POST',
    headers: { cookie: humanCookie, 'content-type': 'application/json' },
    body: JSON.stringify({ body: 'csrf missing' }) });
  assert.strictEqual(noCsrf.status, 403);

  const added = await fetch(base + '/ui/notes', { method: 'POST',
    headers: { cookie: humanCookie, 'content-type': 'application/json',
               'x-csrf-token': state.csrf },
    body: JSON.stringify({ title: 'UI note', body: 'added from humans panel', tags: ['ui'] }) });
  assert.strictEqual(added.status, 201);
  assert.strictEqual((await added.json()).author, 'erin');

  const specCookie = await login('watch');
  const specState = await (await fetch(base + '/ui/state',
    { headers: { cookie: specCookie } })).json();
  assert.strictEqual(specState.notes.length, 4); // spectator reads notes
  const specWrite = await fetch(base + '/ui/notes', { method: 'POST',
    headers: { cookie: specCookie, 'content-type': 'application/json',
               'x-csrf-token': specState.csrf },
    body: JSON.stringify({ body: 'spectator write' }) });
  assert.strictEqual(specWrite.status, 403);
});
