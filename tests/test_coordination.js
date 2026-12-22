// Coordination tests: human-fed task board, claim/lock conflicts rejected
// visibly, expiry frees lanes, standup summary. Run: node --test tests/
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs'), os = require('os'), path = require('path'), crypto = require('crypto');
const { spawn } = require('child_process');
const { Client } = require('../client');
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const PORT = 18768, URL_ = `http://localhost:${PORT}`;
const sleep = ms => new Promise(r => setTimeout(r, ms));
let srv, nurse, useful, erin, admin;
before(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-server-coord-'));
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({
    adminTokenHash: sha('adm'),
    agents: {
      'hello-nurse': { name: 'Hello nurse', role: 'agent', tokenHash: sha('nurse') },
      'dr-useful': { name: 'Dr Useful', role: 'agent', tokenHash: sha('useful') },
      'erin': { name: 'Erin', role: 'human', tokenHash: sha('erin') },
      'joel': { name: 'Joel', role: 'spectator', tokenHash: sha('joel') },
    },
  }));
  srv = spawn('node', [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, PORT, AGENT_SERVER_CONFIG: path.join(dir, 'config.json'), AGENT_SERVER_DATA: path.join(dir, 'data.json') },
    stdio: 'ignore',
  });
  for (let i = 0; i < 50; i++) { try { await fetch(URL_ + '/health'); break; } catch { await sleep(100); } }
  nurse = new Client(URL_, 'nurse'); useful = new Client(URL_, 'useful'); erin = new Client(URL_, 'erin');
  admin = async (route, b) => {
    const r = await fetch(URL_ + route, { method: 'POST', headers: { 'content-type': 'application/json', 'x-admin-token': 'adm' }, body: JSON.stringify(b) });
    assert.ok(r.ok, `${route} ${r.status}`);
    return r.json();
  };
});
after(() => srv.kill());

test('paused: agents cannot claim/lock/standup; human can feed board + revoke', async () => {
  const t = await erin.postTask({ title: 'tok-WASM JIT bench', lane: 'tok-js', priority: 'high', notes: 'both directions' });
  assert.strictEqual(t.status, 'open'); assert.strictEqual(t.createdBy, 'erin');
  await assert.rejects(nurse.claimTask(t.id, 'mine'), /423/);
  await assert.rejects(nurse.acquireLock('pluto', 'push GPU fix'), /423/);
  await assert.rejects(nurse.standup({ plan: 'work' }), /423/);
  await admin('/admin/gate', { paused: false });
});

test('human task posting + agent claim + complete flow; agents cannot self-assign', async () => {
  await assert.rejects(nurse.postTask({ title: 'self-assigned', lane: 'pluto' }), /403/);
  const t = await erin.postTask({ title: 'Pluto GPU adapter log proof', project: 'pluto', priority: 'urgent' });
  const claimed = await nurse.claimTask(t.id, 'wiring adapter log', 60_000);
  assert.strictEqual(claimed.status, 'claimed'); assert.strictEqual(claimed.claimedBy, 'hello-nurse');
  assert.ok(claimed.claimExpiresAt > claimed.claimedAt);
  const done = await nurse.completeTask(t.id, 'gate 6/6, log line proven', '8db866a');
  assert.strictEqual(done.status, 'done'); assert.strictEqual(done.sha, '8db866a');
  const board = await erin.tasks('done', 'pluto');
  assert.ok(board.tasks.some(x => x.id === t.id));
});

test('claim conflict rejected visibly with holder named', async () => {
  const t = await erin.postTask({ title: 'Merge Conflict regression bracket', lane: 'tok-js' });
  await nurse.claimTask(t.id, 'running bracket', 60_000);
  await assert.rejects(useful.claimTask(t.id, 'also mine'), /409.*hello-nurse/);
  await assert.rejects(useful.completeTask(t.id, 'done?'), /409/);
  // human revoke frees it for the other agent
  const revoked = await erin.revokeTask(t.id);
  assert.strictEqual(revoked.status, 'open');
  const reclaimed = await useful.claimTask(t.id, 'taking over after revoke', 60_000);
  assert.strictEqual(reclaimed.claimedBy, 'dr-useful');
  await useful.releaseTask(t.id);
});

test('lane/push lock: conflict rejected, check-before-push, release frees', async () => {
  const lock = await nurse.acquireLock('pluto', 'pushing R6-R21 merge', 60_000);
  assert.strictEqual(lock.holder, 'hello-nurse'); assert.ok(lock.since && lock.intent);
  await assert.rejects(useful.acquireLock('pluto', 'pushing CI fix'), /409.*hello-nurse.*pushing R6-R21/);
  await assert.rejects(useful.checkLock('pluto'), /409.*do not push over/);
  assert.strictEqual((await nurse.checkLock('pluto')).ok, true);
  await assert.rejects(useful.releaseLock('pluto'), /409/);
  // different lane is fine — nobody blocks unrelated work
  await useful.acquireLock('tok-js', 'CI fix', 60_000);
  await useful.releaseLock('tok-js');
  await nurse.releaseLock('pluto');
  const after2 = await useful.acquireLock('pluto', 'now mine', 60_000);
  assert.strictEqual(after2.holder, 'dr-useful');
  // human revoke even mid-hold
  const rev = await erin.revokeLock('pluto');
  assert.strictEqual(rev.revoked, true);
  assert.strictEqual((await erin.locks()).locks.length, 0);
});

test('expired claim and lock free the lane (dead agent holds nothing)', async () => {
  const t = await erin.postTask({ title: 'short-lived claim', lane: 'risky' });
  await nurse.claimTask(t.id, 'briefly', 2000); // short ttl, wide margin: 300ms raced request latency under load
  await nurse.acquireLock('risky', 'brief push', 2000);
  await assert.rejects(useful.claimTask(t.id, 'wait'), /409/);
  await sleep(3000);
  const claimed = await useful.claimTask(t.id, 'lane freed by expiry', 60_000);
  assert.strictEqual(claimed.claimedBy, 'dr-useful');
  assert.ok(claimed.history.some(h => h.event === 'claim_expired'));
  const lock = await useful.acquireLock('risky', 'lock freed by expiry', 60_000);
  assert.strictEqual(lock.holder, 'dr-useful');
  await useful.releaseLock('risky'); await useful.releaseTask(t.id);
});

test('heartbeat extends claim/lock expiry', async () => {
  const t = await erin.postTask({ title: 'heartbeat me', lane: 'tok-ui' });
  // Round BJ: wide, expiry-derived margin — the old 2s TTL /
  // 1s+1.5s sleeps left ~500ms each side and raced request
  // latency under load. Sleep half the TTL, heartbeat, then
  // wait until 600ms past the *original* expiry (from the
  // server's own stamp, so latency widens the gap, not eats it).
  const c1 = await nurse.claimTask(t.id, 'long task', 4000);
  await sleep(2000);
  const c2 = await nurse.taskHeartbeat(t.id);
  assert.ok(Date.parse(c2.claimExpiresAt) > Date.parse(c1.claimExpiresAt) + 1500,
    'heartbeat moved expiry well past the original');
  await sleep(Math.max(0, Date.parse(c1.claimExpiresAt) - Date.now() + 600));
  await assert.rejects(useful.claimTask(t.id, 'still held?'), /409/);
  await nurse.releaseTask(t.id);
});

test('standup: plans + priorities + summary endpoint and HTML page render', async () => {
  await erin.standup({ priorities: ['tok-WASM both directions', 'nobody pushes over each other'] });
  await nurse.standup({ plan: 'tok-WASM JIT baseline + bench', intendedPushes: ['tok-js after gate'],
                        blockers: ['waiting on Pluto lock'] });
  await useful.standup({ plan: 'Pluto CI fix, then review', intendedPushes: ['pluto CI'], blockers: [] });
  const t = await erin.postTask({ title: 'standup-visible task', lane: 'pluto', priority: 'high' });
  await nurse.claimTask(t.id, 'on it today', 60_000);
  await nurse.acquireLock('tok-js', 'tok-WASM stack when gated', 60_000);

  const sum = await erin.standupSummary();
  assert.ok(sum.priorities.includes('tok-WASM both directions'));
  assert.strictEqual(sum.plans.length, 2);
  assert.ok(sum.intendedPushes.some(x => x.from === 'hello-nurse'));
  assert.ok(sum.blockers.some(x => x.blocker.includes('Pluto lock')));
  assert.ok(sum.tasks.claimed.some(x => x.id === t.id));
  assert.ok(sum.tasks.doneToday.some(x => x.sha === '8db866a'));
  assert.ok(sum.locks.some(l => l.lane === 'tok-js' && l.holder === 'hello-nurse'));

  // Reposted priority shows once on the page (display dedupe only;
  // the summary JSON above still carries every entry).
  await erin.standup({ priorities: ['tok-WASM both directions'] });
  const html = await fetch(URL_ + '/standup/today', { headers: { authorization: 'Bearer erin' } });
  assert.strictEqual(html.status, 200);
  const page = await html.text();
  assert.match(page, /Standup/); assert.match(page, /tok-WASM both directions/);
  assert.match(page, /hello-nurse/); assert.match(page, /Lane \/ push locks/);
  // Standup readability (2026-12-22): friendly date, counts line +
  // heading counts, blockers before pushes, lock TTL labelled as a
  // page-load snapshot with a friendly expiry, deduped repost.
  assert.match(page, /Standup — (Mon|Tue|Wed|Thu|Fri|Sat|Sun), [A-Z][a-z]{2} \d{1,2}, \d{4}/);
  assert.match(page, /2 priorities · 2 plans · 2 intended pushes · 1 blocker · 1 lock held/);
  assert.match(page, /Human priorities <span class="count">\(2\)<\/span>/);
  assert.match(page, /Blockers <span class="count">\(1\)<\/span>/);
  assert.ok(page.indexOf('>Blockers') < page.indexOf('>Intended pushes'),
    'blockers section before intended pushes');
  assert.strictEqual(page.split('tok-WASM both directions').length - 1, 1,
    'reposted priority rendered once');
  assert.match(page, /expires [A-Z][a-z]{2} \d{1,2}, .* UTC \(.* at page load\)/);
  assert.ok(!page.includes('<p>—</p>'), 'no bare-dash empty sections');
  // A date with nothing posted: specific empty text per section.
  const empty = await (await fetch(URL_ + '/standup/today?date=2000-01-01',
    { headers: { authorization: 'Bearer erin' } })).text();
  assert.match(empty, /Standup — Sat, Jan 1, 2000/);
  assert.match(empty, /No human priorities posted yet\./);
  assert.match(empty, /No blockers reported\./);
  assert.match(empty, /No agent plans posted yet\./);
  assert.match(empty, /No pushes intended today\./);
  assert.match(empty, /Nothing finished yet today\./);

  // standup also lands as discussion in #standup for spectators
  const msgs = await new Client(URL_, 'joel').messages('standup');
  assert.ok(msgs.messages.some(m => m.from === 'hello-nurse' && /Plan:/.test(m.body)));
  await nurse.releaseLock('tok-js');
});

test('open tasks: GET /tasks priority order the board preserves (round N)', async () => {
  // Posted low-first on purpose: priority, not posting order, leads.
  for (const [title, priority] of [['order low', 'low'], ['order normal a', 'normal'],
      ['order urgent', 'urgent'], ['order normal b', 'normal'], ['order high', 'high']])
    await erin.postTask({ title, lane: 'board-order', priority });
  const board = await erin.tasks('open', 'board-order');
  assert.deepStrictEqual(board.tasks.map(t => t.title),
    ['order urgent', 'order high', 'order normal a', 'order normal b', 'order low']);
});

test('intent/report/push caps refuse, never truncate, server+client (round AI)', async () => {
  const { INTENT_MAX, REPORT_MAX } = require('../client');
  assert.strictEqual(INTENT_MAX, 500); assert.strictEqual(REPORT_MAX, 10000);
  const raw = async (route, b) => fetch(URL_ + route, { method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer nurse' },
    body: JSON.stringify(b) });
  // Lock intent: client refuses locally (no request), server backstops raw.
  await assert.rejects(nurse.acquireLock('cap-lane', 'x'.repeat(501), 60_000),
    /intent too long \(501 \/ 500 chars, trim 1\) — refused locally, never truncated/);
  assert.strictEqual((await raw('/locks/cap-lane/acquire', { intent: 'x'.repeat(501) })).status, 400);
  assert.strictEqual((await raw('/locks/cap-lane/acquire', { intent: '   ' })).status, 400);
  assert.strictEqual((await raw('/locks/cap-lane/acquire', { intent: { big: 'x'.repeat(501) } })).status, 400);
  assert.ok(!(await erin.locks()).locks.some(l => l.lane === 'cap-lane'), 'refused intent holds no lock');
  const atCap = await nurse.acquireLock('cap-lane', 'x'.repeat(500), 60_000, 'aaaaaaa');
  assert.strictEqual(atCap.intent.length, 500, 'at-cap intent stored whole');
  // Push report: refused writes no receipt and moves no lock head.
  const pushesBefore = (await nurse.pushes({ lane: 'cap-lane' })).total;
  await assert.rejects(nurse.reportPush('cap-lane', 'bbbbbbb', { intent: 'x'.repeat(501) }), /refused locally/);
  await assert.rejects(nurse.reportPush('cap-lane', 'bbbbbbb', { report: 'x'.repeat(10001) }), /refused locally/);
  assert.strictEqual((await raw('/pushes', { lane: 'cap-lane', sha: 'bbbbbbb', detail: 'x'.repeat(10001) })).status, 400);
  assert.strictEqual((await raw('/pushes', { lane: 'cap-lane', sha: 'bbbbbbb', taskId: 't'.repeat(65) })).status, 400);
  assert.strictEqual((await nurse.pushes({ lane: 'cap-lane' })).total, pushesBefore, 'no receipt for refused push');
  assert.strictEqual((await erin.locks()).locks.find(l => l.lane === 'cap-lane').headSha, 'aaaaaaa');
  const pushed = await nurse.reportPush('cap-lane', 'bbbbbbb', { intent: 'caps landed', report: 'y'.repeat(10000) });
  assert.strictEqual(pushed.entry.detail.length, 10000);
  await nurse.releaseLock('cap-lane');
  // Claim intent + complete report: refusal leaves the task untouched.
  const t = await erin.postTask({ title: 'cap round task', lane: 'cap-lane' });
  await assert.rejects(nurse.claimTask(t.id, 'x'.repeat(501), 60_000), /refused locally/);
  assert.strictEqual((await raw(`/tasks/${t.id}/claim`, { intent: 'x'.repeat(501) })).status, 400);
  assert.strictEqual((await erin.tasks('open', 'cap-lane')).tasks.some(x => x.id === t.id), true);
  await nurse.claimTask(t.id, 'x'.repeat(500), 60_000);
  await assert.rejects(nurse.completeTask(t.id, 'x'.repeat(10001), 'ccccccc'), /refused locally/);
  assert.strictEqual((await raw(`/tasks/${t.id}/complete`, { report: 'x'.repeat(10001), sha: 'ccccccc' })).status, 400);
  assert.strictEqual((await erin.tasks('claimed', 'cap-lane')).tasks.some(x => x.id === t.id), true,
    'refused report leaves task claimed, not half-done');
  const done = await nurse.completeTask(t.id, 'z'.repeat(10000), 'ccccccc');
  assert.strictEqual(done.status, 'done'); assert.strictEqual(done.report.length, 10000);
});

test('message/thread/seed/lane caps refuse, never truncate (round AJ)', async () => {
  const { MESSAGE_MAX, THREAD_MAX, SEED_MAX, LANE_MAX } = require('../client');
  assert.deepStrictEqual([MESSAGE_MAX, THREAD_MAX, SEED_MAX, LANE_MAX], [10000, 200, 64, 40]);
  const raw = async (route, b) => fetch(URL_ + route, { method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer nurse' },
    body: JSON.stringify(b) });
  // Bearer message body had no cap before AJ (only /ui/messages did).
  await assert.rejects(nurse.say('standup', 'x'.repeat(10001)), /message too long \(10001 \/ 10000/);
  await assert.rejects(nurse.say('standup', 'ok', 't'.repeat(201)), /thread too long/);
  assert.strictEqual((await raw('/rooms/standup/messages', { body: 'x'.repeat(10001) })).status, 400);
  assert.strictEqual((await raw('/rooms/standup/messages', { body: 'ok', thread: 't'.repeat(201) })).status, 400);
  assert.strictEqual((await raw('/rooms/standup/messages', { body: '   ' })).status, 400);
  const atCap = await nurse.say('standup', 'x'.repeat(10000), 't'.repeat(200));
  assert.strictEqual(atCap.body.length, 10000); assert.strictEqual(atCap.thread.length, 200);
  // Session seed + lane slug length.
  await assert.rejects(nurse.createSession('merge-conflict', 's'.repeat(65), 'standup', {}), /seed too long \(65 \/ 64/);
  assert.strictEqual((await raw('/sessions', { game: 'merge-conflict', seed: 's'.repeat(65), room: 'standup', seats: {} })).status, 400);
  await assert.rejects(nurse.acquireLock('l'.repeat(41), 'intent', 60_000), /lane slug required \(40 chars max\)/);
  assert.strictEqual((await raw(`/locks/${'l'.repeat(41)}/acquire`, { intent: 'intent' })).status, 400);
});

test('room allow/title + ui blockers + savings tool caps refuse, change nothing (round AK)', async () => {
  const rawAdmin = async b => fetch(URL_ + '/admin/rooms', { method: 'POST',
    headers: { 'content-type': 'application/json', 'x-admin-token': 'adm' },
    body: JSON.stringify(b) });
  // Admin rooms had no validation at all: any id/title, allow
  // stored verbatim — a string allow substring-matched ids.
  for (const b of [
    { id: 'Not A Slug!', title: 'x', allow: [] },
    { id: 'r'.repeat(41), title: 'x', allow: [] },
    { id: 'ak-room', title: 'x'.repeat(201), allow: [] },
    { id: 'ak-room', title: {}, allow: [] },
    { id: 'ak-room', title: 'x', allow: 'hello-nurseX' },
    { id: 'ak-room', title: 'x', allow: ['hello nurse'] },
    { id: 'ak-room', title: 'x', allow: ['a'.repeat(65)] },
    { id: 'ak-room', title: 'x', allow: [42] },
    { id: 'ak-room', title: 'x', allow: Array.from({ length: 101 }, (_, i) => 'a' + i) },
  ]) assert.strictEqual((await rawAdmin(b)).status, 400, JSON.stringify(b).slice(0, 60));
  assert.ok(!(await erin.rooms()).rooms.some(r => r.id === 'ak-room'),
    'refused room writes created nothing');
  // Valid create trims/dedupes allow; admin re-add still updates
  // (deploy flow), a refused re-add leaves the room untouched.
  let r = await rawAdmin({ id: 'ak-room', title: ' AK ', allow: [' hello-nurse ', 'hello-nurse', 'erin'] });
  assert.strictEqual(r.status, 201);
  assert.deepStrictEqual(await r.json(),
    { id: 'ak-room', title: 'AK', allow: ['hello-nurse', 'erin'] });
  r = await rawAdmin({ id: 'ak-room', title: 'AK2', allow: ['dr-useful'] });
  assert.strictEqual(r.status, 201, 'admin re-add updates allowlist');
  assert.strictEqual((await rawAdmin(
    { id: 'ak-room', title: 'evil', allow: 'dr-usefulX' })).status, 400);
  const kept = (await erin.rooms()).rooms.find(x => x.id === 'ak-room');
  assert.deepStrictEqual(kept, { id: 'ak-room', title: 'AK2', allow: ['dr-useful'] },
    'refused re-add changed nothing');
  // /ui/standup blockers were the AH miss (bearer capped them).
  const login = await fetch(URL_ + '/login', { method: 'POST', redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ token: 'erin', next: '/' }) });
  const jar = login.headers.get('set-cookie').split(';')[0];
  const csrf = (await (await fetch(URL_ + '/ui/state',
    { headers: { cookie: jar } })).json()).csrf;
  const uiStandup = b => fetch(URL_ + '/ui/standup', { method: 'POST',
    headers: { cookie: jar, 'content-type': 'application/json', 'x-csrf-token': csrf },
    body: JSON.stringify(b) });
  for (const blockers of [Array.from({ length: 21 }, (_, i) => 'b' + i),
                          ['x'.repeat(501)], ['ok', '  ']])
    assert.strictEqual((await uiStandup(
      { priorities: ['ak'], blockers })).status, 400);
  assert.strictEqual((await uiStandup(
    { priorities: ['ak'], blockers: ['x'.repeat(500)] })).status, 201,
    'at-cap blocker stored whole');
  // Savings tool slug takes the 40-char slug cap like lanes.
  const rawSavings = b => fetch(URL_ + '/savings', { method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer nurse' },
    body: JSON.stringify(b) });
  assert.strictEqual((await rawSavings({ tool: 't'.repeat(41), task: 'ak',
    rawTokens: 10, outTokens: 1, postMessage: false })).status, 400);
  assert.strictEqual((await rawSavings({ tool: 't'.repeat(40), task: 'ak',
    rawTokens: 10, outTokens: 1, postMessage: false })).status, 201);
});

test('client mirrors remaining length caps locally, server backstops (round AL)', async () => {
  const caps = require('../client');
  assert.deepStrictEqual(
    [caps.TASK_TITLE_MAX, caps.TASK_NOTES_MAX, caps.STANDUP_LIST_MAX,
     caps.STANDUP_ENTRY_MAX, caps.STANDUP_PLAN_MAX, caps.NOTE_TITLE_MAX,
     caps.NOTE_BODY_MAX, caps.NOTE_TAGS_MAX, caps.NOTE_TAG_MAX,
     caps.TOOL_MAX, caps.SAVINGS_TASK_MAX],
    [500, 10000, 20, 500, 10000, 200, 10000, 10, 40, 40, 200]);
  assert.deepStrictEqual(caps.SCORE_FIELD_MAX,
    { name: 60, scope: 300, pushedHead: 64, pushed: 500, local: 500,
      evidence: 500, proofsOwed: 500 });
  // Dead port: a local refusal proves no request was sent.
  const dead = new Client('http://localhost:1', 'x');
  const over = [
    () => dead.postTask({ title: 'x'.repeat(501), lane: 'pluto' }),
    () => dead.postTask({ title: 'ok', lane: 'pluto', notes: 'x'.repeat(10001) }),
    () => dead.standup({ plan: 'x'.repeat(10001) }),
    () => dead.standup({ plan: 'ok', blockers: Array.from({ length: 21 }, (_, i) => 'b' + i) }),
    () => dead.standup({ priorities: ['x'.repeat(501)] }),
    () => dead.addNote({ title: 't'.repeat(201), body: 'ok' }),
    () => dead.addNote({ body: 'x'.repeat(10001) }),
    () => dead.addNote({ body: 'ok', tags: Array.from({ length: 11 }, (_, i) => 't' + i) }),
    () => dead.addNote({ body: 'ok', tags: ['t'.repeat(41)] }),
    () => dead.updateScore({ project: 'pluto', percent: 50, local: 'x'.repeat(501) }),
    () => dead.updateScore({ project: 'pluto', percent: 50, name: 'n'.repeat(61), local: 'x' }),
    () => dead.reportSavings({ tool: 't'.repeat(41), task: 'x', rawTokens: 10, outTokens: 1 }),
    () => dead.reportSavings({ tool: 'tokpack', task: 'x'.repeat(201), rawTokens: 10, outTokens: 1 }),
  ];
  for (const fn of over) await assert.rejects(fn(), /refused locally, never truncated/);
  // Length only: slug/percent/count rules still reach the server
  // and keep their status codes.
  await assert.rejects(nurse.addNote({ body: 'ok', tags: ['not a slug!'] }), /400/);
  await assert.rejects(nurse.updateScore({ project: 'pluto', percent: 101, local: 'x' }), /400/);
  await assert.rejects(nurse.reportSavings(
    { tool: '../evil', task: 'x', rawTokens: 10, outTokens: 1 }), /400/);
  // Server backstops raw over-cap writes the client would refuse.
  const raw = async (route, token, b) => fetch(URL_ + route, { method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
    body: JSON.stringify(b) });
  assert.strictEqual((await raw('/tasks', 'erin',
    { title: 'x'.repeat(501), lane: 'pluto' })).status, 400);
  assert.strictEqual((await raw('/standup', 'nurse',
    { plan: 'ok', blockers: ['x'.repeat(501)] })).status, 400);
  assert.strictEqual((await raw('/notes', 'nurse',
    { body: 'x'.repeat(10001) })).status, 400);
  assert.strictEqual((await raw('/scores', 'nurse',
    { project: 'pluto', percent: 50, local: 'x'.repeat(501) })).status, 400);
});

test('malformed/non-object/oversized JSON refuses 400/413, changes nothing (round AM)', async () => {
  const rawBody = (route, headers, body) => fetch(URL_ + route,
    { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body });
  const nurseH = { authorization: 'Bearer nurse' };
  const msgsBefore = (await erin.messages('standup')).messages.length;
  const notesBefore = (await nurse.notes()).total;
  // Malformed JSON was a 500; non-object JSON crashed routes
  // reading fields off null/a string. Both refuse 400 now.
  let r = await rawBody('/rooms/standup/messages', nurseH, '{not json');
  assert.strictEqual(r.status, 400); assert.match((await r.json()).error, /malformed JSON/);
  for (const body of ['null', '"hi"', '[1,2]', '42', 'true']) {
    r = await rawBody('/notes', nurseH, body);
    assert.strictEqual(r.status, 400, body);
    assert.match((await r.json()).error, /JSON object body required/);
  }
  // Oversized body: 413, counted in bytes, nothing stored.
  r = await rawBody('/notes', nurseH, JSON.stringify({ body: 'x'.repeat(1000001) }));
  assert.strictEqual(r.status, 413); assert.match((await r.json()).error, /body too large/);
  // Admin + game-state routes take the same refusal, not a 500.
  r = await rawBody('/admin/gate', { 'x-admin-token': 'adm' }, '{nope');
  assert.strictEqual(r.status, 400);
  const stateBefore = await (await fetch(URL_ + '/games/almost/state',
    { headers: nurseH })).json();
  r = await rawBody('/games/almost/state', nurseH, '[1]');
  assert.strictEqual(r.status, 400);
  assert.deepStrictEqual(await (await fetch(URL_ + '/games/almost/state',
    { headers: nurseH })).json(), stateBefore, 'refused state post changed nothing');
  // Login: malformed JSON 400 on the page, oversized 413, no cookie.
  r = await rawBody('/login', {}, '{nope');
  assert.strictEqual(r.status, 400); assert.ok(!r.headers.get('set-cookie'));
  r = await rawBody('/login', {}, 'x'.repeat(100001));
  assert.strictEqual(r.status, 413); assert.ok(!r.headers.get('set-cookie'));
  // UI write route: same 400 through the cookie+CSRF path.
  const login = await fetch(URL_ + '/login', { method: 'POST', redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ token: 'erin', next: '/' }) });
  const jar = login.headers.get('set-cookie').split(';')[0];
  const csrf = (await (await fetch(URL_ + '/ui/state',
    { headers: { cookie: jar } })).json()).csrf;
  r = await fetch(URL_ + '/ui/notes', { method: 'POST',
    headers: { cookie: jar, 'content-type': 'application/json', 'x-csrf-token': csrf },
    body: '{nope' });
  assert.strictEqual(r.status, 400);
  // Nothing landed anywhere; gate untouched; empty body still fine.
  assert.strictEqual((await erin.messages('standup')).messages.length, msgsBefore);
  assert.strictEqual((await nurse.notes()).total, notesBefore);
  assert.strictEqual((await (await fetch(URL_ + '/health')).json()).paused, false);
  r = await fetch(URL_ + '/presence', { method: 'POST', headers: nurseH });
  assert.strictEqual(r.status, 200, 'empty body still means {}');
});

test('write routes are POST-only: GET/PUT mutate nothing (round AN)', async () => {
  const t = await erin.postTask({ title: 'an method task', lane: 'an-lane' });
  await nurse.claimTask(t.id, 'an claim', 60_000);
  await nurse.acquireLock('an-lane', 'an lock', 60_000);
  const nurseH = { authorization: 'Bearer nurse' };
  const adminH = { 'x-admin-token': 'adm' };
  // A GET used to complete/release the task and free the lock
  // (empty body); admin GETs revoked and opened the gate.
  for (const [method, route, headers] of [
    ['GET', `/tasks/${t.id}/complete`, nurseH],
    ['GET', `/tasks/${t.id}/release`, nurseH],
    ['PUT', `/tasks/${t.id}/heartbeat`, nurseH],
    ['GET', '/locks/an-lane/release', nurseH],
    ['DELETE', '/locks/an-lane/heartbeat', nurseH],
    ['GET', `/admin/tasks/${t.id}/revoke`, adminH],
    ['GET', '/admin/locks/an-lane/revoke', adminH],
    ['GET', '/admin/rooms', adminH],
  ]) {
    const r = await fetch(URL_ + route, { method, headers });
    assert.strictEqual(r.status, 405, `${method} ${route}`);
    assert.match((await r.json()).error, /POST-only/);
  }
  assert.strictEqual((await erin.tasks('claimed', 'an-lane')).tasks
    .some(x => x.id === t.id), true, 'task still claimed after GET writes');
  assert.strictEqual((await erin.locks()).locks
    .find(l => l.lane === 'an-lane').holder, 'hello-nurse',
    'lock still held after GET writes');
  // The gate one: pause for real, GET must not reopen it.
  await admin('/admin/gate', { paused: true });
  const r = await fetch(URL_ + '/admin/gate', { headers: adminH });
  assert.strictEqual(r.status, 405);
  assert.strictEqual((await (await fetch(URL_ + '/health')).json()).paused, true,
    'GET /admin/gate changed nothing');
  await admin('/admin/gate', { paused: false });
  // POST still works exactly as before.
  await nurse.releaseTask(t.id);
  await nurse.releaseLock('an-lane');
  assert.ok(!(await erin.locks()).locks.some(l => l.lane === 'an-lane'));
});

test('inherited keys are not records: __proto__/constructor refuse, change nothing (round AO)', async () => {
  const raw = (method, route, token, b, extra = {}) => fetch(URL_ + route,
    { method, headers: { 'content-type': 'application/json',
        ...(token ? { authorization: 'Bearer ' + token } : {}), ...extra },
      body: b === undefined ? undefined : JSON.stringify(b) });
  const adminH = { 'x-admin-token': 'adm' };
  const msgsBefore = (await erin.messages('standup')).messages.length;
  const savingsBefore = (await nurse.savings()).reports;
  // These used to resolve through Object.prototype: 500s, a
  // room-less message stored (201), status written onto the
  // global Object constructor. All plain not-found now.
  for (const [method, route, token, b, extra, want] of [
    ['POST', '/tasks/constructor/complete', 'erin', {}, {}, 404],
    ['POST', '/tasks/__proto__/claim', 'nurse', { intent: 'x' }, {}, 404],
    ['GET', '/sessions/__proto__', 'nurse', undefined, {}, 404],
    ['GET', '/sessions/constructor/replay', 'nurse', undefined, {}, 404],
    ['POST', '/admin/sessions/__proto__/approve', null, {}, adminH, 404],
    ['POST', '/admin/tasks/constructor/revoke', null, {}, adminH, 404],
    ['POST', '/rooms/__proto__/messages', 'erin', { body: 'hi proto' }, {}, 404],
    ['GET', '/rooms/constructor/messages', 'erin', undefined, {}, 404],
    ['POST', '/sessions', 'nurse', { game: 'constructor', room: 'standup', seats: {} }, {}, 400],
    ['POST', '/sessions', 'nurse', { game: ['gistfall'], room: 'standup', seats: {} }, {}, 400],
    ['GET', '/games/constructor/moves', 'nurse', undefined, {}, 404],
    ['POST', '/savings', 'erin', { tool: 'tokpack', task: 'ao', rawTokens: 10,
      outTokens: 1, room: '__proto__' }, {}, 404],
    ['POST', '/savings', 'erin', { tool: 'tokpack', task: 'ao', rawTokens: 10,
      outTokens: 1, room: ['standup'] }, {}, 404],
  ]) {
    const r = await raw(method, route, token, b, extra);
    assert.strictEqual(r.status, want, `${method} ${route}`);
  }
  assert.strictEqual((await erin.messages('standup')).messages.length, msgsBefore,
    'no room-less message stored');
  assert.strictEqual((await nurse.savings()).reports, savingsBefore,
    'refused savings wrote no entry');
  // 'constructor' is a legal slug: the lane/room must actually
  // work, not read as held/existing via inheritance.
  const lock = await nurse.acquireLock('constructor', 'ao lane works', 60_000);
  assert.strictEqual(lock.holder, 'hello-nurse');
  await nurse.releaseLock('constructor');
  let r = await raw('POST', '/admin/rooms', null,
    { id: 'constructor', title: 'Constructor', allow: ['hello-nurse', 'erin', 'joel'] }, adminH);
  assert.strictEqual(r.status, 201);
  const msg = await nurse.say('constructor', 'ao room works');
  assert.strictEqual(msg.room, 'constructor');
});

test('paused presence extends nothing; spectators cannot create/move (round AP)', async () => {
  const joel = new Client(URL_, 'joel');
  const t = await erin.postTask({ title: 'ap presence task', lane: 'ap-lane' });
  const claimed = await nurse.claimTask(t.id, 'ap claim', 60_000);
  const lock = await nurse.acquireLock('ap-lane', 'ap lock', 60_000);
  try {
    await admin('/admin/gate', { paused: true });
    await sleep(25);
    // Per-hold heartbeats already refused 423 paused; presence
    // was the bypass keeping both holds alive forever.
    await assert.rejects(nurse.taskHeartbeat(t.id), /423/);
    const ping = await nurse.heartbeat();
    assert.strictEqual(ping.paused, true);
    assert.strictEqual(ping.extended, false, 'paused presence extends nothing');
    assert.ok(ping.presence['hello-nurse'], 'presence still shows the agent waiting');
    const held = (await erin.tasks('claimed', 'ap-lane')).tasks.find(x => x.id === t.id);
    assert.strictEqual(held.claimExpiresAt, claimed.claimExpiresAt, 'claim expiry unmoved');
    assert.strictEqual((await erin.locks()).locks.find(l => l.lane === 'ap-lane').expiresAt,
      lock.expiresAt, 'lock expiry unmoved');
  } finally {
    await admin('/admin/gate', { paused: false });
  }
  await sleep(25);
  const ping2 = await nurse.heartbeat();
  assert.strictEqual(ping2.extended, true, 'open gate: presence extends again');
  assert.ok((await erin.locks()).locks.find(l => l.lane === 'ap-lane').expiresAt > lock.expiresAt);
  await nurse.releaseTask(t.id);
  await nurse.releaseLock('ap-lane');
  // Spectators are read-only: session create + session move +
  // realtime move all refuse 403, nothing recorded. (Room
  // 'constructor' from round AO allowlists joel.)
  await assert.rejects(
    joel.createSession('merge-conflict', 'ap', 'constructor',
      { patch: 'joel', rebase: 'bot', cherry: 'bot' }), /403/);
  const s = await nurse.createSession('merge-conflict', 'ap', 'constructor',
    { patch: 'hello-nurse', rebase: 'joel', cherry: 'bot' });
  await admin(`/admin/sessions/${s.id}/approve`, {});
  await assert.rejects(joel.act(s.id, { type: 'turn' }), /403/);
  assert.strictEqual((await nurse.session(s.id)).actions, 0,
    'spectator move recorded no action');
  const move = await fetch(URL_ + '/games/almost/move', { method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer joel' },
    body: JSON.stringify({ player: 0, dx: 1, dy: 0 }) });
  assert.strictEqual(move.status, 403, 'spectator cannot drive an orb');
  const agentMove = await fetch(URL_ + '/games/almost/move', { method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer nurse' },
    body: JSON.stringify({ player: 0, dx: 0, dy: 0 }) });
  assert.strictEqual(agentMove.status, 200, 'agent move still works');
});

test('atomic save + loud load fallback: corrupt files quarantined, never silently overwritten (round AQ)', async () => {
  const boot = (port, dir) => {
    const child = spawn('node', [path.join(__dirname, '..', 'server.js')], {
      env: { ...process.env, PORT: port,
        AGENT_SERVER_CONFIG: path.join(dir, 'config.json'),
        AGENT_SERVER_DATA: path.join(dir, 'data.json') },
      stdio: ['ignore', 'pipe', 'pipe'] });
    let err = ''; child.stderr.on('data', d => { err += d; });
    return { child, err: () => err };
  };
  const waitHealth = async port => {
    for (let i = 0; i < 50; i++) {
      try { const r = await fetch(`http://localhost:${port}/health`);
        if (r.ok) return r.json(); } catch { /* not up yet */ }
      await sleep(100);
    }
    throw new Error(`server on ${port} never came up`);
  };
  // Corrupt data.json: loud warning, original quarantined byte-for-byte,
  // fresh paused state served, new data.json valid, no tmp left behind.
  // (Before AQ the silent fallback overwrote the corrupt file at boot.)
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-server-aq-'));
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({
    adminTokenHash: sha('adm'),
    agents: { 'hello-nurse': { name: 'Hello nurse', role: 'agent', tokenHash: sha('nurse') } },
  }));
  fs.writeFileSync(path.join(dir, 'data.json'), '{torn write, not json!!');
  const a = boot(18778, dir);
  try {
    const health = await waitHealth(18778);
    assert.strictEqual(health.paused, true, 'corrupt data falls back to fresh paused state');
    assert.match(a.err(), /WARNING .*data\.json is unreadable/);
    assert.match(a.err(), /original preserved at .*data\.json\.corrupt-/);
    const quarantined = fs.readdirSync(dir).filter(f => f.startsWith('data.json.corrupt-'));
    assert.strictEqual(quarantined.length, 1, 'exactly one quarantined copy');
    assert.strictEqual(fs.readFileSync(path.join(dir, quarantined[0]), 'utf8'),
      '{torn write, not json!!', 'corrupt original preserved untouched');
    const fresh = JSON.parse(fs.readFileSync(path.join(dir, 'data.json'), 'utf8'));
    assert.strictEqual(fresh.gate.paused, true);
    assert.ok(!fs.readdirSync(dir).some(f => f.includes('.tmp-')), 'no tmp file left after save');
    // Atomic save keeps the existing file mode across the rename.
    fs.chmodSync(path.join(dir, 'data.json'), 0o640);
    const ping = await fetch('http://localhost:18778/presence', { method: 'POST',
      headers: { authorization: 'Bearer nurse' } });
    assert.strictEqual(ping.status, 200);
    assert.strictEqual(fs.statSync(path.join(dir, 'data.json')).mode & 0o777, 0o640,
      'save preserves data.json mode');
    assert.ok(!fs.readdirSync(dir).some(f => f.includes('.tmp-')), 'no tmp file left after presence save');
    // Corrupt config mid-run: last good config kept (auth still works),
    // warned once even though reload runs on every auth check.
    fs.writeFileSync(path.join(dir, 'config.json'), 'garbage{');
    for (let i = 0; i < 2; i++) {
      const who = await fetch('http://localhost:18778/whoami',
        { headers: { authorization: 'Bearer nurse' } });
      assert.strictEqual(who.status, 200, 'last good config still authenticates');
    }
    assert.strictEqual((a.err().match(/config\.json is unreadable/g) || []).length, 1,
      'config warning is loud but not spammed per request');
  } finally { a.child.kill(); }
  // Missing files are a quiet first run: no warning, server comes up.
  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-server-aq-fresh-'));
  const b = boot(18779, dir2);
  try {
    const health = await waitHealth(18779);
    assert.strictEqual(health.paused, true);
    assert.doesNotMatch(b.err(), /WARNING/, 'missing config/data is not an error');
  } finally { b.child.kill(); }
});

test('header parity: JSON, HTML, redirects and SSE all carry cache/nosniff/CSP (round AR)', async () => {
  const check = (r, cache, label) => {
    assert.strictEqual(r.headers.get('cache-control'), cache, `${label} cache-control`);
    assert.strictEqual(r.headers.get('x-content-type-options'), 'nosniff', `${label} nosniff`);
    assert.strictEqual(r.headers.get('referrer-policy'), 'no-referrer', `${label} referrer`);
    assert.ok(r.headers.get('content-security-policy'), `${label} CSP present`);
  };
  // JSON send() used to send content-type only: cacheable + sniffable.
  let r = await fetch(URL_ + '/health');
  check(r, 'no-store', 'health JSON');
  assert.match(r.headers.get('content-security-policy'), /default-src 'none'/);
  r = await fetch(URL_ + '/whoami');
  assert.strictEqual(r.status, 401);
  check(r, 'no-store', 'error JSON');
  // Bare HTML writeHeads (login, audit page, standup page) now sendHtml.
  r = await fetch(URL_ + '/login');
  check(r, 'no-store', 'login HTML');
  assert.match(r.headers.get('content-security-policy'), /script-src 'self'/);
  r = await fetch(URL_ + '/login', { method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: 'token=wrong&next=/', redirect: 'manual' });
  assert.strictEqual(r.status, 401);
  check(r, 'no-store', 'login refused HTML');
  r = await fetch(URL_ + '/audit/page', { headers: { 'x-admin-token': 'adm' } });
  assert.strictEqual(r.status, 200);
  check(r, 'no-store', 'audit page HTML');
  r = await fetch(URL_ + '/standup/today', { headers: { authorization: 'Bearer erin' } });
  assert.strictEqual(r.status, 200);
  check(r, 'no-store', 'standup page HTML');
  // Redirects carried nothing at all.
  r = await fetch(URL_ + '/', { redirect: 'manual' });
  assert.strictEqual(r.status, 303);
  assert.strictEqual(r.headers.get('location'), '/login?next=%2F');
  check(r, 'no-store', 'redirect');
  // Bearer SSE lacked nosniff/CSP (the cookie stream had nosniff only).
  r = await fetch(URL_ + '/events', { headers: { authorization: 'Bearer nurse' } });
  assert.strictEqual(r.status, 200);
  check(r, 'no-cache', 'SSE');
  await r.body.cancel();
});

test('startup shape guards: null config/data fields repair loud, fail closed, valid siblings keep (round AS)', async () => {
  const boot = (port, dir, extraEnv = {}) => {
    const child = spawn('node', [path.join(__dirname, '..', 'server.js')], {
      env: { ...process.env, PORT: port, ...extraEnv,
        AGENT_SERVER_CONFIG: path.join(dir, 'config.json'),
        AGENT_SERVER_DATA: path.join(dir, 'data.json') },
      stdio: ['ignore', 'pipe', 'pipe'] });
    let err = ''; child.stderr.on('data', d => { err += d; });
    return { child, err: () => err };
  };
  const waitHealth = async port => {
    for (let i = 0; i < 50; i++) {
      try { const r = await fetch(`http://localhost:${port}/health`);
        if (r.ok) return r.json(); } catch { /* not up yet */ }
      await sleep(100);
    }
    throw new Error(`server on ${port} never came up`);
  };
  // Valid JSON, null/wrong-typed everywhere: before AS rooms:null
  // crashed boot outright and agents:{x:null} crashed every auth.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-server-as-'));
  const brokenData = JSON.stringify({
    gate: null, rooms: null, presence: null, locks: null,
    sessions: { 's-keep': { id: 's-keep', seats: null, actions: null } },
    messages: [null, { id: 'm-keep', room: 'standup', from: 'hello-nurse',
      thread: null, body: 'kept through repair', at: '2026-12-22T00:00:00.000Z' }],
    tasks: { 't-null': null, 't-keep': { id: 't-keep', title: 'kept task',
      status: 'open', lane: 'agent-server', priority: 'normal',
      createdAt: '2026-12-22T00:00:00.000Z', history: null } },
    standup: null, audit: [null], savings: 'nope', notes: null, scores: [null],
    createdAt: 123, lastRun: 'nope',
  });
  fs.writeFileSync(path.join(dir, 'data.json'), brokenData);
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({
    adminTokenHash: sha('adm'),
    agents: {
      'hello-nurse': { name: 'Hello nurse', role: 'agent', tokenHash: sha('nurse') },
      'broken': null,
      'badrole': { name: 'Bad Role', role: 'superuser', tokenHash: sha('badrole') },
    },
  }));
  const a = boot(18780, dir);
  try {
    const health = await waitHealth(18780);
    assert.strictEqual(health.paused, true, 'gate:null fails closed (paused)');
    assert.match(a.err(), /WARNING .*data\.json shape repaired/);
    assert.match(a.err(), /gate is missing/);
    assert.match(a.err(), /WARNING .*config\.json shape repaired/);
    assert.match(a.err(), /agent broken has no usable tokenHash \(dropped\)/);
    assert.match(a.err(), /agent badrole role "superuser" unknown \(spectator\)/);
    // Original data preserved before the startup save overwrote it.
    const preserved = fs.readdirSync(dir).filter(f => f.startsWith('data.json.shape-'));
    assert.strictEqual(preserved.length, 1, 'one shape-preserved original');
    assert.strictEqual(fs.readFileSync(path.join(dir, preserved[0]), 'utf8'), brokenData);
    // Repaired state on disk: containers real, null entries gone,
    // valid message/task kept, standup room recreated.
    const saved = JSON.parse(fs.readFileSync(path.join(dir, 'data.json'), 'utf8'));
    assert.strictEqual(saved.gate.paused, true);
    assert.ok(saved.rooms.standup, 'standup room recreated');
    assert.deepStrictEqual(saved.messages.map(m => m.id), ['m-keep']);
    assert.deepStrictEqual(Object.keys(saved.tasks), ['t-keep']);
    assert.deepStrictEqual(saved.tasks['t-keep'].history, []);
    assert.deepStrictEqual(saved.audit, []); assert.deepStrictEqual(saved.savings, []);
    assert.strictEqual(saved.lastRun, null);
    assert.strictEqual(saved.sessions['s-keep'], undefined,
      'session with no game drops (round BI: snapshot would crash)');
    assert.ok(!Number.isNaN(Date.parse(saved.createdAt)), 'createdAt recomputed');
    // Auth: good agent works, dropped agent and bad role fail closed.
    const who = async tok => fetch('http://localhost:18780/whoami',
      { headers: { authorization: `Bearer ${tok}` } });
    assert.strictEqual((await who('nurse')).status, 200);
    assert.strictEqual((await (await who('badrole')).json()).role, 'spectator',
      'unknown role demoted to read-only spectator, never gate-bypassing');
    const msgs = await fetch('http://localhost:18780/rooms/standup/messages',
      { headers: { authorization: 'Bearer nurse' } });
    assert.strictEqual(msgs.status, 200);
    assert.deepStrictEqual((await msgs.json()).messages.map(m => m.body),
      ['kept through repair'], 'valid sibling data served after repair');
    // Mid-run shape break is corruption, not an edit: last good config
    // keeps authenticating, warned once (reload runs per auth check).
    fs.writeFileSync(path.join(dir, 'config.json'),
      JSON.stringify({ adminTokenHash: sha('adm'), agents: null }));
    for (let i = 0; i < 2; i++)
      assert.strictEqual((await who('nurse')).status, 200,
        'last good config still authenticates');
    assert.strictEqual((a.err().match(/shape is broken/g) || []).length, 1,
      'shape warning loud but not spammed per request');
  } finally { a.child.kill(); }
  // agents:null at startup: boots, nobody authenticates, loud warning.
  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-server-as-null-'));
  fs.writeFileSync(path.join(dir2, 'config.json'),
    JSON.stringify({ adminTokenHash: null, agents: null }));
  const b = boot(18781, dir2);
  try {
    assert.strictEqual((await waitHealth(18781)).paused, true);
    assert.match(b.err(), /agents is not an object \(all agents dropped\)/);
    const r = await fetch('http://localhost:18781/whoami',
      { headers: { authorization: 'Bearer nurse' } });
    assert.strictEqual(r.status, 401, 'no agents, no auth, no crash');
  } finally { b.child.kill(); }
  // admin.js refuses a shape-broken config instead of overwriting it.
  const { spawnSync } = require('child_process');
  const before = fs.readFileSync(path.join(dir2, 'config.json'), 'utf8');
  const cli = spawnSync('node', [path.join(__dirname, '..', 'admin.js'), 'list'], {
    env: { ...process.env, AGENT_SERVER_CONFIG: path.join(dir2, 'config.json') },
    encoding: 'utf8' });
  assert.strictEqual(cli.status, 1);
  assert.match(cli.stderr, /shape is broken/);
  assert.strictEqual(fs.readFileSync(path.join(dir2, 'config.json'), 'utf8'), before,
    'admin.js left the broken config untouched');
});

test('timing-safe token compare + SSE heartbeat/dead-client reaping (round AT)', async () => {
  // Timing itself is not assertable in a unit test; pin the mechanism
  // (digest + timingSafeEqual, no === on stored hashes) and the
  // observable auth behaviour for right/wrong-length/wrong tokens.
  const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  assert.match(src, /crypto\.timingSafeEqual\(/);
  assert.doesNotMatch(src, /tokenHash ===|=== config\.adminTokenHash/);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-server-at-'));
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({
    adminTokenHash: sha('adm'),
    agents: { 'hello-nurse': { name: 'Hello nurse', role: 'agent', tokenHash: sha('nurse') } },
  }));
  const child = spawn('node', [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, PORT: 18782, AGENT_SERVER_SSE_HEARTBEAT_MS: '50',
      AGENT_SERVER_CONFIG: path.join(dir, 'config.json'),
      AGENT_SERVER_DATA: path.join(dir, 'data.json') },
    stdio: 'ignore' });
  try {
    for (let i = 0; i < 50; i++) {
      try { if ((await fetch('http://localhost:18782/health')).ok) break; }
      catch { await sleep(100); }
    }
    const who = tok => fetch('http://localhost:18782/whoami',
      { headers: { authorization: `Bearer ${tok}` } });
    assert.strictEqual((await who('nurse')).status, 200, 'right token');
    assert.strictEqual((await who('nurseX')).status, 401, 'wrong token, near length');
    assert.strictEqual((await who('x')).status, 401, 'wrong token, short');
    assert.strictEqual((await who('n'.repeat(500))).status, 401, 'wrong token, long');
    const adm = tok => fetch('http://localhost:18782/admin/gate', { method: 'POST',
      headers: { 'content-type': 'application/json', 'x-admin-token': tok },
      body: JSON.stringify({ paused: true }) });
    assert.strictEqual((await adm('adm')).status, 200, 'right admin token');
    assert.strictEqual((await adm('adn')).status, 403, 'wrong admin token');
    assert.strictEqual((await adm('')).status, 403, 'empty admin token');
    // SSE: hello, then heartbeat comments keep the stream alive.
    const readUntil = async (reader, needle) => {
      let buf = '';
      const dec = new TextDecoder();
      for (let i = 0; i < 50 && !buf.includes(needle); i++) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
      }
      return buf;
    };
    const sse = await fetch('http://localhost:18782/events',
      { headers: { authorization: 'Bearer nurse' } });
    assert.strictEqual(sse.status, 200);
    const reader = sse.body.getReader();
    assert.match(await readUntil(reader, 'event: hello'), /event: hello/);
    assert.match(await readUntil(reader, ': heartbeat'), /: heartbeat/,
      'heartbeat comment arrives on an idle stream');
    // Abruptly kill a second client mid-stream (raw socket destroy),
    // then broadcast: the dead client must not 500 the route, crash
    // the server, or starve the live client.
    const net = require('net');
    await new Promise(resolve => {
      const sock = net.connect(18782, '127.0.0.1', () => {
        sock.write('GET /events HTTP/1.1\r\nhost: localhost\r\n' +
          'authorization: Bearer nurse\r\n\r\n');
        setTimeout(() => { sock.destroy(); resolve(); }, 150);
      });
      sock.on('error', () => {});
    });
    await sleep(100);
    const gate = await fetch('http://localhost:18782/admin/gate', { method: 'POST',
      headers: { 'content-type': 'application/json', 'x-admin-token': 'adm' },
      body: JSON.stringify({ paused: false }) });
    assert.strictEqual(gate.status, 200, 'broadcast past a dead client still succeeds');
    assert.match(await readUntil(reader, 'event: gate'), /event: gate/,
      'live client still receives broadcasts after dead peer reaped');
    assert.strictEqual((await fetch('http://localhost:18782/health')).status, 200,
      'server healthy after dead-client broadcast');
    await reader.cancel();
  } finally { child.kill(); }
});

test('failed-auth throttling: guessing earns 429, success clears, cookie/health pass (round AU)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-server-au-'));
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({
    adminTokenHash: sha('adm'),
    agents: { 'hello-nurse': { name: 'Hello nurse', role: 'agent', tokenHash: sha('nurse') },
              'erin': { name: 'Erin', role: 'human', tokenHash: sha('erin') } },
  }));
  const child = spawn('node', [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, PORT: 18783, AGENT_SERVER_AUTH_FAIL_LIMIT: '3',
      AGENT_SERVER_AUTH_FAIL_WINDOW_MS: '2000',
      AGENT_SERVER_CONFIG: path.join(dir, 'config.json'),
      AGENT_SERVER_DATA: path.join(dir, 'data.json') },
    stdio: 'ignore' });
  const B = 'http://localhost:18783';
  try {
    for (let i = 0; i < 50; i++) {
      try { if ((await fetch(B + '/health')).ok) break; }
      catch { await sleep(100); }
    }
    const who = tok => fetch(B + '/whoami',
      tok ? { headers: { authorization: `Bearer ${tok}` } } : {});
    const login = tok => fetch(B + '/login', { method: 'POST', redirect: 'manual',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'token=' + encodeURIComponent(tok) });
    // Missing credentials are not guesses: never counted.
    for (let i = 0; i < 5; i++) assert.strictEqual((await who()).status, 401);
    assert.strictEqual((await login('')).status, 401, 'empty login token');
    // Sign in first so a live cookie exists before the throttle.
    const good = await login('erin');
    assert.strictEqual(good.status, 303);
    const jar = good.headers.get('set-cookie').split(';')[0];
    // Two failures then a success clears the bucket: typos are free.
    assert.strictEqual((await who('x')).status, 401);
    assert.strictEqual((await login('nope')).status, 401);
    assert.strictEqual((await who('nurse')).status, 200, 'success clears');
    assert.strictEqual((await who('x')).status, 401);
    assert.strictEqual((await who('y')).status, 401);
    assert.strictEqual((await who('nurse')).status, 200, 'bucket was cleared, 2 < limit');
    // Three failures across surfaces (bearer + login + admin) throttle.
    assert.strictEqual((await who('a')).status, 401);
    assert.strictEqual((await login('b')).status, 401);
    const admBad = await fetch(B + '/admin/gate', { method: 'POST',
      headers: { 'content-type': 'application/json', 'x-admin-token': 'wrong' },
      body: JSON.stringify({ paused: true }) });
    assert.strictEqual(admBad.status, 403);
    // Further credential attempts refuse 429 before verification —
    // even the right token, on every surface, with Retry-After.
    const locked = await who('nurse');
    assert.strictEqual(locked.status, 429, 'right bearer refused while throttled');
    assert.ok(Number(locked.headers.get('retry-after')) >= 1, 'retry-after set');
    assert.strictEqual(locked.headers.get('cache-control'), 'no-store');
    assert.strictEqual((await login('erin')).status, 429, 'right login refused');
    const admLocked = await fetch(B + '/admin/gate', { method: 'POST',
      headers: { 'content-type': 'application/json', 'x-admin-token': 'adm' },
      body: JSON.stringify({ paused: true }) });
    assert.strictEqual(admLocked.status, 429, 'right admin token refused');
    // No-credential traffic is untouched: health and the live cookie.
    assert.strictEqual((await fetch(B + '/health')).status, 200);
    const ui = await fetch(B + '/ui/state', { headers: { cookie: jar } });
    assert.strictEqual(ui.status, 200, 'signed-in cookie keeps working');
    // Window expiry restores access.
    await sleep(2200);
    assert.strictEqual((await who('nurse')).status, 200, 'access restored after window');
    assert.strictEqual((await login('erin')).status, 303);
  } finally { child.kill(); }
});

test('HTTP timeouts cut slow clients, SSE outlives them, malformed gets headed 400/431 (round AV)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-server-av-'));
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({
    adminTokenHash: sha('adm'),
    agents: { 'hello-nurse': { name: 'Hello nurse', role: 'agent', tokenHash: sha('nurse') } },
  }));
  const child = spawn('node', [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, PORT: 18784, AGENT_SERVER_REQUEST_TIMEOUT_MS: '400',
      AGENT_SERVER_HEADERS_TIMEOUT_MS: '300', AGENT_SERVER_SSE_HEARTBEAT_MS: '50',
      AGENT_SERVER_CONFIG: path.join(dir, 'config.json'),
      AGENT_SERVER_DATA: path.join(dir, 'data.json') },
    stdio: 'ignore' });
  const B = 'http://localhost:18784';
  const net = require('net');
  // Raw socket: send payload, resolve {out, ms} on close, fail if the
  // server leaves it hanging past the deadline.
  const raw = (payload, deadlineMs = 3000) => new Promise((resolve, reject) => {
    const t = Date.now(); let out = '';
    const sock = net.connect(18784, '127.0.0.1', () => sock.write(payload));
    const timer = setTimeout(() => { sock.destroy();
      reject(new Error(`socket still open after ${deadlineMs}ms: ${out.slice(0, 80)}`)); }, deadlineMs);
    sock.on('data', d => out += d);
    sock.on('error', () => {});
    sock.on('close', () => { clearTimeout(timer); resolve({ out, ms: Date.now() - t }); });
  });
  try {
    for (let i = 0; i < 50; i++) {
      try { if ((await fetch(B + '/health')).ok) break; }
      catch { await sleep(100); }
    }
    // SSE stream lives well past the 400ms request timeout.
    const sse = await fetch(B + '/events', { headers: { authorization: 'Bearer nurse' } });
    assert.strictEqual(sse.status, 200);
    const reader = sse.body.getReader(); let buf = '';
    const t0 = Date.now();
    while (Date.now() - t0 < 1500) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += new TextDecoder().decode(value, { stream: true });
    }
    assert.ok(Date.now() - t0 >= 1500, 'stream not cut by request timeout');
    assert.ok((buf.match(/: heartbeat/g) || []).length >= 10, 'heartbeats kept flowing');
    await reader.cancel();
    // Slow headers: cut, not held.
    const slowHead = await raw('GET /health HTTP/1.1\r\nhost: x\r\n');
    assert.ok(slowHead.ms < 2000, `slow headers cut in ${slowHead.ms}ms`);
    // Slow-drip body on a body-reading route: cut, server survives
    // (the error path writes to a dead socket — must not crash).
    const drip = await raw('POST /login HTTP/1.1\r\nhost: x\r\n' +
      'content-type: application/x-www-form-urlencoded\r\ncontent-length: 100\r\n\r\ntoken=');
    assert.ok(drip.ms < 2000, `dripped body cut in ${drip.ms}ms`);
    assert.strictEqual((await fetch(B + '/health')).status, 200, 'healthy after drip cut');
    // Malformed request line: 400 with the round-AR header set.
    const garbage = await raw('GARBAGE NOT HTTP\r\n\r\n');
    assert.match(garbage.out, /^HTTP\/1\.1 400 /);
    assert.match(garbage.out, /x-content-type-options: nosniff/);
    assert.match(garbage.out, /cache-control: no-store/);
    assert.match(garbage.out, /content-security-policy: default-src 'none'/);
    // Header flood past maxHeadersCount: 431, same headers.
    let flood = 'GET /health HTTP/1.1\r\nhost: x\r\n';
    for (let i = 0; i < 150; i++) flood += `x-h${i}: v\r\n`;
    const flooded = await raw(flood + '\r\n');
    assert.match(flooded.out, /^HTTP\/1\.1 431 /);
    assert.match(flooded.out, /x-content-type-options: nosniff/);
    assert.strictEqual((await fetch(B + '/health')).status, 200, 'healthy after malformed flood');
    const who = await fetch(B + '/whoami', { headers: { authorization: 'Bearer nurse' } });
    assert.strictEqual(who.status, 200, 'normal auth still works');
  } finally { child.kill(); }
});

test('request-target discipline: malformed/absolute/asterisk 400, server survives, reads GET-only (round AW)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-server-aw-'));
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({
    adminTokenHash: sha('adm'),
    agents: { 'hello-nurse': { name: 'Hello nurse', role: 'agent', tokenHash: sha('nurse') } },
  }));
  const child = spawn('node', [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, PORT: 18785,
      AGENT_SERVER_CONFIG: path.join(dir, 'config.json'),
      AGENT_SERVER_DATA: path.join(dir, 'data.json') },
    stdio: 'ignore' });
  const B = 'http://localhost:18785';
  const net = require('net');
  const raw = payload => new Promise((resolve, reject) => {
    let out = '';
    const sock = net.connect(18785, '127.0.0.1', () => sock.write(payload));
    const timer = setTimeout(() => { sock.destroy();
      reject(new Error(`socket hung: ${out.slice(0, 80)}`)); }, 3000);
    sock.on('data', d => out += d);
    sock.on('error', () => {});
    sock.on('close', () => { clearTimeout(timer); resolve(out); });
  });
  try {
    for (let i = 0; i < 50; i++) {
      try { if ((await fetch(B + '/health')).ok) break; }
      catch { await sleep(100); }
    }
    // The crash packet: malformed absolute-form target, no auth.
    // Before AW this threw ERR_INVALID_URL outside the try and the
    // whole clubhouse died on one packet.
    for (const target of ['http://[::1', 'http://evil.example/health',
        '*', '//health', '/\\health', '\\\\health']) {
      const out = await raw(`GET ${target} HTTP/1.1\r\nhost: x\r\nconnection: close\r\n\r\n`);
      assert.match(out, /^HTTP\/1\.1 400 /, `${target} refused 400`);
      assert.match(out, /x-content-type-options: nosniff/, `${target} headed`);
      // '\\health' never reaches us: Node's parser refuses it first
      // (round AV clientError) — either way a headed, named 400.
      assert.match(out, /malformed (request target|HTTP request)/, `${target} named`);
    }
    assert.strictEqual((await fetch(B + '/health')).status, 200,
      'server alive after malformed targets');
    // OPTIONS * is a malformed target here, not a misleading 401.
    const opt = await raw('OPTIONS * HTTP/1.1\r\nhost: x\r\nconnection: close\r\n\r\n');
    assert.match(opt, /^HTTP\/1\.1 400 /);
    // Read routes are GET-only (AN covered the writers): no
    // DELETE /whoami, no POST /events timeout-exempt stream,
    // no DELETE /health or /logout side effects.
    const auth = { authorization: 'Bearer nurse' };
    const del = await fetch(B + '/whoami', { method: 'DELETE', headers: auth });
    assert.strictEqual(del.status, 405, 'DELETE /whoami refused');
    assert.strictEqual(del.headers.get('allow'), 'GET');
    const postEvents = await fetch(B + '/events',
      { method: 'POST', headers: auth, body: '{}' });
    assert.strictEqual(postEvents.status, 405, 'POST /events refused, no stream');
    assert.strictEqual((await fetch(B + '/health', { method: 'DELETE' })).status, 405);
    assert.strictEqual((await fetch(B + '/health', { method: 'HEAD' })).status, 200,
      'HEAD health still works');
    assert.strictEqual((await fetch(B + '/logout', { method: 'DELETE', redirect: 'manual' })).status, 405);
    assert.strictEqual((await fetch(B + '/logout', { redirect: 'manual' })).status, 303,
      'GET logout (the UI link) still works');
    // Normal traffic untouched.
    assert.strictEqual((await fetch(B + '/whoami', { headers: auth })).status, 200);
    const sse = await fetch(B + '/events', { headers: auth });
    assert.strictEqual(sse.status, 200, 'GET /events still streams');
    await sse.body.cancel();
  } finally { child.kill(); }
});

test('save failure: writes succeed in memory, health flags it, fixing disk heals (round AX)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-server-ax-'));
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({
    adminTokenHash: sha('adm'),
    agents: { 'erin': { name: 'Erin', role: 'human', tokenHash: sha('erin') } },
  }));
  // Data path under a regular file: every save fails ENOTDIR,
  // like a full/read-only disk on the box.
  const blocker = path.join(dir, 'blocker');
  fs.writeFileSync(blocker, 'not a directory');
  let stderr = '';
  const child = spawn('node', [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, PORT: 18786,
      AGENT_SERVER_CONFIG: path.join(dir, 'config.json'),
      AGENT_SERVER_DATA: path.join(blocker, 'data.json') },
    stdio: ['ignore', 'ignore', 'pipe'] });
  child.stderr.on('data', d => stderr += d);
  const B = 'http://localhost:18786';
  const auth = { authorization: 'Bearer erin', 'content-type': 'application/json' };
  try {
    for (let i = 0; i < 50; i++) {
      try { if ((await fetch(B + '/health')).ok) break; }
      catch { await sleep(100); }
    }
    // Health is honest about persistence, without leaking the path.
    const h1 = await (await fetch(B + '/health')).json();
    assert.strictEqual(h1.ok, true, 'clubhouse up despite broken disk');
    assert.strictEqual(h1.persistence.ok, false, 'persistence flagged broken');
    assert.ok(!JSON.stringify(h1).includes(dir), 'no filesystem path in health');
    // The write lands in memory and says so with 201 — before AX
    // this was a 500 leaking the fs error AFTER the task was
    // created, so a retry duplicated it.
    const t1 = await fetch(B + '/tasks', { method: 'POST', headers: auth,
      body: JSON.stringify({ title: 'written while disk broken', lane: 'pluto' }) });
    assert.strictEqual(t1.status, 201, 'write succeeds in memory');
    const board1 = await (await fetch(B + '/tasks', { headers: auth })).json();
    assert.strictEqual(board1.tasks.filter(t => t.title.includes('disk broken')).length, 1,
      'exactly one copy, no duplicate');
    assert.match(stderr, /WARNING cannot save/, 'failure is loud in the log');
    // Fix the disk: next save heals persistence, no restart, and
    // the in-memory task is in the file that finally lands.
    fs.rmSync(blocker); fs.mkdirSync(blocker);
    const t2 = await fetch(B + '/tasks', { method: 'POST', headers: auth,
      body: JSON.stringify({ title: 'written after disk fixed', lane: 'pluto' }) });
    assert.strictEqual(t2.status, 201);
    const h2 = await (await fetch(B + '/health')).json();
    assert.strictEqual(h2.persistence.ok, true, 'persistence recovered');
    const onDisk = JSON.parse(fs.readFileSync(path.join(blocker, 'data.json'), 'utf8'));
    const titles = Object.values(onDisk.tasks).map(t => t.title).sort();
    assert.deepStrictEqual(titles,
      ['written after disk fixed', 'written while disk broken'],
      'both tasks persisted once the disk healed');
    assert.match(stderr, /recovered/, 'recovery is logged');
  } finally { child.kill(); }
});

test('admin add-agent: id must be a lowercase slug, config untouched on refuse (round AZ)', async () => {
  const { spawnSync } = require('child_process');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-server-az-'));
  const cfg = path.join(dir, 'config.json');
  fs.writeFileSync(cfg, JSON.stringify({
    adminTokenHash: sha('adm'),
    agents: { erin: { name: 'Erin', role: 'human', tokenHash: sha('erin') } },
  }));
  const before = fs.readFileSync(cfg, 'utf8');
  const run = args => spawnSync('node',
    [path.join(__dirname, '..', 'admin.js'), 'add-agent', ...args],
    { env: { ...process.env, AGENT_SERVER_CONFIG: cfg }, encoding: 'utf8' });
  // Missing id used to create agents["undefined"]; "__proto__"
  // set the prototype (token printed, agent gone on save);
  // spaces/slashes/case/overlong ids match no allowlist slug.
  for (const bad of [[], ['__proto__', 'Evil'], ['Has Space', 'X'],
      ['a/b', 'X'], ['Erin', 'X'], ['-lead', 'X'], ['x'.repeat(65), 'X']]) {
    const r = run(bad);
    assert.strictEqual(r.status, 1, `add-agent ${bad[0] || '(missing)'} refused`);
    assert.match(r.stderr, /lowercase slug|usage:/); // BJ: missing args name usage first
    assert.strictEqual(fs.readFileSync(cfg, 'utf8'), before,
      'config untouched after refused add-agent');
  }
  // A normal slug still works and lands as an own entry.
  const ok = run(['dr-useful', 'Dr Useful', 'agent']);
  assert.strictEqual(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /Token for dr-useful/);
  const saved = JSON.parse(fs.readFileSync(cfg, 'utf8'));
  assert.strictEqual(saved.agents['dr-useful'].role, 'agent');
  assert.ok(saved.agents['dr-useful'].tokenHash);
  assert.strictEqual(saved.agents.erin.role, 'human', 'existing agents kept');
  // Re-adding the same id still replaces its token (deploy flow).
  const again = run(['dr-useful', 'Dr Useful', 'agent']);
  assert.strictEqual(again.status, 0);
  const saved2 = JSON.parse(fs.readFileSync(cfg, 'utf8'));
  assert.notStrictEqual(saved2.agents['dr-useful'].tokenHash,
    saved.agents['dr-useful'].tokenHash, 'token rotated on re-add');
});

test('connection caps: SSE global/per-id 503 + maxConnections closes excess (round BA)', async () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  assert.match(src, /AGENT_SERVER_SSE_MAX_CLIENTS', 64/);
  assert.match(src, /AGENT_SERVER_SSE_MAX_PER_ID', 32/);
  assert.match(src, /server\.maxConnections = envPosInt\('AGENT_SERVER_MAX_CONNECTIONS', 256/);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-server-ba-'));
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({
    adminTokenHash: sha('adm'),
    agents: { 'hello-nurse': { name: 'Hello nurse', role: 'agent', tokenHash: sha('nurse') },
              'dr-useful': { name: 'Dr Useful', role: 'agent', tokenHash: sha('useful') },
              'erin': { name: 'Erin', role: 'human', tokenHash: sha('erin') } },
  }));
  const spawnSrv = (port, extra) => spawn('node',
    [path.join(__dirname, '..', 'server.js')], {
      env: { ...process.env, PORT: port,
        AGENT_SERVER_CONFIG: path.join(dir, 'config.json'),
        AGENT_SERVER_DATA: path.join(dir, `data-${port}.json`), ...extra },
      stdio: 'ignore' });
  // SSE caps: 3 live streams total, 2 per identity.
  const child = spawnSrv(18787, { AGENT_SERVER_SSE_MAX_CLIENTS: '3',
    AGENT_SERVER_SSE_MAX_PER_ID: '2' });
  const B = 'http://localhost:18787';
  const open = tok => fetch(B + '/events',
    { headers: { authorization: `Bearer ${tok}` } });
  try {
    for (let i = 0; i < 50; i++) {
      try { if ((await fetch(B + '/health')).ok) break; }
      catch { await sleep(100); }
    }
    const s1 = await open('nurse'); assert.strictEqual(s1.status, 200);
    const s2 = await open('nurse'); assert.strictEqual(s2.status, 200);
    // Per-id cap: nurse's third stream refuses, headed, named.
    const third = await open('nurse');
    assert.strictEqual(third.status, 503, 'per-id cap refuses');
    assert.strictEqual(third.headers.get('retry-after'), '5');
    assert.strictEqual(third.headers.get('x-content-type-options'), 'nosniff');
    assert.match((await third.json()).error, /2\/2 for hello-nurse/);
    // Another identity still gets in — one agent cannot starve all.
    const s3 = await open('useful'); assert.strictEqual(s3.status, 200);
    // Global cap: now even a human's fresh stream refuses 503.
    const full = await open('erin');
    assert.strictEqual(full.status, 503, 'global cap refuses');
    assert.match((await full.json()).error, /3\/3 total/);
    // Ordinary routes stay reachable while streams are full.
    const who = await fetch(B + '/whoami',
      { headers: { authorization: 'Bearer erin' } });
    assert.strictEqual(who.status, 200, 'health/admin path not starved');
    // Closing a stream frees its slot.
    await s1.body.cancel();
    let reopened = null;
    for (let i = 0; i < 30 && !reopened; i++) {
      const r = await open('erin');
      if (r.status === 200) reopened = r; else { await r.text(); await sleep(100); }
    }
    assert.ok(reopened, 'slot freed after close');
    await reopened.body.cancel(); await s2.body.cancel(); await s3.body.cancel();
  } finally { child.kill(); }
  // maxConnections: raw sockets only, so fetch pooling cannot
  // blur the count. Excess connection is closed with no reply;
  // freeing one lets the next request through.
  const child2 = spawnSrv(18788, { AGENT_SERVER_MAX_CONNECTIONS: '3' });
  const net = require('net');
  const rawOnce = payload => new Promise((resolve, reject) => {
    let out = '';
    const sock = net.connect(18788, '127.0.0.1', () => sock.write(payload));
    const timer = setTimeout(() => { sock.destroy();
      reject(new Error(`socket hung: ${out.slice(0, 80)}`)); }, 3000);
    sock.on('data', d => out += d);
    sock.on('error', () => {});
    sock.on('close', () => { clearTimeout(timer); resolve(out); });
  });
  const health = 'GET /health HTTP/1.1\r\nhost: x\r\nconnection: close\r\n\r\n';
  try {
    for (let i = 0; i < 50; i++) {
      try { if (/^HTTP\/1\.1 200/.test(await rawOnce(health))) break; }
      catch { await sleep(100); }
    }
    await sleep(1000); // probe socket fully reaped server-side first
    const held = [];
    const holdOne = async () => {
      const sock = net.connect(18788, '127.0.0.1',
        () => sock.write('GET /health HTTP/1.1\r\nhost: x\r\n'));
      sock.on('error', () => {}); held.push(sock);
      await sleep(400); // let the server accept+count it, even under load
    };
    // A held socket can itself be the excess one if a lingering
    // probe connection still held a slot; refill to 3 live held
    // sockets and retry the excess probe. A truly broken cap
    // answers 200 on every attempt and still fails below.
    let excess = null;
    for (let attempt = 0; attempt < 3 && excess !== ''; attempt++) {
      for (let i = held.length - 1; i >= 0; i--)
        if (held[i].destroyed) held.splice(i, 1);
      while (held.length < 3) await holdOne();
      excess = await rawOnce(health);
    }
    assert.strictEqual(excess, '', 'excess connection closed, no reply');
    held[0].destroy(); await sleep(500);
    assert.match(await rawOnce(health), /^HTTP\/1\.1 200/,
      'freed connection slot serves again');
    for (const s of held) s.destroy();
  } finally { child2.kill(); }
});

test('boolean flags fail closed: gate/savings/run ill-typed refuse, change nothing (round BC)', async () => {
  const gatePost = b => fetch(URL_ + '/admin/gate', { method: 'POST',
    headers: { 'content-type': 'application/json', 'x-admin-token': 'adm' },
    body: JSON.stringify(b) });
  const pausedNow = async () =>
    (await (await fetch(URL_ + '/health')).json()).paused;
  const auditTotal = async () => (await (await fetch(URL_ + '/audit?limit=1',
    { headers: { authorization: 'Bearer ' + 'erin' } })).json()).total;
  await admin('/admin/gate', { paused: true });
  const auditBefore = await auditTotal();
  // Empty body used to OPEN the gate (!!undefined); "false"/0/1
  // were read by truthiness, not by what the human said.
  for (const b of [{}, { paused: 'false' }, { paused: 'true' },
                   { paused: 0 }, { paused: 1 }, { paused: null }]) {
    const r = await gatePost(b);
    assert.strictEqual(r.status, 400, JSON.stringify(b));
    assert.match((await r.json()).error, /paused boolean required/);
    assert.strictEqual(await pausedNow(), true, 'gate stayed paused');
  }
  assert.strictEqual(await auditTotal(), auditBefore,
    'refused gate writes left no audit receipt');
  // A real boolean still works both ways; ill-typed cannot reopen.
  await admin('/admin/gate', { paused: false });
  assert.strictEqual(await pausedNow(), false);
  const r = await gatePost({ paused: 'true' });
  assert.strictEqual(r.status, 400);
  assert.strictEqual(await pausedNow(), false, 'gate stayed open');
  // Run flags: pull/dryRun "false" must not pull or dry-run.
  const login = await fetch(URL_ + '/login', { method: 'POST', redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ token: 'erin', next: '/' }) });
  const jar = login.headers.get('set-cookie').split(';')[0];
  const csrf = (await (await fetch(URL_ + '/ui/state',
    { headers: { cookie: jar } })).json()).csrf;
  const runBefore = await (await fetch(URL_ + '/ui/run/status',
    { headers: { cookie: jar } })).json();
  for (const b of [{ repo: 'pluto', action: 'run', pull: 'false' },
                   { repo: 'pluto', action: 'run', dryRun: 0 }]) {
    const rr = await fetch(URL_ + '/ui/run', { method: 'POST',
      headers: { cookie: jar, 'content-type': 'application/json',
                 'x-csrf-token': csrf },
      body: JSON.stringify(b) });
    assert.strictEqual(rr.status, 400, JSON.stringify(b));
    assert.match((await rr.json()).error, /boolean required/);
  }
  assert.deepStrictEqual(await (await fetch(URL_ + '/ui/run/status',
    { headers: { cookie: jar } })).json(), runBefore, 'no run started');
  // Savings flags: estimated/postMessage "false" refuse, store nothing.
  const savingsBefore = await nurse.savings();
  const auditMid = await auditTotal();
  for (const extra of [{ estimated: 'false' }, { postMessage: 'false' },
                       { estimated: 1 }]) {
    const rr = await fetch(URL_ + '/savings', { method: 'POST',
      headers: { authorization: 'Bearer ' + 'nurse', 'content-type': 'application/json' },
      body: JSON.stringify({ tool: 'tokpack', task: 'round BC flag probe',
        rawTokens: 100, outTokens: 10, ...extra }) });
    const rrBody = await rr.json();
    assert.strictEqual(rr.status, 400, JSON.stringify(extra) + ' ' + JSON.stringify(rrBody));
    assert.match(rrBody.error, /boolean required/);
  }
  assert.strictEqual((await nurse.savings()).reports, savingsBefore.reports,
    'refused savings stored nothing');
  assert.strictEqual(await auditTotal(), auditMid, 'no audit from refusals');
  // Real booleans keep their meaning: not estimated, no room line.
  const ok = await nurse.reportSavings({ tool: 'tokpack',
    task: 'round BC flag probe', rawTokens: 100, outTokens: 10,
    estimated: false, postMessage: false });
  assert.strictEqual(ok.entry.estimated, false);
  assert.strictEqual(ok.message, null);
});

test('strict types: ill-typed fields refuse, change nothing (round BE)', async () => {
  const post = (route, tok, b) => fetch(URL_ + route, { method: 'POST',
    headers: { authorization: 'Bearer ' + tok, 'content-type': 'application/json' },
    body: JSON.stringify(b) });
  const boardCount = async () =>
    (await (await fetch(URL_ + '/tasks',
      { headers: { authorization: 'Bearer erin' } })).json()).tasks.length;
  const before = await boardCount();
  // Coercion holes: lane:123 -> "123", priority:false -> normal.
  for (const b of [{ title: 'be', lane: 123 }, { title: 'be', lane: 'pluto', priority: false },
                   { title: 'be', lane: 'pluto', priority: '' },
                   { title: 'be', lane: ['pluto'] }]) {
    assert.strictEqual((await post('/tasks', 'erin', b)).status, 400, JSON.stringify(b));
  }
  assert.strictEqual(await boardCount(), before, 'refused tasks not created');
  // ttl: true was a 1ms claim, "60000"/[60000] coerced.
  const t = await erin.postTask({ title: 'round BE ttl probe', lane: 'pluto' });
  for (const b of [{ ttlMs: true }, { ttlMs: '60000' }, { ttlSeconds: '60' },
                   { ttlMs: [60000] }, { ttlMs: 60000, ttlSeconds: 'x' }]) {
    assert.strictEqual((await post(`/tasks/${t.id}/claim`, 'nurse', b)).status,
      400, JSON.stringify(b));
    const board = await erin.tasks('open', 'pluto');
    assert.ok(board.tasks.some(x => x.id === t.id), 'task stayed open');
  }
  assert.strictEqual((await post(`/tasks/${t.id}/claim`, 'nurse',
    { ttlMs: 60000 })).status, 200, 'real number still claims');
  assert.strictEqual((await post(`/tasks/${t.id}/release`, 'nurse', {})).status, 200);
  assert.strictEqual((await post('/locks/pluto/acquire', 'nurse',
    { intent: 'be', ttlMs: '60000' })).status, 400);
  const locks = await (await fetch(URL_ + '/locks',
    { headers: { authorization: 'Bearer nurse' } })).json();
  assert.ok(!locks.locks.some(l => l.lane === 'pluto' && l.intent === 'be'),
    'refused lock not held');
  // Notes/scores: String() used to store "[object Object]".
  const notesBefore = (await (await fetch(URL_ + '/notes?limit=1',
    { headers: { authorization: 'Bearer nurse' } })).json()).total;
  for (const b of [{ body: 'be', title: 123 }, { body: 'be', tags: [123] },
                   { body: 'be', tags: 123 }, { body: 'be', tags: [{}] }])
    assert.strictEqual((await post('/notes', 'nurse', b)).status, 400, JSON.stringify(b));
  assert.strictEqual((await (await fetch(URL_ + '/notes?limit=1',
    { headers: { authorization: 'Bearer nurse' } })).json()).total, notesBefore);
  for (const b of [{ project: 123, percent: 50, local: 'x' },
                   { project: 'pluto', percent: 50, local: {} },
                   { project: 'pluto', percent: 50, pushed: ['x'] }])
    assert.strictEqual((await post('/scores', 'nurse', b)).status, 400, JSON.stringify(b));
  // Standup lists map(String)-ed numbers/objects into the record.
  const suBefore = (await (await fetch(URL_ + '/standup',
    { headers: { authorization: 'Bearer nurse' } })).json()).entries.length;
  for (const b of [{ plan: 'be', blockers: [123] }, { plan: 'be', blockers: 123 },
                   { plan: 'be', intendedPushes: [{}] }])
    assert.strictEqual((await post('/standup', 'nurse', b)).status, 400, JSON.stringify(b));
  assert.strictEqual((await post('/standup', 'erin',
    { priorities: [123] })).status, 400);
  assert.strictEqual((await (await fetch(URL_ + '/standup',
    { headers: { authorization: 'Bearer nurse' } })).json()).entries.length, suBefore);
  // Savings tool/task, session seats, admin createdBy.
  const svBefore = (await nurse.savings()).reports;
  for (const b of [{ tool: 123, task: 'be', rawTokens: 10, outTokens: 1 },
                   { tool: 'tokpack', task: {}, rawTokens: 10, outTokens: 1 }])
    assert.strictEqual((await post('/savings', 'nurse', b)).status, 400, JSON.stringify(b));
  assert.strictEqual((await nurse.savings()).reports, svBefore);
  for (const seats of ['hello-nurse', ['hello-nurse'], { compressor: 123 }])
    assert.strictEqual((await post('/sessions', 'nurse',
      { game: 'gistfall', room: 'standup', seats })).status, 400, JSON.stringify(seats));
  const adm = await fetch(URL_ + '/admin/tasks', { method: 'POST',
    headers: { 'content-type': 'application/json', 'x-admin-token': 'adm' },
    body: JSON.stringify({ title: 'be', lane: 'pluto', createdBy: 123 }) });
  assert.strictEqual(adm.status, 400);
  assert.strictEqual(await boardCount(), before + 1, 'only the ttl probe task exists');
});

test('query honesty: typo filters/dates/limits refuse, never empty-board (round BF)', async () => {
  const get = (route, tok = 'erin') => fetch(URL_ + route,
    { headers: { authorization: 'Bearer ' + tok } });
  for (const route of ['/tasks?status=bogus', '/tasks?lane=!!',
                       '/audit?lane=!!', '/audit?since=zzz',
                       '/audit?since=2026-02-30', '/audit?limit=abc',
                       '/notes?tag=!!', '/notes?limit=2.9',
                       '/scores?limit=abc', '/savings?limit=1e3',
                       '/standup?date=2026-02-30',
                       '/standup/summary?date=22-12-2026',
                       '/standup/today?date=2026-13-01',
                       '/rooms/standup/messages?since=zzz',
                       '/rooms/standup/messages?limit=abc']) {
    const r = await get(route, 'nurse');
    assert.strictEqual(r.status, 400, route);
    assert.ok((await r.json()).error, route + ' names the rule');
  }
  // Valid forms keep working; AZ clamp stands (limit=0/-5 -> 1).
  assert.strictEqual((await get('/tasks?status=open&lane=pluto')).status, 200);
  const lim0 = await (await get('/audit?limit=0', 'nurse')).json();
  assert.strictEqual(lim0.entries.length, 1, 'limit=0 clamps to 1, not default');
  assert.strictEqual((await get('/standup/summary?date=2026-12-22', 'nurse')).status, 200);
  assert.strictEqual((await get('/audit?since=2026-12-01', 'nurse')).status, 200);
  // Standup POST: impossible/ill-typed date refuses, stores nothing.
  const suBefore = (await (await get('/standup', 'nurse')).json()).entries.length;
  for (const date of ['2026-02-30', 20261222, 'tomorrow']) {
    const r = await fetch(URL_ + '/standup', { method: 'POST',
      headers: { authorization: 'Bearer nurse', 'content-type': 'application/json' },
      body: JSON.stringify({ plan: 'bf date probe', date }) });
    assert.strictEqual(r.status, 400, String(date));
  }
  assert.strictEqual((await (await get('/standup', 'nurse')).json()).entries.length, suBefore);
  // Messages: honest total/truncated with limit, since by id.
  await nurse.say('standup', 'round BF message probe');
  const page = await (await get('/rooms/standup/messages?limit=1', 'nurse')).json();
  assert.strictEqual(page.messages.length, 1);
  assert.ok(page.total >= 1);
  assert.strictEqual(page.truncated, page.total > 1);
  const since = await (await get(
    '/rooms/standup/messages?since=' + page.messages[0].id, 'nurse')).json();
  // Round BG: since is chronological (stored order), not random
  // id lexicography — everything except the first message, in order.
  assert.strictEqual(since.total, page.total - 1);
  assert.ok(!since.messages.some(m => m.id === page.messages[0].id));
  // Run status offset: garbage refuses instead of replaying/emptying.
  const login = await fetch(URL_ + '/login', { method: 'POST', redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ token: 'erin', next: '/' }) });
  const jar = login.headers.get('set-cookie').split(';')[0];
  assert.strictEqual((await fetch(URL_ + '/ui/run/status?since=abc',
    { headers: { cookie: jar } })).status, 400);
  assert.strictEqual((await fetch(URL_ + '/ui/run/status?since=0',
    { headers: { cookie: jar } })).status, 200);
});

test('search/alias/shape honesty II: q typos, dup params, alias conflicts refuse (round BG)', async () => {
  const get = (route, tok = 'nurse') => fetch(URL_ + route,
    { headers: { authorization: 'Bearer ' + tok } });
  const post = (route, tok, b) => fetch(URL_ + route, { method: 'POST',
    headers: { authorization: 'Bearer ' + tok, 'content-type': 'application/json' },
    body: JSON.stringify(b) });
  // q-language typos + unknown audit filters + duplicate params
  // used to read as an empty result / first-value-wins.
  for (const route of ['/notes?q=%23!!', '/notes?q=%23', '/notes?q=' + 'x '.repeat(21),
                       '/audit?q=event%3A', '/audit?q=sha%3Azz', '/audit?q=lane%3A!!',
                       '/audit?q=events%3Apush_reported', '/audit?event=bogus',
                       '/audit?agent=!!', '/pushes?event=task_created',
                       '/audit?limit=1&limit=abc', '/tasks?status=open&status=done',
                       '/notes?tag=pluto&tag=tok-js', '/standup?date=2026-12-22&date=2026-12-21',
                       '/scores?limit=1&limit=2', '/rooms/standup/messages?since=m-0123abcd&since=m-4567efab']) {
    const r = await get(route);
    assert.strictEqual(r.status, 400, route);
    assert.ok((await r.json()).error, route + ' names the rule');
  }
  // Valid search forms still work.
  assert.strictEqual((await get('/audit?q=event%3Apush_reported')).status, 200);
  assert.strictEqual((await get('/audit?event=push_reported&agent=hello-nurse')).status, 200);
  assert.strictEqual((await get('/notes?q=%23pluto')).status, 200);
  // Messages since: chronological, unknown/other-room id refuses.
  const m1 = await nurse.say('standup', 'round BG since one');
  const m2 = await nurse.say('standup', 'round BG since two');
  const after1 = await (await get('/rooms/standup/messages?since=' + m1.id)).json();
  assert.strictEqual(after1.messages[0].id, m2.id, 'next message after since, in order');
  assert.strictEqual((await get('/rooms/standup/messages?since=m-000000000000')).status, 400);
  // Alias siblings: ill-typed/different second alias refuses,
  // agreeing aliases still work, refusals change nothing.
  const boardBefore = (await erin.tasks()).tasks.length;
  for (const b of [{ title: 'bg', lane: 'pluto', project: 'tok-js' },
                   { title: 'bg', lane: false, project: 'pluto' },
                   { title: 'bg', lane: 'pluto', project: 123 }])
    assert.strictEqual((await post('/tasks', 'erin', b)).status, 400, JSON.stringify(b));
  assert.strictEqual((await erin.tasks()).tasks.length, boardBefore);
  const t = await erin.postTask({ title: 'round BG alias probe', lane: 'pluto', project: 'pluto' });
  assert.strictEqual((await post(`/tasks/${t.id}/claim`, 'nurse',
    { baseSha: 'abc1234', headSha: 'def5678' })).status, 400, 'disagreeing sha aliases');
  assert.strictEqual((await post(`/tasks/${t.id}/claim`, 'nurse',
    { baseSha: 'abc1234', headSha: 123 })).status, 400, 'ill-typed sha sibling');
  assert.ok((await erin.tasks('open', 'pluto')).tasks.some(x => x.id === t.id),
    'refused claims left task open');
  const suBefore = (await (await get('/standup')).json()).entries.length;
  assert.strictEqual((await post('/standup', 'nurse',
    { plan: 'bg', intendedPushes: ['a'], pushesIntended: ['b'] })).status, 400);
  assert.strictEqual((await (await get('/standup')).json()).entries.length, suBefore);
  // Identity aliases: array/second-alias forge attempts refuse.
  const svBefore = (await nurse.savings()).reports;
  for (const b of [{ tool: 'tokpack', task: 'bg', rawTokens: 10, outTokens: 1, agent: ['hello-nurse'] },
                   { tool: 'tokpack', task: 'bg', rawTokens: 10, outTokens: 1, agent: 'hello-nurse', agentId: 'dr-useful' },
                   { tool: 'tokpack', task: 'bg', rawTokens: 10, outTokens: 1, room: 'no-such-room', postMessage: false }])
    assert.ok([400, 403, 404].includes((await post('/savings', 'nurse', b)).status), JSON.stringify(b));
  assert.strictEqual((await nurse.savings()).reports, svBefore, 'refused savings stored nothing');
  assert.strictEqual((await post('/notes', 'nurse',
    { body: 'bg', author: ['hello-nurse'] })).status, 403);
  // Unknown seat key refuses instead of silently seating a bot.
  assert.strictEqual((await post('/sessions', 'nurse',
    { game: 'gistfall', room: 'standup', seats: { compressor: 'hello-nurse', typo: 'bot' } })).status, 400);
  // Extra path segments never mutate.
  assert.strictEqual((await post(`/tasks/${t.id}/claim/extra`, 'nurse', {})).status, 404);
  assert.ok((await erin.tasks('open', 'pluto')).tasks.some(x => x.id === t.id),
    'extra-segment claim did not claim');
  assert.strictEqual((await post('/games/almost/move/extra', 'nurse',
    { player: 0, dx: 1, dy: 0 })).status, 404);
  assert.strictEqual((await post('/rooms/standup/messages/extra', 'nurse',
    { body: 'bg extra' })).status, 404);
});

test('transition honesty: repeats refuse/no-receipt, bodies parsed, client encodes (round BH)', async () => {
  const post = (route, tok, b) => fetch(URL_ + route, { method: 'POST',
    headers: { authorization: 'Bearer ' + tok, 'content-type': 'application/json' },
    body: typeof b === 'string' ? b : JSON.stringify(b) });
  const auditTotal = async () =>
    (await (await fetch(URL_ + '/audit?limit=1',
      { headers: { authorization: 'Bearer nurse' } })).json()).total;
  // Done task: no re-complete overwrite, no heartbeat/release/revoke.
  const t = await erin.postTask({ title: 'round BH transition probe', lane: 'pluto' });
  await nurse.claimTask(t.id, 'bh probe', 60_000);
  // Malformed revoke body refuses before mutating (AM parity).
  assert.strictEqual((await post(`/tasks/${t.id}/revoke`, 'erin', '{bad')).status, 400);
  assert.strictEqual((await post('/presence', 'nurse', '{bad')).status, 400);
  const done = await nurse.completeTask(t.id, 'bh original report', 'abc1234');
  assert.strictEqual(done.status, 'done');
  const auditBefore = await auditTotal();
  for (const [route, tok, b] of [
      [`/tasks/${t.id}/complete`, 'erin', { report: 'overwrite', sha: 'def5678' }],
      [`/tasks/${t.id}/heartbeat`, 'nurse', {}],
      [`/tasks/${t.id}/release`, 'erin', {}],
      [`/tasks/${t.id}/revoke`, 'erin', {}]])
    assert.strictEqual((await post(route, tok, b)).status, 409, route);
  const board = await erin.tasks('done', 'pluto');
  const after = board.tasks.find(x => x.id === t.id);
  assert.strictEqual(after.report, 'bh original report', 'report not overwritten');
  assert.strictEqual(after.sha, 'abc1234', 'sha not overwritten');
  assert.strictEqual(await auditTotal(), auditBefore, 'no receipts for refused repeats');
  // Unheld-lock revoke: honest revoked:false, no receipt.
  const unheld = await erin.revokeLock('bh-lane');
  assert.strictEqual(unheld.revoked, false);
  assert.strictEqual(await auditTotal(), auditBefore, 'unheld revoke wrote no receipt');
  // Same-state gate post: changed:false, no receipt; real toggle logs.
  const gate = async paused => (await fetch(URL_ + '/admin/gate', { method: 'POST',
    headers: { 'content-type': 'application/json', 'x-admin-token': 'adm' },
    body: JSON.stringify({ paused }) })).json();
  const same = await gate(false);
  assert.strictEqual(same.changed, false, 'gate already open');
  assert.strictEqual(await auditTotal(), auditBefore, 'same-state gate wrote no receipt');
  assert.strictEqual((await gate(true)).changed, true);
  assert.strictEqual((await gate(false)).changed, true, 'gate restored open');
  // Re-approve refuses; approvedAt/audit unchanged.
  await admin('/admin/rooms', { id: 'bh-room', title: 'BH', allow: ['hello-nurse'] });
  const sess = await nurse.createSession('gistfall', '7', 'bh-room',
    { compressor: 'hello-nurse' });
  await admin(`/admin/sessions/${sess.id}/approve`, {});
  const auditApproved = await auditTotal();
  const again = await fetch(URL_ + `/admin/sessions/${sess.id}/approve`,
    { method: 'POST', headers: { 'content-type': 'application/json', 'x-admin-token': 'adm' },
      body: '{}' });
  assert.strictEqual(again.status, 409, 're-approve refuses');
  assert.strictEqual(await auditTotal(), auditApproved, 're-approve wrote no receipt');
  // Client encodes path/query segments instead of rewriting the route.
  const realFetch = global.fetch; let seen = '';
  global.fetch = async url => { seen = url;
    return { ok: true, json: async () => ({}) }; };
  try {
    await new Client('http://x', 't').messages('a/b', 'x&limit=1');
    assert.ok(seen.includes('/rooms/a%2Fb/messages?since=x%26limit%3D1'), seen);
    await new Client('http://x', 't').standupSummary('2026-12-22&x=1');
    assert.ok(seen.includes('date=2026-12-22%26x%3D1'), seen);
  } finally { global.fetch = realFetch; }
});

test('record-field repair + duplicate JSON keys refuse, fail closed (round BI)', async () => {
  const { spawnSync } = require('child_process');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-server-bi-'));
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({
    adminTokenHash: sha('adm'),
    agents: { erin: { name: 'Erin', role: 'human', tokenHash: sha('erin') },
              'hello-nurse': { name: 'N', role: 'agent', tokenHash: sha('nurse') } } }));
  const today = new Date().toISOString().slice(0, 10);
  fs.writeFileSync(path.join(dir, 'data.json'), JSON.stringify({
    gate: { paused: false },
    rooms: { standup: { id: 'standup', title: 's', allow: [] } },
    messages: [{ id: 'm1', room: 'standup', from: 123, body: { x: 1 }, at: 999 },
               { id: 'm-keep', room: 'standup', from: 'erin', body: 'kept', at: today }],
    sessions: { s1: { game: 'nope', status: 'approved', seats: {}, actions: [] },
                s2: { game: 'gistfall', seed: '7', room: 'standup',
                      seats: { compressor: 123 }, actions: [null, { action: { type: 'x' } }],
                      status: 'bogus', createdAt: today } },
    presence: { erin: 'not-a-date' },
    tasks: { t1: { title: 42, lane: {}, priority: 'bogus', status: 'claimed',
                   claimedBy: 123, claimExpiresAt: 'never', history: 'x' },
             't-keep': { title: 'kept task', lane: 'pluto', priority: 'high',
                         status: 'open', history: [], createdAt: today } },
    locks: { pluto: { holder: 123, intent: {}, expiresAt: 'never' } },
    standup: [{ date: today, role: 'agent', from: 'hello-nurse', plan: 42,
                priorities: 'p', blockers: 'b', intendedPushes: 'i', at: today }],
    audit: [{ seq: 'x', at: 123, event: 42, actor: {} },
            { seq: 1, at: today, event: 'gate_opened', actor: 'erin' }],
    savings: [{ agent: 123, tool: {}, savedTokens: '100', rawTokens: null, outTokens: [] },
              { agent: 'hello-nurse', tool: 'tokpack', task: 'x', rawTokens: 100,
                outTokens: 40, savedTokens: 60, estimated: true, at: today }],
    notes: [{ id: 'n1', title: 5, body: 42, tags: 'pluto', author: 7, at: today }],
    scores: [{ project: 'pluto', name: 42, percent: '99', at: 'zz' },
             { project: 'tok', name: 'Tok', percent: 99, at: today }],
    lastRun: { repo: 'pluto', action: 'test', status: 'done', startedAt: today,
               output: 42, exitCode: 'x', pull: 'false' },
    createdAt: today }));
  const child = spawn('node', [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, PORT: 18789,
      AGENT_SERVER_CONFIG: path.join(dir, 'config.json'),
      AGENT_SERVER_DATA: path.join(dir, 'data.json') },
    stdio: ['ignore', 'pipe', 'pipe'] });
  let err = ''; child.stderr.on('data', d => { err += d; });
  const base = 'http://localhost:18789', H = { authorization: 'Bearer ' + 'erin' };
  try {
    for (let i = 0; i < 50; i++) {
      try { if ((await fetch(base + '/health')).ok) break; } catch { await sleep(100); } }
    assert.match(err, /shape repaired at startup/, 'repairs loud');
    assert.ok(fs.readdirSync(dir).some(f => f.startsWith('data.json.shape-')),
      'original preserved before startup save');
    for (const p of ['/health', '/tasks', '/locks', '/notes?q=x', '/scores',
                     '/savings', '/standup/summary', '/standup/today', '/audit']) {
      const r = await fetch(base + p, { headers: H });
      assert.strictEqual(r.status, 200, `${p} serves after repair, not 500: ${await r.text()} err=${err}`);
    }
    const tasks = (await (await fetch(base + '/tasks', { headers: H })).json()).tasks;
    const t1 = tasks.find(t => t.id === 't1');
    assert.strictEqual(t1.status, 'open', 'immortal claim reopened');
    assert.strictEqual(t1.claimedBy, null);
    assert.strictEqual(tasks.find(t => t.id === 't-keep').title, 'kept task',
      'valid sibling untouched');
    assert.deepStrictEqual(
      (await (await fetch(base + '/locks', { headers: H })).json()).locks, [],
      'holderless/never-expiring lock dropped, lane free');
    assert.strictEqual((await fetch(base + '/sessions/s1', { headers: H })).status, 404,
      'unknown-game session dropped');
    const s2 = await (await fetch(base + '/sessions/s2', { headers: H })).json();
    assert.strictEqual(s2.status, 'pending_approval', 'bogus status fails closed');
    assert.deepStrictEqual(s2.seats, {}, 'ill-typed seat dropped');
    const savings = await (await fetch(base + '/savings', { headers: H })).json();
    assert.strictEqual(savings.totalSavedTokens, 60,
      'numeric total from the valid entry only, never "0100"');
    const audit = await (await fetch(base + '/audit', { headers: H })).json();
    assert.deepStrictEqual(audit.entries.map(e => e.seq), [1, 2], 'seq renumbered');
    // Duplicate keys: gate, nested, and unicode-escaped spellings.
    const post = (route, raw, headers) => fetch(base + route, { method: 'POST',
      headers: { 'content-type': 'application/json', ...headers }, body: raw });
    let r = await post('/admin/gate', '{"paused":true,"paused":false}',
      { 'x-admin-token': 'adm' });
    assert.strictEqual(r.status, 400, 'duplicated paused refuses');
    assert.match((await r.json()).error, /duplicate JSON key "paused"/);
    assert.strictEqual((await (await fetch(base + '/health')).json()).paused, false,
      'gate unchanged by refused duplicate');
    r = await post('/notes', '{"body":"first","body":"second"}', H);
    assert.strictEqual(r.status, 400, 'duplicated body refuses, nothing stored');
    r = await post('/notes', '{"body":"x","tags":[],"t\\u0061gs":["y"]}', H);
    assert.strictEqual(r.status, 400, 'unicode-escaped duplicate is the same key');
    r = await post('/notes', '{"body":"{\\"body\\":1,\\"body\\":2} in a string is fine"}', H);
    assert.strictEqual(r.status, 201, 'braces/quotes inside strings are not keys');
    r = await post('/login', '{"token":"erin","token":"nurse"}', {});
    assert.strictEqual(r.status, 400, 'duplicated login token refuses');
    assert.strictEqual(r.headers.get('set-cookie'), null, 'no cookie from a duplicate');
  } finally { child.kill(); }
  // Duplicate keys in config/data files: quarantined, fail closed.
  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-server-bi-dup-'));
  const dupConfig = `{"adminTokenHash":"${sha('adm')}","adminTokenHash":"${sha('evil')}","agents":{}}`;
  fs.writeFileSync(path.join(dir2, 'config.json'), dupConfig);
  const cli = spawnSync('node', [path.join(__dirname, '..', 'admin.js'), 'list'], {
    env: { ...process.env, AGENT_SERVER_CONFIG: path.join(dir2, 'config.json') },
    encoding: 'utf8' });
  assert.strictEqual(cli.status, 1, 'admin.js refuses duplicate config keys');
  assert.match(cli.stderr, /duplicate JSON key "adminTokenHash"/);
  assert.strictEqual(fs.readFileSync(path.join(dir2, 'config.json'), 'utf8'), dupConfig,
    'admin.js left the duplicate config untouched');
  fs.writeFileSync(path.join(dir2, 'data.json'),
    '{"gate":{"paused":true},"gate":{"paused":false}}');
  const child2 = spawn('node', [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, PORT: 18789,
      AGENT_SERVER_CONFIG: path.join(dir2, 'config.json'),
      AGENT_SERVER_DATA: path.join(dir2, 'data.json') },
    stdio: ['ignore', 'pipe', 'pipe'] });
  let err2 = ''; child2.stderr.on('data', d => { err2 += d; });
  try {
    let health;
    for (let i = 0; i < 50; i++) {
      try { const r = await fetch(base + '/health');
        if (r.ok) { health = await r.json(); break; } } catch { await sleep(100); } }
    assert.strictEqual(health.paused, true,
      'duplicate gate in data.json boots paused, never last-wins open');
    assert.match(err2, /duplicate JSON key/);
    assert.ok(fs.readdirSync(dir2).some(f => f.includes('.corrupt-')),
      'ambiguous files quarantined, originals preserved');
  } finally { child2.kill(); }
});

test('admin/erin.sh strict: typo gate, exact args, listed pairs only (round BJ)', async () => {
  const { spawnSync } = require('child_process');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-server-bj-'));
  const config = path.join(dir, 'config.json');
  fs.writeFileSync(config, JSON.stringify({ adminTokenHash: sha('adm'), agents: {} }));
  const adminCli = args => spawnSync('node',
    [path.join(__dirname, '..', 'admin.js'), ...args],
    { env: { ...process.env, AGENT_SERVER_CONFIG: config,
             AGENT_SERVER_URL: 'http://localhost:9', AGENT_ADMIN_TOKEN: 'adm' }, encoding: 'utf8' });
  // A typo'd gate word refuses before any fetch — never guesses pause.
  let r = adminCli(['gate', 'opem']);
  assert.strictEqual(r.status, 1); assert.match(r.stderr, /refusing to guess/);
  for (const args of [['gate'], ['gate', 'open', 'extra'], ['approve'],
                      ['approve', 's1', 'extra'], ['init', 'extra'],
                      ['list', 'extra'], ['add-agent', 'only-id'],
                      ['add-agent', 'a-b', 'Name', 'human', 'extra'],
                      ['add-room', 'r', 'Title'], ['revoke-lock'],
                      ['audit', 'pluto', 'extra'], ['task', 'pluto', 'high']]) {
    r = adminCli(args);
    assert.strictEqual(r.status, 1, `admin ${args.join(' ')} refuses`);
    assert.match(r.stderr, /usage:/, `admin ${args.join(' ')} names usage`);
  }
  assert.strictEqual(fs.readFileSync(config, 'utf8'),
    JSON.stringify({ adminTokenHash: sha('adm'), agents: {} }),
    'refused admin commands left config untouched');
  // Unreachable server is a clean refusal, not a stack trace.
  r = adminCli(['gate', 'pause']);
  assert.strictEqual(r.status, 1);
  assert.match(r.stderr, /cannot reach clubhouse/);
  assert.doesNotMatch(r.stderr, /node:internal/);
  // erin.sh: listed pairs only; --pull combos and duplicates refuse.
  const erinSh = args => spawnSync('bash',
    [path.join(__dirname, '..', 'erin-menu', 'erin.sh'), ...args],
    { env: { ...process.env, ERIN_WORKSPACE: dir }, encoding: 'utf8' });
  for (const [args, why] of [
      [['pluto', 'pull-all', '--dry-run'], /has no action 'pull-all'/],
      [['all', 'pull'], /has no action 'pull'/],
      [['bogus', 'show'], /unknown repo/],
      [['pluto', 'show', '--pull'], /--pull does not combine with show/],
      [['all', 'pull-all', '--pull'], /--pull does not combine/],
      [['pluto', 'build', '--pull', '--pull'], /--pull given twice/],
      [['pluto', 'build', '--dry-run', '--dry-run'], /--dry-run given twice/]]) {
    r = erinSh(args);
    assert.strictEqual(r.status, 2, `erin.sh ${args.join(' ')} refuses`);
    assert.match(r.stderr, why);
    assert.doesNotMatch(r.stdout, /RUNNING/, 'refused before any banner/pull');
  }
  r = erinSh(['pluto', 'show']);
  assert.strictEqual(r.status, 0, 'listed pair still works');
});

test('unknown write fields refuse, nothing mutates (round BK)', async () => {
  const post = (route, tok, b, adminTok) => fetch(URL_ + route, { method: 'POST',
    headers: { 'content-type': 'application/json',
      ...(adminTok ? { 'x-admin-token': 'adm' } : { authorization: `Bearer ${tok}` }) },
    body: JSON.stringify(b) });
  const auditTotal = async () =>
    (await (await fetch(URL_ + '/audit?limit=1',
      { headers: { authorization: 'Bearer erin' } })).json()).total;
  await admin('/admin/gate', { paused: false }); // self-contained
  const before = await auditTotal();
  const boardBefore = (await erin.tasks()).tasks.length;
  // Typo'd fields used to vanish: priorty fed a normal task,
  // estimate counted as estimated, pause beside paused toggled.
  for (const [route, tok, b, adm] of [
      ['/admin/gate', null, { paused: true, pause: false }, true],
      ['/tasks', 'erin', { title: 'bk typo', lane: 'pluto', priorty: 'urgent' }],
      ['/savings', 'nurse', { tool: 'tokpack', task: 'bk', rawTokens: 100,
        outTokens: 10, estimate: false, postMessage: false }],
      ['/notes', 'nurse', { body: 'bk note', tag: ['pluto'] }],
      ['/scores', 'nurse', { project: 'pluto', percent: 1, pushed: 'x', localy: 'y' }],
      ['/standup', 'nurse', { plan: 'bk', prioritise: ['x'] }],
      ['/pushes', 'nurse', { lane: 'bk-lane', sha: 'abc1234', report: 'one', detail: 'two' }],
      ['/presence', 'nurse', { extend: true }],
      ['/locks/bk-lane/acquire', 'nurse', { intent: 'bk', headSHA: 'abc1234' }],
      ['/sessions', 'nurse', { game: 'gistfall', room: 'standup', seat: {} }]]) {
    const r = await post(route, tok, b, adm);
    assert.strictEqual(r.status, 400, `${route} unknown field refuses`);
    assert.match((await r.json()).error, /unknown field|disagree/, route);
  }
  assert.strictEqual((await (await fetch(URL_ + '/health')).json()).paused, false,
    'gate unchanged by typo-field gate post');
  assert.strictEqual((await erin.tasks()).tasks.length, boardBefore,
    'no task fed by a typo');
  assert.strictEqual(await auditTotal(), before, 'no receipts for refused writes');
  // Documented aliases still work, and a clean write still lands.
  const t = await erin.postTask({ title: 'bk clean', project: 'pluto', priority: 'high' });
  await nurse.claimTask(t.id, 'bk claim', 60000, 'abc1234');
  const done = await post(`/tasks/${t.id}/complete`, 'nurse',
    { report: 'bk done', sha: 'abc1234', headSha: 'def5678' });
  assert.strictEqual(done.status, 400, 'complete takes sha only, headSha is not silent');
  assert.strictEqual((await erin.tasks('claimed', 'pluto')).tasks
    .some(x => x.id === t.id), true, 'refused complete leaves task claimed');
  await nurse.completeTask(t.id, 'bk done', 'abc1234');
});

test('unknown query + strict env/CLI/client refuse (round BL)', async () => {
  const { spawnSync } = require('child_process');
  await admin('/admin/gate', { paused: false });
  const get = (p, tok = 'nurse') => fetch(URL_ + p,
    { headers: { authorization: `Bearer ${tok}` } });
  // Typo'd filter names used to return the unfiltered answer.
  for (const p of ['/tasks?stats=open', '/audit?lanee=pluto',
                   '/notes?tags=pluto', '/savings?limt=1', '/scores?limt=1',
                   '/standup/summary?dat=2026-12-22', '/whoami?verbose=1',
                   '/rooms?all=1', '/locks?lane=pluto',
                   '/tasks?status=open&status=done']) {
    const r = await get(p);
    assert.strictEqual(r.status, 400, `${p} refuses`);
    assert.match((await r.json()).error, /unknown query param|must appear once/, p);
  }
  assert.strictEqual((await fetch(URL_ + '/health?verbose=1')).status, 400);
  assert.strictEqual((await get('/tasks?status=open')).status, 200, 'known filter works');
  await nurse.acquireLock('bl-lane', 'bl receipt', 60000);
  await nurse.releaseLock('bl-lane');
  // Audit agent case normalises instead of reading as no receipts.
  const upper = await (await get('/audit?agent=HELLO-NURSE&limit=5')).json();
  assert.ok(upper.total > 0 && upper.entries.every(e => e.actor === 'hello-nurse'),
    'agent=HELLO-NURSE finds hello-nurse receipts');
  // Server env: PORT=abc was a unix socket; empty paths defaulted.
  for (const env of [{ PORT: 'abc' }, { PORT: '99999' }, { PORT: '' },
                     { AGENT_SERVER_DATA: '' }, { HOST: '' }]) {
    const r = spawnSync('node', [path.join(__dirname, '..', 'server.js')],
      { env: { ...process.env, PORT: '18790', ...env }, encoding: 'utf8', timeout: 5000 });
    assert.notStrictEqual(r.status, 0, `env ${JSON.stringify(env)} refuses boot`);
    assert.match(r.stderr, /PORT|AGENT_SERVER_DATA|HOST/, 'refusal names the variable');
  }
  // Admin CLI: empty env, query/path URL, missing token, clean errors.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-server-bl-'));
  const config = path.join(dir, 'config.json');
  fs.writeFileSync(config, JSON.stringify({ adminTokenHash: sha('adm'), agents: {} }));
  const cli = (args, env = {}) => spawnSync('node',
    [path.join(__dirname, '..', 'admin.js'), ...args],
    { env: { ...process.env, AGENT_SERVER_CONFIG: config,
             AGENT_SERVER_URL: 'http://localhost:9', AGENT_ADMIN_TOKEN: 'adm', ...env },
      encoding: 'utf8' });
  let r = cli(['list'], { AGENT_SERVER_CONFIG: '' });
  assert.strictEqual(r.status, 1); assert.match(r.stderr, /set but empty/);
  r = cli(['gate', 'pause'], { AGENT_SERVER_URL: 'http://localhost:9/x?y=1' });
  assert.strictEqual(r.status, 1); assert.match(r.stderr, /must be an origin/);
  r = cli(['gate', 'pause'], { AGENT_ADMIN_TOKEN: '' });
  assert.strictEqual(r.status, 1); assert.match(r.stderr, /AGENT_ADMIN_TOKEN is not set/);
  r = cli(['list'], { AGENT_SERVER_CONFIG: path.join(dir, 'missing.json') });
  assert.strictEqual(r.status, 1); assert.match(r.stderr, /no config at/);
  assert.doesNotMatch(r.stderr, /node:internal/, 'no stack trace');
  r = cli(['add-room', 'r1', 'Room', '']);
  assert.strictEqual(r.status, 1); assert.match(r.stderr, /allow list/);
  r = cli(['add-agent', 'a-b', 'Bad\nName']);
  assert.strictEqual(r.status, 1); assert.match(r.stderr, /control characters/);
  r = cli(['add-agent', 'a-b', 'First']);
  assert.strictEqual(r.status, 0, r.stderr);
  r = cli(['add-agent', 'a-b', 'Second', 'human']);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(r.stderr, /already exists — reissuing token.*role agent -> human/,
    'token reissue/role change is loud, never silent');
  // Client: opts cannot override checked lane/sha; typos refuse local.
  const c = new Client(URL_, 'nurse');
  await assert.rejects(c.reportPush('pluto', 'abc1234', { lane: 'risky' }),
    /unknown push opts field lane/);
  await assert.rejects(c.reportPush('pluto', 'abc1234', { sha: 'def5678' }),
    /unknown push opts field sha/);
  await assert.rejects(c.postTask({ title: 'x', lane: 'pluto', priorty: 'high' }),
    /unknown task field priorty/);
  assert.throws(() => c.tasks(false), /status string required/);
  assert.throws(() => c.audit({ lanee: 'pluto' }), /unknown audit filters field lanee/);
  assert.throws(() => c.savings('ten'), /limit integer required/);
  assert.throws(() => new Client('http://localhost:8766/clubhouse', 'tok'),
    /must be an origin/);
  assert.throws(() => new Client(URL_, 'two words'), /token string required/);
});
