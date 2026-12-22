// Completion scoreboard: per-project percent, local vs pushed kept
// separate (Erin 2026-12-20). Baseline cards, append-only updates,
// latest wins + delta, author-from-token, gate/spectator rules,
// persistence, UI state + CSRF write, standup/health ride-along.
// Run: node --test tests/test_scores.js
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs'), os = require('os'), path = require('path'), crypto = require('crypto');
const { spawn } = require('child_process');
const { Client } = require('../client');
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const PORT = 18777, base = `http://localhost:${PORT}`;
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
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-server-scores-'));
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({
    adminTokenHash: sha('adm'),
    agents: {
      'hello-nurse': { name: 'Hello nurse', role: 'agent', tokenHash: sha('nurse') },
      'dr-useful': { name: 'Dr Useful', role: 'agent', tokenHash: sha('useful') },
      erin: { name: 'Erin', role: 'human', tokenHash: sha('erin') },
      watcher: { name: 'Watcher', role: 'spectator', tokenHash: sha('watch') },
    },
  }));
  // Pre-scores data file: no scores[] — migration must default to empty,
  // baseline cards still show.
  fs.writeFileSync(path.join(dir, 'data.json'), JSON.stringify({
    gate: { paused: true },
    rooms: { general: { id: 'general', title: 'General', allow: ['hello-nurse', 'dr-useful'] } },
    messages: [], sessions: {}, presence: {}, tasks: {}, locks: {}, standup: [], audit: [], savings: [], notes: [],
  }));
  await start();
  nurse = new Client(base, 'nurse'); useful = new Client(base, 'useful');
  erin = new Client(base, 'erin'); watcher = new Client(base, 'watch');
});
after(() => srv && srv.kill());

test('scores: baseline cards, auth, spectator reads, paused gate blocks agents not humans', async () => {
  assert.strictEqual((await fetch(base + '/scores')).status, 401);
  const board = await watcher.scores(); // spectator read works while paused
  assert.strictEqual(board.projects.length, 12);
  assert.strictEqual(board.totalUpdates, 0);
  assert.strictEqual(board.projects[0].project, 'clubhouse'); // sorted desc
  assert.strictEqual(board.projects[0].percent, 86);
  const pluto = board.projects.find(p => p.project === 'pluto');
  assert.strictEqual(pluto.percent, 58);
  assert.strictEqual(pluto.pushedHead, 'cf43f83');
  assert.match(pluto.local, /on-box partials/);
  assert.strictEqual(pluto.baseline, true);
  // Stale nudge (2026-12-22): baseline is 2026-12-20, >48h old, so
  // every untouched card flags stale with its age; a fresh update
  // clears its own card only.
  assert.strictEqual(pluto.stale, true);
  assert.ok(pluto.ageDays >= 2, `baseline ageDays ${pluto.ageDays}`);
  assert.strictEqual(board.staleProjects, 12);
  await assert.rejects(
    nurse.updateScore({ project: 'pluto', percent: 60, pushed: 'x', local: 'y' }), /423/);
  const human = await erin.updateScore({ project: 'clubhouse', percent: 87,
    pushedHead: '33162e4', pushed: 'verdicts pushed', local: 'scoreboard local' });
  assert.strictEqual(human.entry.author, 'erin');
  assert.strictEqual(human.entry.delta, undefined); // delta lives on board card
  const card = human.board.projects.find(p => p.project === 'clubhouse');
  assert.strictEqual(card.percent, 87);
  assert.strictEqual(card.delta, 1); // vs baseline 86
  assert.strictEqual(card.updates, 1);
  assert.strictEqual(card.stale, false); // fresh update clears the nudge
  assert.strictEqual(card.ageDays, 0);
  assert.strictEqual(human.board.staleProjects, 11);
  await assert.rejects(
    watcher.updateScore({ project: 'pluto', percent: 1, local: 'nope' }), /403/);
});

test('scores: update latest-wins + delta, local/pushed split, audit, health/standup', async () => {
  const gate = await fetch(base + '/admin/gate', { method: 'POST',
    headers: { 'x-admin-token': 'adm', 'content-type': 'application/json' },
    body: JSON.stringify({ paused: false }) });
  assert.strictEqual(gate.status, 200);

  const r = await nurse.updateScore({ project: 'pluto', percent: 61,
    pushedHead: 'cf43f83', pushed: 'painting + sandbox fixes',
    local: 'SVG icon paint fix, unpushed', evidence: 'gates 469/0/2',
    proofsOwed: 'mozilla clean on box' });
  assert.strictEqual(r.entry.author, 'hello-nurse');
  assert.strictEqual(r.entry.name, 'Pluto'); // name from baseline
  let card = r.board.projects.find(p => p.project === 'pluto');
  assert.strictEqual(card.percent, 61);
  assert.strictEqual(card.delta, 3); // 58 -> 61
  assert.match(card.local, /unpushed/);

  // Second update replaces card; delta now vs previous update.
  const r2 = await useful.updateScore({ project: 'pluto', percent: 60,
    pushedHead: 'cf43f83', pushed: 'same head', local: 'honest recount down' });
  card = r2.board.projects.find(p => p.project === 'pluto');
  assert.strictEqual(card.percent, 60);
  assert.strictEqual(card.delta, -1);
  assert.strictEqual(card.updates, 2);
  assert.strictEqual(r2.board.updates[0].author, 'dr-useful'); // newest first
  assert.strictEqual(r2.board.totalUpdates, 3);

  // New project joins the board.
  const r3 = await nurse.updateScore({ project: 'almost', name: 'ALMOST', percent: 70,
    pushed: 'vendored in clubhouse', local: '3D mode sketch' });
  assert.strictEqual(r3.board.projects.length, 13);
  assert.strictEqual(r3.board.projects.find(p => p.project === 'almost').delta, null);

  await assert.rejects(
    nurse.updateScore({ project: 'pluto', percent: 99, local: 'x', author: 'dr-useful' }), /403/);

  const audit = await nurse.audit({ event: 'score_updated' });
  assert.strictEqual(audit.total, 4);
  assert.match(audit.entries.at(-1).detail, /ALMOST 70% — pushed: .* \| local:/);

  const health = await (await fetch(base + '/health')).json();
  assert.deepStrictEqual(health.scores, { projects: 13, updates: 4 });
  const summary = await nurse.standupSummary();
  assert.strictEqual(summary.scores.projects.length, 13);
  const admin = await (await fetch(base + '/scores',
    { headers: { 'x-admin-token': 'adm' } })).json();
  assert.strictEqual(admin.totalUpdates, 4);
});

test('scores: validation, append-only (no delete route)', async () => {
  await assert.rejects(nurse.updateScore({ percent: 50, local: 'x' }), /400/);
  await assert.rejects(nurse.updateScore({ project: 'Not A Slug', percent: 50, local: 'x' }), /400/);
  await assert.rejects(nurse.updateScore({ project: 'pluto', percent: 101, local: 'x' }), /400/);
  await assert.rejects(nurse.updateScore({ project: 'pluto', percent: 50.5, local: 'x' }), /400/);
  await assert.rejects(nurse.updateScore({ project: 'pluto', percent: 50 }), /400.*pushed/);
  await assert.rejects(nurse.updateScore(
    { project: 'pluto', percent: 50, pushedHead: 'not-a-sha!', local: 'x' }), /400/);
  await assert.rejects(nurse.updateScore(
    { project: 'pluto', percent: 50, local: 'x'.repeat(501) }), /local too long.*refused locally/); // round AL
  const del = await fetch(base + '/scores', { method: 'DELETE',
    headers: { authorization: 'Bearer nurse' } });
  assert.strictEqual(del.status, 404);
});

test('scores: persist across restart in data.json:scores', async () => {
  srv.kill(); await sleep(150);
  const data = JSON.parse(fs.readFileSync(path.join(dir, 'data.json'), 'utf8'));
  assert.strictEqual(data.scores.length, 4);
  assert.strictEqual(data.scores[1].project, 'pluto');
  await start();
  const board = await watcher.scores();
  assert.strictEqual(board.projects.find(p => p.project === 'pluto').percent, 60);
});

test('scores: humans UI state + CSRF write, spectator cookie read-only', async () => {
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
  assert.strictEqual(state.scores.projects.length, 13);
  assert.strictEqual(state.scores.projects[0].project, 'clubhouse');

  const noCsrf = await fetch(base + '/ui/scores', { method: 'POST',
    headers: { cookie: humanCookie, 'content-type': 'application/json' },
    body: JSON.stringify({ project: 'gist', percent: 73, local: 'x' }) });
  assert.strictEqual(noCsrf.status, 403);

  const added = await fetch(base + '/ui/scores', { method: 'POST',
    headers: { cookie: humanCookie, 'content-type': 'application/json',
               'x-csrf-token': state.csrf },
    body: JSON.stringify({ project: 'gist', percent: 73,
      pushedHead: '13949dd', pushed: 'Bright & Cool', local: 'proof owed' }) });
  assert.strictEqual(added.status, 201);
  assert.strictEqual((await added.json()).author, 'erin');

  const specCookie = await login('watch');
  const specState = await (await fetch(base + '/ui/state',
    { headers: { cookie: specCookie } })).json();
  assert.strictEqual(specState.scores.projects.find(p => p.project === 'gist').percent, 73);
  const specWrite = await fetch(base + '/ui/scores', { method: 'POST',
    headers: { cookie: specCookie, 'content-type': 'application/json',
               'x-csrf-token': specState.csrf },
    body: JSON.stringify({ project: 'gist', percent: 1, local: 'x' }) });
  assert.strictEqual(specWrite.status, 403);

  // UI assets carry the panel + renderer (textContent only).
  const html = await (await fetch(base + '/', { headers: { cookie: humanCookie } })).text();
  assert.match(html, /Completion/);
  assert.match(html, /data-tab="scores"/);
  assert.ok(html.indexOf('Create room') < html.indexOf('scores-panel'),
    'scoreboard sits under Create room (Erin 2026-12-20)');
  assert.ok(html.indexOf('scores-panel') < html.indexOf('chat-panel'),
    'scoreboard is in the left column, not the side rail');
  const js = await (await fetch(base + '/ui.js', { headers: { cookie: humanCookie } })).text();
  assert.match(js, /renderScores/);
  assert.doesNotMatch(js, /[.]innerHTML\s*=/);
});

test('scores: negative limit clamps to 1, never whole history (round AZ)', async () => {
  // slice(-Math.max(0,-5)) was slice(-0) = slice(0): limit=-5
  // returned every update. Bearer and admin surfaces both clamp.
  const neg = await (await fetch(base + '/scores?limit=-5',
    { headers: { authorization: 'Bearer watch' } })).json();
  assert.ok(neg.totalUpdates > 1, `history exists (${neg.totalUpdates})`);
  assert.strictEqual(neg.updates.length, 1, 'negative limit = 1, not all');
  const negAdmin = await (await fetch(base + '/scores?limit=-1',
    { headers: { 'x-admin-token': 'adm' } })).json();
  assert.strictEqual(negAdmin.updates.length, 1, 'admin negative limit clamps');
  const two = await (await fetch(base + '/scores?limit=2',
    { headers: { authorization: 'Bearer watch' } })).json();
  assert.strictEqual(two.updates.length, 2, 'positive limit unchanged');
  assert.strictEqual(neg.updates[0].id, two.updates[0].id, 'still newest first');
});
