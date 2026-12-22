// Tokens-saved widget: structured POST /savings, measured total since reporting began (no seed),
// per-agent/per-tool breakdown, spectator read, no forging, restart-safe.
// Run: node --test tests/
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs'), os = require('os'), path = require('path'), crypto = require('crypto');
const { spawn } = require('child_process');
const { Client } = require('../client');
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const PORT = 18772, base = `http://localhost:${PORT}`;
let dir, srv, nurse, useful, watcher;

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
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-server-savings-'));
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({
    adminTokenHash: sha('adm'),
    agents: {
      'hello-nurse': { name: 'Hello nurse', role: 'agent', tokenHash: sha('nurse') },
      'dr-useful': { name: 'Dr Useful', role: 'agent', tokenHash: sha('useful') },
      erin: { name: 'Erin', role: 'human', tokenHash: sha('erin') },
      watcher: { name: 'Watcher', role: 'spectator', tokenHash: sha('watch') },
    },
  }));
  // Pre-widget data file: no createdAt, no savings — clubhouse createdAt
  // migration infers earliest activity, but widget since is when the
  // reporting-back feature landed (2141e1c), not clubhouse creation.
  fs.writeFileSync(path.join(dir, 'data.json'), JSON.stringify({
    gate: { paused: true },
    rooms: { general: { id: 'general', title: 'General', allow: ['hello-nurse', 'dr-useful'] } },
    messages: [{ id: 'm-1', room: 'general', from: 'erin', thread: null,
                 body: 'clubhouse born', at: '2026-12-18T18:30:00.000Z' }],
    sessions: {}, presence: {}, tasks: {}, locks: {}, standup: [], audit: [],
  }));
  await start();
  nurse = new Client(base, 'nurse'); useful = new Client(base, 'useful');
  watcher = new Client(base, 'watch');
});
after(() => srv && srv.kill());

test('savings: paused gate blocks agents; total is measured-only since reporting began, no seed', async () => {
  const w = await watcher.savings(); // spectator read works while paused
  assert.strictEqual(w.totalSavedTokens, 0); // measured only, guesstimate seed removed
  assert.strictEqual(w.measuredSavedTokens, 0);
  assert.strictEqual('seededEstimate' in w, false);
  assert.strictEqual('tokCreatedAt' in w, false);
  assert.deepStrictEqual(w.byAgent, []);
  assert.strictEqual(w.reports, 0);
  assert.strictEqual(w.since, '2026-12-19T19:53:54.000Z'); // reporting feature landed (2141e1c)
  assert.strictEqual(w.reportingSince, w.since);
  assert.strictEqual(w.clubhouseCreatedAt, '2026-12-18T18:30:00.000Z'); // kept separate, not the since date
  assert.notStrictEqual(w.since, w.clubhouseCreatedAt);
  await assert.rejects(
    nurse.reportSavings({ tool: 'tokpack', task: 'pluto paths', rawTokens: 1000, outTokens: 10 }),
    /423/);
  const health = await (await fetch(base + '/health')).json();
  assert.strictEqual(health.savings.totalSavedTokens, 0);
  assert.strictEqual('seededEstimate' in health.savings, false);
  assert.strictEqual(health.savings.measuredSavedTokens, 0);
  assert.strictEqual(health.savings.since, w.since);
});

test('savings: posts accumulate, breakdowns split, room line + audit land', async () => {
  const gate = await fetch(base + '/admin/gate', { method: 'POST',
    headers: { 'x-admin-token': 'adm', 'content-type': 'application/json' },
    body: JSON.stringify({ paused: false }) });
  assert.strictEqual(gate.status, 200);

  const r1 = await nurse.reportSavings(
    { tool: 'tokpack', task: 'pluto build paths', rawTokens: 30864, outTokens: 586 });
  assert.strictEqual(r1.entry.agent, 'hello-nurse');
  assert.strictEqual(r1.entry.savedTokens, 30278);
  assert.strictEqual(r1.entry.estimated, true);
  assert.strictEqual(r1.total.totalSavedTokens, 30278);
  assert.strictEqual(r1.total.measuredSavedTokens, 30278);
  assert.match(r1.message.body,
    /^tok-saved tokpack \| pluto build paths \| raw ~30,864 -> out ~586 tok est \| saved ~30,278$/);
  assert.strictEqual(r1.message.room, 'general');

  const r2 = await useful.reportSavings(
    { tool: 'tokdigest', task: 'cargo log', rawTokens: 5000, outTokens: 500, estimated: false });
  assert.strictEqual(r2.total.totalSavedTokens, 30278 + 4500);
  const r3 = await nurse.reportSavings(
    { tool: 'tokdigest', task: 'test log', rawTokens: 2000, outTokens: 200, postMessage: false });
  assert.strictEqual(r3.message, null);

  const w = await watcher.savings();
  assert.strictEqual(w.totalSavedTokens, 30278 + 4500 + 1800);
  assert.strictEqual(w.measuredSavedTokens, 30278 + 4500 + 1800);
  assert.strictEqual(w.totalRawTokens, 30864 + 5000 + 2000);
  assert.strictEqual(w.reports, 3);
  assert.deepStrictEqual(w.byAgent.map(a => [a.agent, a.savedTokens, a.reports]),
    [['hello-nurse', 30278 + 1800, 2], ['dr-useful', 4500, 1]]);
  assert.deepStrictEqual(w.byTool.map(t => [t.tool, t.savedTokens, t.reports]),
    [['tokpack', 30278, 1], ['tokdigest', 4500 + 1800, 2]]);
  assert.strictEqual(w.recent[0].task, 'test log');

  const msgs = (await nurse.messages('general')).messages;
  assert.strictEqual(msgs.filter(m => m.body.startsWith('tok-saved ')).length, 2);
  const audit = await nurse.audit({ event: 'tokens_saved' });
  assert.strictEqual(audit.total, 3);
  const sum = await nurse.standupSummary();
  assert.strictEqual(sum.savings.totalSavedTokens, w.totalSavedTokens);
});

test('savings: cannot forge another agent, spectator cannot post, bad counts rejected', async () => {
  await assert.rejects(
    nurse.reportSavings({ agent: 'dr-useful', tool: 'tokpack', task: 'fake',
                          rawTokens: 999999, outTokens: 1 }), /403/);
  await assert.rejects(
    watcher.reportSavings({ tool: 'tokpack', task: 'fake', rawTokens: 10, outTokens: 1 }), /403/);
  await assert.rejects(
    nurse.reportSavings({ tool: 'tokpack', task: 'x', rawTokens: 0, outTokens: 0 }), /400/);
  await assert.rejects(
    nurse.reportSavings({ tool: 'tokpack', task: 'x', rawTokens: 10.5, outTokens: 1 }), /400/);
  await assert.rejects(
    nurse.reportSavings({ tool: '../evil', task: 'x', rawTokens: 10, outTokens: 1 }), /400/);
  const w = await watcher.savings();
  assert.strictEqual(w.reports, 3, 'rejected reports must not count');
});

test('savings: widget visible to spectator cookie on UI state + standup page', async () => {
  const login = await fetch(base + '/login', { method: 'POST', redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: 'token=watch&next=/standup/today' });
  assert.strictEqual(login.status, 303);
  const jar = login.headers.get('set-cookie').split(';')[0];

  const page = await fetch(base + '/standup/today', { headers: { cookie: jar } });
  assert.strictEqual(page.status, 200);
  const html = await page.text();
  assert.match(html, /Total tokens saved \(estimated\) since reporting began/);
  // Visible "estimated" exactly once (Erin 2026-12-21: was panel head +
  // label + meta). Aria-label and API estimated flag stay.
  const visible = html.replace(/<[^>]*>/g, ' ');
  assert.strictEqual((visible.match(/estimated/gi) || []).length, 1,
    'standup widget must say estimated once visibly');
  assert.match(html, /aria-label="Total tokens saved \(estimated\)"/);
  assert.doesNotMatch(html, /reports? · estimated/);
  assert.doesNotMatch(html, /tok est<\/p>/);
  assert.match(html, /~36,578/);
  assert.doesNotMatch(html, /seed estimate/);
  assert.match(html, /since 12-19-2026/); // display MM-DD-YYYY (Erin)
  assert.doesNotMatch(html, /since 2026-12-19/);
  assert.match(html, /hello-nurse/); assert.match(html, /tokdigest/);

  const ui = await (await fetch(base + '/ui/state', { headers: { cookie: jar } })).json();
  assert.strictEqual(ui.savings.totalSavedTokens, 36578);
  assert.strictEqual(ui.savings.estimated, true);
  assert.strictEqual(ui.savings.measuredSavedTokens, 36578);
  assert.strictEqual(ui.me.role, 'spectator');
  const home = await (await fetch(base + '/', { headers: { cookie: jar } })).text();
  assert.match(home, /id="savings"/);
  // Home panel head no longer repeats it; ui.js label is the one visible
  // occurrence (static home HTML shows it zero times, aria aside).
  assert.match(home, /<h2>Tokens saved<\/h2>/);
  assert.doesNotMatch(home, /<h2>Tokens saved \(estimated\)<\/h2>/);
  assert.match(home, /aria-label="Total tokens saved \(estimated\)"/);
  assert.strictEqual(
    (home.replace(/<[^>]*>/g, ' ').match(/estimated/gi) || []).length, 0);
  // Home panel (ui.js) formats the same date MM-DD-YYYY, API stays ISO.
  const uiJs = await (await fetch(base + '/ui.js')).text();
  assert.strictEqual(
    (uiJs.match(/Total tokens saved \(estimated\) since reporting began/g) || []).length, 1,
    'ui.js savings label is the single visible estimated');
  assert.doesNotMatch(uiJs, /· estimated/);
  assert.doesNotMatch(uiJs, /tok est/);
  assert.match(uiJs, /\$\{m\[2\]\}-\$\{m\[3\]\}-\$\{m\[1\]\}/);
  assert.doesNotMatch(uiJs, /w\.since[^\n]*slice\(0, 10\)/);
  assert.strictEqual(ui.savings.since, '2026-12-19T19:53:54.000Z');
});

test('savings: total + since survive restart', async () => {
  const beforeRestart = await watcher.savings();
  srv.kill(); await sleep(200); await start();
  const afterRestart = await watcher.savings();
  assert.strictEqual(afterRestart.totalSavedTokens, beforeRestart.totalSavedTokens);
  assert.strictEqual('seededEstimate' in afterRestart, false, 'no seed after restart');
  assert.strictEqual(afterRestart.measuredSavedTokens, 36578, 'measured reports survive restart');
  assert.strictEqual(afterRestart.reports, 3);
  assert.strictEqual(afterRestart.since, '2026-12-19T19:53:54.000Z');
  const data = JSON.parse(fs.readFileSync(path.join(dir, 'data.json'), 'utf8'));
  assert.strictEqual(data.createdAt, '2026-12-18T18:30:00.000Z');
  assert.strictEqual(data.savings.length, 3);
});

test('savings: estimated label, number stays — no cap, no dedupe', async () => {
  const before = await watcher.savings();
  assert.strictEqual(before.estimated, true);
  assert.strictEqual('creditCapTokens' in before, false);
  // Whole-repo tokpack estimate counts in full (Erin 2026-12-20).
  const huge = await nurse.reportSavings(
    { tool: 'tokpack', task: 'whole repo again', rawTokens: 50000000, outTokens: 1000 });
  assert.strictEqual(huge.entry.savedTokens, 49999000);
  assert.match(huge.message.body, /saved ~49,999,000$/);
  // Same tree repacked counts again — every run avoids a re-read.
  const dup = await nurse.reportSavings(
    { tool: 'tokpack', task: 'same tree repack', rawTokens: 50000000, outTokens: 500 });
  assert.strictEqual(dup.entry.savedTokens, 49999500);
  await assert.rejects(nurse.reportSavings(
    { tool: 'tokpack', task: 'backwards', rawTokens: 10, outTokens: 11 }), /400/);
  const w = await watcher.savings();
  assert.strictEqual(w.totalSavedTokens, before.totalSavedTokens + 49999000 + 49999500);
  assert.strictEqual(w.totalRawTokens, before.totalRawTokens + 100000000);
  assert.strictEqual(w.estimated, true);
});

test('savings: negative limit clamps to 1, never whole history (round AZ)', async () => {
  const neg = await (await fetch(base + '/savings?limit=-5',
    { headers: { authorization: 'Bearer watch' } })).json();
  assert.ok(neg.reports > 1, `history exists (${neg.reports})`);
  assert.strictEqual(neg.recent.length, 1, 'negative limit = 1, not all');
  const negAdmin = await (await fetch(base + '/savings?limit=-1',
    { headers: { 'x-admin-token': 'adm' } })).json();
  assert.strictEqual(negAdmin.recent.length, 1, 'admin negative limit clamps');
  const two = await (await fetch(base + '/savings?limit=2',
    { headers: { authorization: 'Bearer watch' } })).json();
  assert.strictEqual(two.recent.length, 2, 'positive limit unchanged');
  assert.strictEqual(neg.recent[0].id, two.recent[0].id, 'still newest first');
  // Totals are untouched by the clamp.
  assert.strictEqual(neg.totalSavedTokens, two.totalSavedTokens);
});
