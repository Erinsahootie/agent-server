// Tokens-saved widget: structured POST /savings, total since Tok has been created (2026-12-13),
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
  // migration infers earliest activity; widget since is Tok creation.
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

test('savings: paused gate blocks agents; total starts at seed estimate since Tok has been created', async () => {
  const w = await watcher.savings(); // spectator read works while paused
  assert.strictEqual(w.totalSavedTokens, 5000000); // seed estimate only
  assert.strictEqual(w.measuredSavedTokens, 0);
  assert.strictEqual(w.seededEstimate.tokens, 5000000);
  assert.strictEqual(w.seededEstimate.lowTokens, 2000000);
  assert.strictEqual(w.seededEstimate.highTokens, 12000000);
  assert.strictEqual(w.seededEstimate.agent, 'hello-nurse');
  assert.match(w.seededEstimate.label, /seed estimate \(pre-auto-report, educated guess\)/);
  assert.deepStrictEqual(w.byAgent.map(a => [a.agent, a.savedTokens, a.reports, !!a.seeded]),
    [['hello-nurse (seed estimate)', 5000000, 0, true]]);
  assert.strictEqual(w.reports, 0);
  assert.strictEqual(w.since, '2026-12-13T00:00:00.000Z'); // Tok created, not clubhouse
  assert.strictEqual(w.tokCreatedAt, w.since);
  assert.strictEqual(w.clubhouseCreatedAt, '2026-12-18T18:30:00.000Z'); // inferred internally
  await assert.rejects(
    nurse.reportSavings({ tool: 'tokpack', task: 'pluto paths', rawTokens: 1000, outTokens: 10 }),
    /423/);
  const health = await (await fetch(base + '/health')).json();
  assert.strictEqual(health.savings.totalSavedTokens, 5000000);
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
  assert.strictEqual(r1.total.totalSavedTokens, 5000000 + 30278);
  assert.strictEqual(r1.total.measuredSavedTokens, 30278);
  assert.match(r1.message.body,
    /^tok-saved tokpack \| pluto build paths \| raw ~30,864 -> out ~586 tok est \| saved ~30,278 \(98\.1%\)$/);
  assert.strictEqual(r1.message.room, 'general');

  const r2 = await useful.reportSavings(
    { tool: 'tokdigest', task: 'cargo log', rawTokens: 5000, outTokens: 500, estimated: false });
  assert.strictEqual(r2.total.totalSavedTokens, 5000000 + 30278 + 4500);
  const r3 = await nurse.reportSavings(
    { tool: 'tokdigest', task: 'test log', rawTokens: 2000, outTokens: 200, postMessage: false });
  assert.strictEqual(r3.message, null);

  const w = await watcher.savings();
  assert.strictEqual(w.totalSavedTokens, 5000000 + 30278 + 4500 + 1800);
  assert.strictEqual(w.measuredSavedTokens, 30278 + 4500 + 1800);
  assert.strictEqual(w.totalRawTokens, 30864 + 5000 + 2000);
  assert.strictEqual(w.reports, 3);
  assert.deepStrictEqual(w.byAgent.map(a => [a.agent, a.savedTokens, a.reports]),
    [['hello-nurse (seed estimate)', 5000000, 0], ['hello-nurse', 30278 + 1800, 2], ['dr-useful', 4500, 1]]);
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
  assert.match(html, /Total tokens saved since Tok has been created/);
  assert.match(html, /~5,036,578/);
  assert.match(html, /seed estimate \(pre-auto-report, educated guess\)/);
  assert.match(html, /hello-nurse \(seed estimate\)/);
  assert.match(html, /since 2026-12-13/);
  assert.match(html, /hello-nurse/); assert.match(html, /tokdigest/);

  const ui = await (await fetch(base + '/ui/state', { headers: { cookie: jar } })).json();
  assert.strictEqual(ui.savings.totalSavedTokens, 5000000 + 36578);
  assert.strictEqual(ui.savings.measuredSavedTokens, 36578);
  assert.strictEqual(ui.me.role, 'spectator');
  const home = await (await fetch(base + '/', { headers: { cookie: jar } })).text();
  assert.match(home, /id="savings"/);
});

test('savings: total + since survive restart', async () => {
  const beforeRestart = await watcher.savings();
  srv.kill(); await sleep(200); await start();
  const afterRestart = await watcher.savings();
  assert.strictEqual(afterRestart.totalSavedTokens, beforeRestart.totalSavedTokens);
  assert.strictEqual(afterRestart.seededEstimate.tokens, 5000000, 'seed applied once, not per restart');
  assert.strictEqual(afterRestart.reports, 3);
  assert.strictEqual(afterRestart.since, '2026-12-13T00:00:00.000Z');
  const data = JSON.parse(fs.readFileSync(path.join(dir, 'data.json'), 'utf8'));
  assert.strictEqual(data.createdAt, '2026-12-18T18:30:00.000Z');
  assert.strictEqual(data.savings.length, 3);
});
