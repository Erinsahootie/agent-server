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
    presence: { erin: new Date(Date.now() - 2 * 3600e3).toISOString(),
                'hello-nurse': new Date().toISOString(), watcher: 'junk' },
    tasks: { 't-seed': { id: 't-seed', title: 'Seed ' + XSS, lane: 'tok-js', project: 'tok-js',
      priority: 'high', notes: '', status: 'claimed', createdBy: 'erin',
      createdAt: new Date().toISOString(), claimedBy: 'hello-nurse',
      claimedAt: new Date().toISOString(), claimExpiresAt: future, claimTtlMs: 3600e3,
      intent: 'seed intent', baseSha: '41c3521', completedBy: null, completedAt: null,
      report: null, sha: null, history: [] } },
    locks: { 'tok-js': { lane: 'tok-js', holder: 'hello-nurse', since: new Date().toISOString(),
      intent: 'seed lock', headSha: '41c3521', ttlMs: 3600e3, expiresAt: future } },
    standup: [],
    // 105 notes: oldest carries the needle, past the 100 in /ui/state.
    notes: Array.from({ length: 105 }, (_, i) => ({
      id: 'n-seed-' + i, title: 'Seed note ' + i,
      body: i === 0 ? 'needle-oldest unique body' : 'filler note ' + i,
      tags: i === 0 ? ['ancient'] : ['filler'],
      author: 'hello-nurse', at: new Date().toISOString() })),
    // 205 receipts: oldest carries the needle, past the 200 in /ui/state.
    audit: Array.from({ length: 205 }, (_, i) => i === 0
      ? { seq: 1, at: new Date().toISOString(), event: 'push_reported',
          actor: 'hello-nurse', lane: 'pluto', sha: 'abc1234',
          detail: 'needle-oldest receipt paint fix' }
      : i === 2
      ? { seq: 3, at: new Date().toISOString(), event: 'note_added',
          actor: 'erin', detail: 'seed ' + XSS }
      : { seq: i + 1, at: new Date().toISOString(), event: 'lock_acquired',
          actor: 'dr-useful', lane: 'risky', headSha: 'def5678',
          intent: 'filler receipt ' + i }),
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

  // Notes search (2026-12-22): search box in the panel, matcher in
  // ui.js — extract and exercise the shipped function, not a copy.
  assert.match(html, /id="notes-search"/);
  assert.match(html, /id="notes-count"/);
  assert.match(js, /notes-search'\)\.addEventListener\('input'/);
  const src = js.match(/function noteMatches\(n, terms\) \{[\s\S]*?\n\}/)[0];
  const matches = eval(src + '; noteMatches');
  const note = { title: 'Pluto paint', body: 'GPU adapter log owed',
                 author: 'hello-nurse', tags: ['layout', 'pluto'] };
  assert.ok(matches(note, ['pluto']));
  assert.ok(matches(note, ['pluto', 'gpu']));       // AND across fields
  assert.ok(!matches(note, ['pluto', 'risky']));
  assert.ok(matches(note, ['#layout']));            // #tag exact
  assert.ok(!matches(note, ['#lay']));              // no tag prefix match
  assert.ok(matches(note, ['hello-nurse']));        // author searchable
  assert.ok(matches(note, []));                     // empty = all

  // Audit filter (2026-12-22): same pattern — box, count, matcher
  // extracted from the shipped ui.js, chips set field queries.
  assert.match(html, /id="audit-search"/);
  assert.match(html, /id="audit-count"/);
  assert.match(js, /audit-search'\)\.addEventListener\('input'/);
  assert.match(js, /auditChip\(e\.event, 'event:' \+ e\.event/);
  assert.match(js, /auditChip\(e\.lane, 'lane:' \+ e\.lane/);
  const asrc = js.match(/function auditMatches\(e, terms, actorName\) \{[\s\S]*?\n\}/)[0];
  const am = eval(asrc + '; auditMatches');
  const entry = { seq: 7, event: 'push_reported', actor: 'hello-nurse',
                  lane: 'pluto', sha: 'abc1234', detail: 'paint fix' };
  assert.ok(am(entry, ['pluto'], 'Hello nurse (hello-nurse)'));
  assert.ok(am(entry, ['pluto', 'paint'], ''));            // AND
  assert.ok(!am(entry, ['pluto', 'risky'], ''));
  assert.ok(am(entry, ['event:push_reported'], ''));
  assert.ok(!am(entry, ['event:push'], ''));               // field exact
  assert.ok(am(entry, ['lane:pluto', 'actor:hello-nurse'], ''));
  assert.ok(!am(entry, ['lane:plut'], ''));
  assert.ok(am(entry, ['sha:abc12'], ''));                 // sha substring
  assert.ok(am(entry, ['hello'], 'Hello nurse (hello-nurse)')); // display name
  assert.ok(am(entry, ['#7'], ''));
  assert.ok(am(entry, [], ''));

  // Server-side notes search past the loaded 100 (2026-12-22):
  // state carries latest 100 + totals; /ui/notes reaches the oldest.
  assert.strictEqual(s.notes.length, 100);
  assert.strictEqual(s.notesTotal, 105);
  assert.strictEqual(s.audit.length, 200);
  assert.strictEqual(s.auditTotal, 205);
  assert.ok(!s.notes.some(n => n.body.includes('needle-oldest')));
  assert.match(js, /\/ui\/notes\?q=/);
  let nr = await fetch(base + '/ui/notes?q=needle-oldest');
  assert.strictEqual(nr.status, 401);                      // cookie required
  nr = await fetch(base + '/ui/notes?q=' + encodeURIComponent('needle-oldest #ancient'),
                   { headers: { cookie: jar } });
  assert.strictEqual(nr.status, 200);
  const found = await nr.json();
  assert.strictEqual(found.total, 1);
  assert.strictEqual(found.notes[0].id, 'n-seed-0');
  nr = await fetch(base + '/ui/notes?q=' + encodeURIComponent('#anc'),
                   { headers: { cookie: jar } });
  assert.strictEqual((await nr.json()).total, 0);          // #tag exact
  nr = await fetch(base + '/ui/notes?tag=filler&limit=5', { headers: { cookie: jar } });
  const fillers = await nr.json();
  assert.strictEqual(fillers.total, 104);
  assert.strictEqual(fillers.notes.length, 5);
  const specJar = await login('watch-tok');                // spectator reads
  nr = await fetch(base + '/ui/notes?q=needle-oldest', { headers: { cookie: specJar } });
  assert.strictEqual((await nr.json()).total, 1);

  // Server-side audit search past the loaded 200 (2026-12-22),
  // symmetric to notes: cookie auth, same q terms, honest totals,
  // newest first; bearer GET /audit?q= shares the matcher.
  assert.ok(!s.audit.some(e => (e.detail || '').includes('needle-oldest')));
  assert.match(js, /\/ui\/audit\?q=/);
  let ar = await fetch(base + '/ui/audit?q=needle-oldest');
  assert.strictEqual(ar.status, 401);                      // cookie required
  ar = await fetch(base + '/ui/audit?q=' +
    encodeURIComponent('event:push_reported lane:pluto sha:abc12'),
    { headers: { cookie: jar } });
  assert.strictEqual(ar.status, 200);
  const afound = await ar.json();
  assert.strictEqual(afound.total, 1);
  assert.strictEqual(afound.entries[0].seq, 1);
  ar = await fetch(base + '/ui/audit?q=' + encodeURIComponent('event:push'),
                   { headers: { cookie: jar } });
  // Round BG: unknown event value refuses 400 naming the rule,
  // instead of an empty result that reads as no receipts.
  assert.strictEqual(ar.status, 400);
  assert.match((await ar.json()).error, /known audit event/);
  ar = await fetch(base + '/ui/audit?q=' + encodeURIComponent('hello-nurse paint'),
                   { headers: { cookie: jar } });
  assert.strictEqual((await ar.json()).total, 1);          // AND plain words
  ar = await fetch(base + '/ui/audit?q=' + encodeURIComponent('lane:risky') + '&limit=5',
                   { headers: { cookie: jar } });
  const risky = await ar.json();
  assert.strictEqual(risky.total, 203);
  assert.strictEqual(risky.entries.length, 5);
  assert.strictEqual(risky.entries[0].seq, 205);           // newest first
  ar = await fetch(base + '/ui/audit?q=needle-oldest', { headers: { cookie: specJar } });
  assert.strictEqual((await ar.json()).total, 1);          // spectator reads
  ar = await fetch(base + '/audit?q=needle-oldest',
                   { headers: { authorization: 'Bearer nurse-tok' } });
  assert.strictEqual(ar.status, 200);                      // bearer shares q
  assert.strictEqual((await ar.json()).total, 1);

  // Search debounce (2026-12-22): notes + audit typing coalesces
  // into one server fetch for the settled query; chips/Enter/
  // reloads immediate; seq guard preserved. Debouncer extracted
  // from the shipped ui.js, exercised with a short delay.
  const dsrc = js.match(/\/\* search-debounce:start \*\/([\s\S]*?)\/\* search-debounce:end \*\//)[1];
  const { createSearchDebouncer, SEARCH_DEBOUNCE_MS } =
    eval('(function () {' + dsrc +
         '; return { createSearchDebouncer, SEARCH_DEBOUNCE_MS }; })()');
  assert.strictEqual(SEARCH_DEBOUNCE_MS, 250);
  const ran = [];
  const deb = createSearchDebouncer(20, q => ran.push(q));
  assert.strictEqual(deb.schedule('p'), true);
  assert.strictEqual(deb.schedule('pl'), true);
  assert.strictEqual(deb.schedule('plu'), true);
  assert.strictEqual(deb.schedule('plu'), false); // re-render: no reset/dup
  assert.strictEqual(deb.pending(), 'plu');
  assert.deepStrictEqual(ran, []);                // nothing per keystroke
  await sleep(60);
  assert.deepStrictEqual(ran, ['plu']);           // only the settled query
  assert.strictEqual(deb.pending(), null);
  deb.schedule('risky');                          // clear box cancels
  assert.strictEqual(deb.cancel(), true);
  await sleep(60);
  assert.deepStrictEqual(ran, ['plu']);
  deb.schedule('tok');                            // Enter flushes now
  assert.strictEqual(deb.flush(), true);
  assert.deepStrictEqual(ran, ['plu', 'tok']);
  await sleep(60);
  assert.deepStrictEqual(ran, ['plu', 'tok']);    // flush left no timer
  deb.schedule('audit');                          // chip/reload immediate
  assert.strictEqual(deb.schedule('event:push_reported', true), true);
  assert.deepStrictEqual(ran, ['plu', 'tok', 'event:push_reported']);
  await sleep(60);
  assert.strictEqual(ran.length, 3);              // pending was cancelled
  assert.match(js, /notesSearchDebouncer = createSearchDebouncer/);
  assert.match(js, /auditSearchDebouncer = createSearchDebouncer/);
  assert.match(js, /seq === notesSearchSeq/);     // seq guard preserved
  assert.match(js, /seq === auditSearchSeq/);
  assert.match(js, /renderNotes\(true\); renderAudit\(true\)/); // reloads immediate
  assert.match(js, /notes-search'\)\.addEventListener\('input', \(\) => \{ if \(state\) renderNotes\(\); \}\)/);
  assert.match(js, /audit-search'\)\.addEventListener\('input', \(\) => \{ if \(state\) renderAudit\(\); \}\)/);
  assert.match(js, /notesSearchDebouncer\.flush\(\)/);  // Enter
  assert.match(js, /auditSearchDebouncer\.flush\(\)/);
  assert.match(js, /will search all/);            // honest pending count text

  // Scoreboard stale nudge (2026-12-22): label helper extracted
  // from shipped ui.js; nudge renders inside the score card only.
  assert.match(js, /score-stale/);
  const ssrc = js.match(/function scoreStaleLabel\(p\) \{[\s\S]*?\n\}/)[0];
  const staleLabel = eval(ssrc + '; scoreStaleLabel');
  assert.match(staleLabel({ stale: true, baseline: true, ageDays: 3 }),
               /Stale — baseline card, never updated \(3d\)/);
  assert.match(staleLabel({ stale: true, baseline: false, ageDays: 5 }),
               /Stale — no update \(5d\)/);
  assert.strictEqual(staleLabel({ stale: false, ageDays: 0 }), null);
  assert.strictEqual(staleLabel(null), null);
  // Baseline cards in state are stale (>48h since 2026-12-20).
  assert.ok(s.scores.projects.every(p => p.stale && p.ageDays >= 2));
  assert.strictEqual(s.scores.staleProjects, s.scores.projects.length);

  // Stale count in the scoreboard head (2026-12-22): element in
  // the panel head, helper extracted from shipped ui.js, hidden
  // when nothing is stale.
  assert.match(html, /id="scores-stale-count"/);
  assert.ok(html.indexOf('scores-stale-count') < html.indexOf('id="scores"'),
    'stale count sits in the head, above the cards');
  const hsrc = js.match(/function scoreStaleSummary\(scores\) \{[\s\S]*?\n\}/)[0];
  // Round Z: head summary shares staleScoreCount with the Scores
  // tab badge, so the extraction carries that helper too.
  const csrc = js.match(/function staleScoreCount\(scores\) \{[\s\S]*?\n\}/)[0];
  const staleSummary = eval(csrc + '\n' + hsrc + '; scoreStaleSummary');
  assert.strictEqual(staleSummary(s.scores),
    `${s.scores.projects.length} of ${s.scores.projects.length} stale`);
  assert.strictEqual(staleSummary({ staleProjects: 2,
    projects: [{ stale: true }, { stale: true }, { stale: false }] }),
    '2 of 3 stale');                                     // server count wins
  assert.strictEqual(staleSummary({ projects: [{ stale: true }, {}] }),
    '1 of 2 stale');                                     // fallback count
  assert.strictEqual(staleSummary({ staleProjects: 0,
    projects: [{ stale: false }] }), '');                // none = hidden
  assert.strictEqual(staleSummary({ projects: [] }), '');
  assert.strictEqual(staleSummary(null), '');
  assert.match(js, /scores-stale-count'\)/);
  assert.match(js, /staleCount\.hidden = !summary/);

  // Lock expiry countdown (2026-12-22): helpers extracted from
  // shipped ui.js; ticker rewrites spans in place every second,
  // expired queues one reload for the server sweep.
  const lsrc = js.match(/\/\* lock-countdown:start \*\/([\s\S]*?)\/\* lock-countdown:end \*\//)[1];
  const { fmtLockCountdown, lockUrgency, sortLocksByExpiry, sortTasksForBoard,
          boardSummary, boardCountsLine, TASK_PRIORITIES, LOCK_SOON_MS } =
    eval('(function () {' + lsrc +
         '; return { fmtLockCountdown, lockUrgency, sortLocksByExpiry, sortTasksForBoard,' +
         ' boardSummary, boardCountsLine, TASK_PRIORITIES, LOCK_SOON_MS }; })()');
  const t0 = Date.parse('2026-12-22T17:00:00Z');
  const at = ms => new Date(t0 + ms).toISOString();
  assert.strictEqual(fmtLockCountdown(at(3661e3), t0), '1h 01m 01s left');
  assert.strictEqual(fmtLockCountdown(at(3600e3), t0), '1h 00m 00s left');
  assert.strictEqual(fmtLockCountdown(at(61e3), t0), '1m 01s left');
  assert.strictEqual(fmtLockCountdown(at(42e3), t0), '42s left');
  assert.strictEqual(fmtLockCountdown(at(400), t0), '1s left'); // ceil, never 0s while held
  assert.strictEqual(fmtLockCountdown(at(0), t0), 'expired');
  assert.strictEqual(fmtLockCountdown(at(-5e3), t0), 'expired');
  assert.strictEqual(fmtLockCountdown(null, t0), 'no expiry');
  assert.strictEqual(fmtLockCountdown('junk', t0), 'no expiry');
  assert.strictEqual(LOCK_SOON_MS, 5 * 60 * 1000);
  assert.strictEqual(lockUrgency(at(LOCK_SOON_MS), t0), 'soon');
  assert.strictEqual(lockUrgency(at(LOCK_SOON_MS + 1e3), t0), 'ok');
  assert.strictEqual(lockUrgency(at(-1), t0), 'expired');
  assert.strictEqual(lockUrgency(null, t0), 'none');
  const unsorted = [{ lane: 'pluto', expiresAt: at(3600e3) },
                    { lane: 'risky', expiresAt: null },
                    { lane: 'tok-js', expiresAt: at(60e3) }];
  assert.deepStrictEqual(sortLocksByExpiry(unsorted).map(l => l.lane),
    ['tok-js', 'pluto', 'risky']);                  // soonest first, none last
  assert.strictEqual(unsorted[0].lane, 'pluto');    // input not mutated
  assert.ok(s.locks[0].expiresAt, 'state lock carries expiresAt for the ticker');
  assert.match(js, /setInterval\(tickLockCountdowns, 1000\)/);
  assert.match(js, /querySelectorAll\('\.lock-countdown\[data-expires\]'\)/);
  assert.match(js, /cd\.dataset\.expires = expiresAt/);
  assert.match(js, /dataset\.reloadQueued/);        // one reload on expiry
  assert.match(js, /if \(document\.hidden\) return;/);
  assert.match(js, /sortLocksByExpiry\(state\.locks\)/);
  assert.match(js, /countdownSpan\(l\.expiresAt, 'Lock', nowMs\)/);

  // Task-claim countdowns (2026-12-22, round K): board cards reuse
  // the lock helper/ticker via countdownSpan; the stale ttlRemaining
  // snapshot is gone from the card; claimed sorts soonest-expiry
  // first, no-expiry claimed sinks within claimed, open before done.
  const board = [
    { id: 'done-new', status: 'done', createdAt: at(900e3), claimExpiresAt: null },
    { id: 'open-old', status: 'open', createdAt: at(0), claimExpiresAt: null },
    { id: 'claim-late', status: 'claimed', createdAt: at(800e3), claimExpiresAt: at(3600e3) },
    { id: 'claim-none', status: 'claimed', createdAt: at(950e3), claimExpiresAt: null },
    { id: 'claim-soon', status: 'claimed', createdAt: at(100e3), claimExpiresAt: at(60e3) },
    { id: 'open-new', status: 'open', createdAt: at(500e3), claimExpiresAt: null },
  ];
  assert.deepStrictEqual(sortTasksForBoard(board).map(t => t.id),
    ['claim-soon', 'claim-late', 'claim-none', 'open-old', 'open-new', 'done-new']);
  // ^ open tie (no priority = normal): oldest first, the server order (round N)
  assert.strictEqual(board[0].id, 'done-new');      // input not mutated
  assert.deepStrictEqual(sortTasksForBoard(null), []);
  const seedTask = s.tasks.find(t => t.id === 't-seed');
  assert.ok(seedTask.claimExpiresAt, 'state task carries claimExpiresAt for the ticker');
  assert.strictEqual(fmtLockCountdown(seedTask.claimExpiresAt,
    Date.parse(seedTask.claimExpiresAt) - 61e3), '1m 01s left'); // same helper
  assert.match(js, /countdownSpan\(t\.claimExpiresAt, 'Claim', nowMs\)/);
  assert.match(js, /claim-countdown/);
  assert.match(js, /cd\.dataset\.baseClass = base/); // ticker keeps claim class
  assert.match(js, /dataset\.baseClass \|\| 'lock-countdown'/);
  assert.ok(!js.includes('t.ttlRemaining'),
    'board card must not show the stale ttlRemaining snapshot');
  assert.match(js, /sortTasksForBoard\(state\.tasks\)/);

  // Open-task priority ordering (2026-12-22, round N): the board
  // preserves the server's GET /tasks order for open tasks —
  // urgent > high > normal > low, oldest first inside a priority —
  // instead of re-sorting newest-first. The UI priority list must
  // stay identical to the server's (carried in /ui/state).
  assert.deepStrictEqual(TASK_PRIORITIES, s.priorities);
  const openBoard = [
    { id: 'low-new', status: 'open', priority: 'low', createdAt: at(900e3) },
    { id: 'normal-new', status: 'open', priority: 'normal', createdAt: at(800e3) },
    { id: 'urgent-old', status: 'open', priority: 'urgent', createdAt: at(0) },
    { id: 'junk-mid', status: 'open', priority: 'whenever', createdAt: at(400e3) },
    { id: 'high-mid', status: 'open', priority: 'high', createdAt: at(500e3) },
    { id: 'normal-old', status: 'open', priority: 'normal', createdAt: at(100e3) },
    { id: 'urgent-new', status: 'open', priority: 'urgent', createdAt: at(950e3) },
    { id: 'none-mid', status: 'open', createdAt: at(300e3) },
  ];
  assert.deepStrictEqual(sortTasksForBoard(openBoard).map(t => t.id),
    ['urgent-old', 'urgent-new', 'high-mid',
     'normal-old', 'none-mid', 'junk-mid', 'normal-new', // unknown/missing = normal
     'low-new']);
  assert.strictEqual(openBoard[0].id, 'low-new');   // input not mutated
  // Priority never reorders claimed (expiry leads) or done (newest).
  assert.deepStrictEqual(sortTasksForBoard([
    { id: 'claim-urgent-late', status: 'claimed', priority: 'urgent',
      createdAt: at(0), claimExpiresAt: at(3600e3) },
    { id: 'claim-low-soon', status: 'claimed', priority: 'low',
      createdAt: at(900e3), claimExpiresAt: at(60e3) },
    { id: 'done-urgent-old', status: 'done', priority: 'urgent', createdAt: at(0) },
    { id: 'done-low-new', status: 'done', priority: 'low', createdAt: at(900e3) },
  ]).map(t => t.id),
    ['claim-low-soon', 'claim-urgent-late', 'done-low-new', 'done-urgent-old']);

  // Board header counts + soonest expiry (2026-12-22, round M):
  // counts cover all tasks (past the 40-card cap), soonest is the
  // earliest parseable claim expiry, junk/no-expiry never wins.
  const many = [
    ...Array.from({ length: 45 }, (_, i) =>
      ({ id: 'd' + i, status: 'done', createdAt: at(i * 1e3), claimExpiresAt: null })),
    { id: 'o1', status: 'open', createdAt: at(0), claimExpiresAt: at(10e3) },
    { id: 'c-late', status: 'claimed', lane: 'pluto', createdAt: at(0),
      claimExpiresAt: at(3600e3) },
    { id: 'c-soon', status: 'claimed', lane: 'tok-js', createdAt: at(0),
      claimExpiresAt: at(120e3) },
    { id: 'c-junk', status: 'claimed', lane: 'risky', createdAt: at(0),
      claimExpiresAt: 'junk' },
    { id: 'c-none', status: 'claimed', lane: 'rustos', createdAt: at(0),
      claimExpiresAt: null },
    { id: 'x1', status: 'archived', createdAt: at(0), claimExpiresAt: at(1e3) },
  ];
  const sum = boardSummary(many);
  assert.strictEqual(boardCountsLine(sum), '4 claimed · 1 open · 45 done');
  assert.strictEqual(sum.soonest.id, 'c-soon');     // open/archived expiry ignored
  assert.strictEqual(fmtLockCountdown(sum.soonest.claimExpiresAt, t0), '2m 00s left');
  const tie = boardSummary([
    { id: 'c2', status: 'claimed', lane: 'tok-js', claimExpiresAt: at(60e3) },
    { id: 'c1', status: 'claimed', lane: 'pluto', claimExpiresAt: at(60e3) },
  ]);
  assert.strictEqual(tie.soonest.id, 'c1');         // tie: lane, then id
  assert.strictEqual(boardSummary([{ id: 'c', status: 'claimed',
    claimExpiresAt: null }]).soonest, null);
  assert.strictEqual(boardCountsLine(boardSummary(null)), '0 claimed · 0 open · 0 done');
  assert.strictEqual(boardSummary([]).soonest, null);
  const seedSum = boardSummary(s.tasks);
  assert.strictEqual(seedSum.claimed, 1);
  assert.strictEqual(seedSum.soonest.id, 't-seed');
  assert.ok(html.indexOf('id="board-summary"') > html.indexOf('Task board') &&
            html.indexOf('id="board-summary"') < html.indexOf('id="tasks"'),
    'board summary sits in the panel head, above the cards');
  assert.match(js, /\$\('board-summary'\)/);
  assert.match(js, /boardSummary\(state\.tasks\)/); // all tasks, not the 40 shown
  assert.match(js, /boardCountsLine\(s\)/);
  assert.match(js, /countdownSpan\(s\.soonest\.claimExpiresAt, 'Claim', nowMs\)/);
  assert.match(js, /soonest expiry /);
  assert.match(js, /no claim expiry set/);

  // Presence freshness (2026-12-22, round L): relative ages, most
  // recent first, junk sinks as unknown; header ticked in place.
  const psrc = js.match(/\/\* presence-freshness:start \*\/([\s\S]*?)\/\* presence-freshness:end \*\//)[1];
  const { fmtAgo, presenceFreshness, sortPresence,
          PRESENCE_FRESH_MS, PRESENCE_RECENT_MS } =
    eval('(function () {' + psrc +
         '; return { fmtAgo, presenceFreshness, sortPresence,' +
         ' PRESENCE_FRESH_MS, PRESENCE_RECENT_MS }; })()');
  const ago = ms => new Date(t0 - ms).toISOString();
  assert.strictEqual(fmtAgo(ago(10e3), t0), 'just now');
  assert.strictEqual(fmtAgo(ago(-60e3), t0), 'just now'); // clock skew
  assert.strictEqual(fmtAgo(ago(45e3), t0), '1m ago');
  assert.strictEqual(fmtAgo(ago(42 * 60e3), t0), '42m ago');
  assert.strictEqual(fmtAgo(ago(3600e3), t0), '1h ago');
  assert.strictEqual(fmtAgo(ago(2 * 3600e3 + 5 * 60e3), t0), '2h 5m ago');
  assert.strictEqual(fmtAgo(ago(26 * 3600e3), t0), '1d 2h ago');
  assert.strictEqual(fmtAgo(ago(48 * 3600e3), t0), '2d ago');
  assert.strictEqual(fmtAgo('junk', t0), 'unknown');
  assert.strictEqual(fmtAgo(null, t0), 'unknown');
  assert.strictEqual(PRESENCE_FRESH_MS, 5 * 60 * 1000);
  assert.strictEqual(PRESENCE_RECENT_MS, 60 * 60 * 1000);
  assert.strictEqual(presenceFreshness(ago(PRESENCE_FRESH_MS - 1), t0), 'fresh');
  assert.strictEqual(presenceFreshness(ago(PRESENCE_FRESH_MS), t0), 'recent');
  assert.strictEqual(presenceFreshness(ago(PRESENCE_RECENT_MS), t0), 'stale');
  assert.strictEqual(presenceFreshness('junk', t0), 'unknown');
  assert.deepStrictEqual(
    sortPresence({ erin: ago(2 * 3600e3), 'hello-nurse': ago(60e3), watcher: 'junk' })
      .map(p => p.id),
    ['hello-nurse', 'erin', 'watcher']);            // recent first, junk last
  assert.deepStrictEqual(sortPresence(null), []);
  assert.ok(s.presence['hello-nurse'], 'state carries presence for the header');
  assert.match(js, /renderPresence\(\);/);
  assert.match(js, /presenceSig/);                  // ticker rebuilds only on change
  assert.ok(!js.includes("`Last seen: ${seen}`"),
    'absolute-time presence line replaced by relative ages');

  // Standup readability (2026-12-22): helpers extracted; panel
  // shows counts, blockers before pushes, deduped reposts.
  const usrc = js.match(/\/\* standup-readability:start \*\/([\s\S]*?)\/\* standup-readability:end \*\//)[1];
  const { dedupeStandupLines, standupCountsLine, friendlyStandupDate } =
    eval('(function () {' + usrc +
         '; return { dedupeStandupLines, standupCountsLine, friendlyStandupDate }; })()');
  assert.deepStrictEqual(
    dedupeStandupLines([' ship it ', 'ship it', '', null, 'other']),
    ['ship it', 'other']);
  assert.strictEqual(standupCountsLine({ priorities: ['a', 'b'], plans: [{}],
    intendedPushes: [{}, {}], blockers: [{}] }),
    '2 priorities · 1 plan · 2 intended pushes · 1 blocker');
  assert.strictEqual(standupCountsLine({ priorities: ['a'], plans: [],
    intendedPushes: [], blockers: [] }),
    '1 priority · 0 plans · 0 intended pushes · 0 blockers');
  assert.strictEqual(standupCountsLine({}), 'Nothing posted yet today.');
  assert.strictEqual(friendlyStandupDate('2026-12-22'), 'Tue, Dec 22, 2026');
  assert.strictEqual(friendlyStandupDate('junk'), 'junk');
  assert.ok(js.indexOf("listBlock('Blockers'") <
            js.indexOf("listBlock('Intended pushes'"),
    'blockers render before intended pushes');
  assert.match(js, /standup-paused/);
  assert.match(js, /No blockers reported\./);
  const css = await (await fetch(base + '/ui.css')).text();
  assert.match(css, /\.lock-countdown\.soon/);
  assert.match(css, /\.lock-countdown\.expired/);
  assert.match(css, /\.claim-expiry/);
  assert.match(css, /\.board-summary/);
  assert.match(css, /\.presence-who\.fresh/);
  assert.match(css, /\.presence-who\.stale/);
  assert.match(css, /font-variant-numeric:tabular-nums/);
  assert.match(css, /\.standup-blockers/);

  // Rooms unread/latest (round O, 2026-12-22): helpers extracted;
  // badge counts only post-seen, non-own, loaded messages; a room
  // with no seen entry is unbaselined (null), never history-flagged.
  const rsrc = js.match(/\/\* room-activity:start \*\/([\s\S]*?)\/\* room-activity:end \*\//)[1];
  const { latestSnippet, roomActivity, roomsUnreadLine } =
    eval('(function () {' + rsrc +
         '; return { latestSnippet, roomActivity, roomsUnreadLine }; })()');
  assert.strictEqual(latestSnippet('  hello\n  world  '), 'hello world');
  assert.strictEqual(latestSnippet('x'.repeat(80)).length, 64);
  assert.ok(latestSnippet('x'.repeat(80)).endsWith('…'));
  assert.strictEqual(latestSnippet(null), '');
  const act = roomActivity(
    [{ id: 'general' }, { id: 'pluto' }, { id: 'empty' }],
    [
      { room: 'general', from: 'dr-useful', at: '2026-12-22T10:00:00Z', body: 'old' },
      { room: 'general', from: 'dr-useful', at: '2026-12-22T11:00:00Z', body: 'new one' },
      { room: 'general', from: 'erin', at: '2026-12-22T11:05:00Z', body: 'mine' },
      { room: 'pluto', from: 'hello-nurse', at: '2026-12-22T11:10:00Z', body: 'hi' },
      { room: 'gone', from: 'dr-useful', at: '2026-12-22T11:20:00Z', body: '?' },
    ],
    { general: '2026-12-22T10:30:00Z' }, 'erin');
  assert.strictEqual(act.byRoom.general.shown, 3);
  assert.strictEqual(act.byRoom.general.unread, 1); // own + pre-seen excluded
  assert.strictEqual(act.byRoom.general.latest.body, 'mine');
  assert.strictEqual(act.byRoom.pluto.unread, null); // unbaselined
  assert.strictEqual(act.byRoom.pluto.latest.body, 'hi');
  assert.strictEqual(act.byRoom.empty.latest, null);
  assert.strictEqual(act.totalUnread, 1);
  assert.strictEqual(roomActivity(null, null, null, 'erin').totalUnread, 0);
  assert.strictEqual(roomsUnreadLine(3), '3 new');
  assert.strictEqual(roomsUnreadLine(0), '');
  assert.match(js, /clubhouse-room-seen/);          // browser-local seen map
  assert.match(js, /roomActivity\(state\.rooms, state\.messages/);
  assert.match(html, /id="rooms-unread"/);
  assert.match(css, /\.room-unread/);
  assert.match(css, /\.room-latest/);

  // Games panel clarity (round P, 2026-12-22): awaiting approval
  // leads, plain status labels, summary counts all sessions.
  const gsrc = js.match(/\/\* games-panel:start \*\/([\s\S]*?)\/\* games-panel:end \*\//)[1];
  const { sessionStatusLabel, sortSessionsForPanel, sessionsSummaryLine } =
    eval('(function () {' + gsrc +
         '; return { sessionStatusLabel, sortSessionsForPanel, sessionsSummaryLine }; })()');
  assert.strictEqual(sessionStatusLabel('pending_approval'), 'awaiting approval');
  assert.strictEqual(sessionStatusLabel('approved'), 'approved · playable');
  assert.strictEqual(sessionStatusLabel('weird'), 'weird');
  assert.strictEqual(sessionStatusLabel(null), 'unknown');
  const sess = [
    { id: 's1', status: 'approved', createdAt: '2026-12-22T11:00:00Z' },
    { id: 's2', status: 'pending_approval', createdAt: '2026-12-22T09:00:00Z' },
    { id: 's3', status: 'pending_approval', createdAt: '2026-12-22T10:00:00Z' },
  ];
  assert.deepStrictEqual(sortSessionsForPanel(sess).map(x => x.id),
    ['s3', 's2', 's1']); // awaiting first, newest inside
  assert.deepStrictEqual(sortSessionsForPanel(null), []);
  assert.strictEqual(sessionsSummaryLine(sess, 3),
    '3 sessions · 2 awaiting approval · 1 approved');
  assert.strictEqual(sessionsSummaryLine(sess, 2),
    '3 sessions · 2 awaiting approval · 1 approved · showing 2 of 3');
  assert.strictEqual(sessionsSummaryLine([], 0), 'no sessions yet'); // round W
  assert.match(js, /sortSessionsForPanel\(state\.sessions\)/);
  assert.match(js, /Needs a human: approve/);
  assert.match(html, /href="\/games\/almost"/);
  assert.match(html, /href="\/games\/heartbreak-orbit"/);
  assert.match(css, /\.subhead-row/); // round W: summary in subhead row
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

test('ui: audit/notes head summaries parity with board/sessions (round Q)', () => {
  const js = fs.readFileSync(path.join(__dirname, '..', 'ui.js'), 'utf8');
  const html = fs.readFileSync(path.join(__dirname, '..', 'ui.html'), 'utf8');
  const css = fs.readFileSync(path.join(__dirname, '..', 'ui.css'), 'utf8');
  const block = js.split('/* panel-summaries:start */')[1]
    .split('/* panel-summaries:end */')[0];
  const { notesSummaryLine, auditSummaryLine } = new Function(
    block + '; return { notesSummaryLine, auditSummaryLine };')();
  const nameOf = id => id;
  // Whole-panel totals, latest entry, honest loaded-slice scope.
  assert.strictEqual(notesSummaryLine([], 0, nameOf), 'no notes yet');
  assert.strictEqual(notesSummaryLine([{ author: 'erin' }], 1, nameOf),
    '1 note · 1 author · latest by erin');
  assert.strictEqual(notesSummaryLine(
    [{ author: 'dr-useful' }, { author: 'erin' }, { author: 'erin' }], 3, nameOf),
    '3 notes · 2 authors · latest by dr-useful');
  assert.strictEqual(notesSummaryLine([{ author: 'erin' }], 250, nameOf),
    '250 notes · latest 1 loaded · latest by erin');
  assert.strictEqual(notesSummaryLine(null, null, nameOf), 'no notes yet');
  assert.strictEqual(auditSummaryLine([], 0), 'no receipts yet');
  assert.strictEqual(auditSummaryLine([{ seq: 7, event: 'push_reported' }], 1),
    '1 receipt · latest #7 push_reported');
  assert.strictEqual(auditSummaryLine(
    [{ seq: 900, event: 'run_finished' }, { seq: 899, event: 'run_started' }], 900),
    '900 receipts · latest 2 loaded · latest #900 run_finished');
  assert.strictEqual(auditSummaryLine(null, null), 'no receipts yet');
  // Heads carry the summary spans (static text only as pre-load fallback),
  // renderers feed them server totals, CSS shares the board-summary rule.
  assert.match(html, /id="notes-summary" class="muted panel-summary"/);
  assert.match(html, /id="audit-summary" class="muted panel-summary"/);
  assert.match(js, /\$\('notes-summary'\)\.textContent = notesSummaryLine\(notes, total, nameOf\)/);
  assert.match(js, /\$\('audit-summary'\)\.textContent = auditSummaryLine\(entries, total\)/);
  assert.match(css, /\.panel-summary/);
  // Round R UI half: restored verdict says when it finished.
  assert.match(js, /finished \$\{fmtAgo\(r\.finishedAt, Date\.now\(\)\)\}/);
});

test('ui: completion/tokens head summaries finish panel parity (round S)', () => {
  const js = fs.readFileSync(path.join(__dirname, '..', 'ui.js'), 'utf8');
  const html = fs.readFileSync(path.join(__dirname, '..', 'ui.html'), 'utf8');
  const block = js.split('/* panel-summaries:start */')[1]
    .split('/* panel-summaries:end */')[0];
  const { scoresSummaryLine, savingsSummaryLine } = new Function(
    block + '; return { scoresSummaryLine, savingsSummaryLine };')();
  // Completion: totals + latest update, never a cross-scope average,
  // baseline-only said plainly, junk input degrades to empty text.
  assert.strictEqual(scoresSummaryLine(null), 'no projects yet');
  assert.strictEqual(scoresSummaryLine({ projects: [] }), 'no projects yet');
  assert.strictEqual(scoresSummaryLine({ projects: [
    { project: 'pluto', name: 'Pluto', baseline: true }], totalUpdates: 0 }),
    '1 project · baseline only');
  assert.strictEqual(scoresSummaryLine({ projects: [
    { project: 'pluto', name: 'Pluto', at: '2026-12-22T10:00:00Z', updates: 2 },
    { project: 'risky', name: 'risky', at: '2026-12-22T09:00:00Z', updates: 1 },
    { project: 'tok', name: 'Tok', baseline: true, at: '2026-12-22T11:00:00Z' }],
    totalUpdates: 3 }),
    '3 projects · 3 updates · latest Pluto');
  // totalUpdates absent: fall back to per-card update counts.
  assert.strictEqual(scoresSummaryLine({ projects: [
    { project: 'gist', name: 'gist browser', at: '2026-12-22T08:00:00Z', updates: 1 }] }),
    '1 project · 1 update · latest gist browser');
  // Tokens: reports + tools + latest tool; no second "estimated"
  // in the head (Erin 2026-12-21: it shows once, in the label).
  assert.strictEqual(savingsSummaryLine(null), 'no reports yet');
  assert.strictEqual(savingsSummaryLine({ reports: 0 }), 'no reports yet');
  assert.strictEqual(savingsSummaryLine({ reports: 1,
    byTool: [{ tool: 'tokpack' }], recent: [{ tool: 'tokpack' }] }),
    '1 report · 1 tool · latest tokpack');
  const line = savingsSummaryLine({ reports: 250,
    byTool: [{ tool: 'tokpack' }, { tool: 'tokdigest' }],
    recent: [{ tool: 'tokdigest' }, { tool: 'tokpack' }] });
  assert.strictEqual(line, '250 reports · 2 tools · latest tokdigest');
  assert.ok(!/estimated/.test(line));
  assert.match(html, /id="scores-summary" class="muted panel-summary"/);
  assert.match(html, /id="savings-summary" class="muted panel-summary"/);
  assert.match(js, /\$\('scores-summary'\)\.textContent = scoresSummaryLine\(state\.scores\)/);
  assert.match(js, /\$\('savings-summary'\)\.textContent = savingsSummaryLine\(w\)/);
  // Stale count keeps its own head span; summary does not eat it.
  assert.match(html, /id="scores-stale-count"/);
});

test('ui: per-room composer drafts never ride into another room (round T)', () => {
  const js = fs.readFileSync(path.join(__dirname, '..', 'ui.js'), 'utf8');
  const block = js.split('/* composer-drafts:start */')[1]
    .split('/* composer-drafts:end */')[0];
  const { parseDrafts, withDraft, draftFor, pruneDrafts } = new Function(
    block + '; return { parseDrafts, withDraft, draftFor, pruneDrafts };')();
  // Round-trip per room; whitespace-only and non-string entries die.
  let d = withDraft({}, 'general', 'hello general');
  d = withDraft(d, 'pluto', '  pluto draft\n');
  assert.strictEqual(draftFor(d, 'general'), 'hello general');
  assert.strictEqual(draftFor(d, 'pluto'), '  pluto draft\n'); // exact text kept
  assert.strictEqual(draftFor(d, 'risky'), '');
  d = withDraft(d, 'general', '   ');
  assert.strictEqual(draftFor(d, 'general'), '');
  assert.strictEqual(draftFor(d, 'pluto'), '  pluto draft\n'); // other room untouched
  assert.deepStrictEqual(parseDrafts('{"a":"x","b":3,"c":" "}'), { a: 'x' });
  assert.deepStrictEqual(parseDrafts('not json'), {});
  assert.deepStrictEqual(parseDrafts(null), {});
  assert.deepStrictEqual(parseDrafts('[1,2]'), {});
  assert.deepStrictEqual(pruneDrafts({ general: 'g', gone: 'x' }, ['general']),
    { general: 'g' });
  // Wiring: save on keystroke, switchRoom is the only room change,
  // first load restores+prunes, successful post clears, failure keeps.
  assert.match(js, /\$\('message-body'\)\.addEventListener\('input', \(\) => \{\s+stashCurrentDraft\(\);/); // + round AC recount
  assert.match(js, /b\.addEventListener\('click', \(\) => switchRoom\(room\.id\)\)/);
  assert.match(js, /switchRoom\(room\.id\); \/\/ stash old room's draft/);
  assert.ok(!/currentRoom = room\.id/.test(js),
    'no direct currentRoom assignment bypasses draft stash/restore');
  assert.match(js, /if \(!draftRestored\) \{/);
  assert.match(js, /pruneDrafts\(loadDrafts\(\), state\.rooms\.map\(r => r\.id\)\)/);
  assert.match(js, /saveDrafts\(withDraft\(loadDrafts\(\), currentRoom, ''\)\)/);
  assert.match(js, /'clubhouse-drafts'/);
});

test('ui: lane-locks summary line counts holders + soonest expiry (round U)', () => {
  const js = fs.readFileSync(path.join(__dirname, '..', 'ui.js'), 'utf8');
  const html = fs.readFileSync(path.join(__dirname, '..', 'ui.html'), 'utf8');
  const css = fs.readFileSync(path.join(__dirname, '..', 'ui.css'), 'utf8');
  const block = js.split('/* panel-summaries:start */')[1]
    .split('/* panel-summaries:end */')[0];
  const { locksSummary, locksSummaryLine } = new Function(
    block + '; return { locksSummary, locksSummaryLine };')();
  assert.strictEqual(locksSummaryLine(locksSummary([])), 'no locks held');
  assert.strictEqual(locksSummaryLine(locksSummary(null)), 'no locks held');
  assert.strictEqual(locksSummaryLine(null), 'no locks held');
  const one = locksSummary([{ lane: 'pluto', holder: 'hello-nurse',
    expiresAt: '2026-12-22T13:00:00Z' }]);
  assert.strictEqual(locksSummaryLine(one), '1 lock · 1 holder');
  assert.strictEqual(one.soonest.lane, 'pluto');
  // Soonest = earliest parseable expiry; junk/no-expiry never wins,
  // ties break by lane, holders dedupe.
  const many = locksSummary([
    { lane: 'tok-ui', holder: 'hello-nurse', expiresAt: '2026-12-22T14:00:00Z' },
    { lane: 'risky', holder: 'dr-useful', expiresAt: '2026-12-22T13:00:00Z' },
    { lane: 'gist', holder: 'hello-nurse', expiresAt: '2026-12-22T13:00:00Z' },
    { lane: 'rustv', holder: 'dr-useful', expiresAt: 'junk' },
    { lane: 'rustos', holder: 'dr-useful' },
    null,
  ]);
  assert.strictEqual(many.count, 5);
  assert.strictEqual(many.holders, 2);
  assert.strictEqual(many.soonest.lane, 'gist'); // tie at 13:00, lane order
  assert.strictEqual(locksSummaryLine(many), '5 locks · 2 holders');
  // No parseable expiry anywhere: said plainly, no fake countdown.
  const noExpiry = locksSummary([
    { lane: 'pluto', holder: 'hello-nurse' },
    { lane: 'risky', holder: 'hello-nurse', expiresAt: 'junk' }]);
  assert.strictEqual(noExpiry.soonest, null);
  assert.strictEqual(locksSummaryLine(noExpiry),
    '2 locks · 1 holder · no expiry set');
  // Wiring: summary sits beside the Lane locks subhead, above the
  // cards; renderLocks feeds it all locks and appends the soonest
  // expiry as a ticking countdown span (board-head pattern).
  assert.ok(html.indexOf('id="locks-summary"') > html.indexOf('Lane locks') &&
            html.indexOf('id="locks-summary"') < html.indexOf('id="locks"'),
    'locks summary sits in the subhead row, above the cards');
  assert.match(html, /id="locks-summary" class="muted panel-summary"/);
  assert.match(js, /locksSummary\(state\.locks\)/);
  assert.match(js, /countdownSpan\(s\.soonest\.expiresAt, 'Lock', nowMs\)/);
  assert.match(css, /\.subhead-row/);
});

test('ui: room buttons chip unsent drafts so they are not forgotten (round V)', () => {
  const js = fs.readFileSync(path.join(__dirname, '..', 'ui.js'), 'utf8');
  const css = fs.readFileSync(path.join(__dirname, '..', 'ui.css'), 'utf8');
  const block = js.split('/* composer-drafts:start */')[1]
    .split('/* composer-drafts:end */')[0];
  const { withDraft, hasDraft } = new Function(
    block + '; return { withDraft, hasDraft };')();
  let d = withDraft({}, 'pluto', 'half-written thought');
  assert.strictEqual(hasDraft(d, 'pluto'), true);
  assert.strictEqual(hasDraft(d, 'general'), false);
  // Whitespace-only, corrupt and absent maps never chip.
  assert.strictEqual(hasDraft({ pluto: '   ' }, 'pluto'), false);
  assert.strictEqual(hasDraft('not json', 'pluto'), false);
  assert.strictEqual(hasDraft(null, 'pluto'), false);
  // Posting clears the draft, so the chip clears with it.
  d = withDraft(d, 'pluto', '');
  assert.strictEqual(hasDraft(d, 'pluto'), false);
  // Wiring: renderRooms reads the browser-local map once and chips
  // by room id; the chip explains itself and is styled distinctly
  // from the turquoise unread badge.
  assert.match(js, /const drafts = loadDrafts\(\); \/\/ round V/);
  assert.match(js, /if \(hasDraft\(drafts, room\.id\)\)/);
  assert.match(js, /el\('span', 'room-draft', 'draft'\)/);
  assert.match(js, /Unsent draft saved in this browser/);
  assert.match(css, /\.room span\.room-draft/);
});

test('ui: game sessions summary sits beside its subhead (round W)', () => {
  const js = fs.readFileSync(path.join(__dirname, '..', 'ui.js'), 'utf8');
  const html = fs.readFileSync(path.join(__dirname, '..', 'ui.html'), 'utf8');
  const block = js.split('/* games-panel:start */')[1]
    .split('/* games-panel:end */')[0];
  const { sessionsSummaryLine } = new Function(
    block + '; return { sessionsSummaryLine };')();
  // Empty/junk says so plainly now the line is always on screen.
  assert.strictEqual(sessionsSummaryLine([], 0), 'no sessions yet');
  assert.strictEqual(sessionsSummaryLine(null, 0), 'no sessions yet');
  assert.strictEqual(sessionsSummaryLine([null], 0), 'no sessions yet');
  assert.strictEqual(sessionsSummaryLine(
    [{ status: 'pending_approval' }], 1),
    '1 session · 1 awaiting approval · 0 approved');
  // Wiring: summary in the subhead row above the explanatory text
  // and cards; renderSessions sets it before the empty return and
  // no duplicate summary line is appended inside the card list.
  assert.ok(html.indexOf('id="sessions-summary"') > html.indexOf('Game sessions') &&
            html.indexOf('id="sessions-summary"') < html.indexOf('id="sessions"'),
    'sessions summary sits in the subhead row, above the cards');
  assert.match(html, /id="sessions-summary" class="muted panel-summary"/);
  const render = js.split('function renderSessions() {')[1]
    .split('\n}\n')[0];
  assert.ok(render.indexOf("$('sessions-summary')") <
            render.indexOf('if (!ordered.length)'),
    'head summary set before the empty return');
  assert.ok(!render.includes("el('p', 'sessions-summary"),
    'no duplicate summary inside the card list');
});

test('ui: mobile tabs badge unread + awaiting approval (round X)', () => {
  const js = fs.readFileSync(path.join(__dirname, '..', 'ui.js'), 'utf8');
  const html = fs.readFileSync(path.join(__dirname, '..', 'ui.html'), 'utf8');
  const css = fs.readFileSync(path.join(__dirname, '..', 'ui.css'), 'utf8');
  const block = js.split('/* tab-badges:start */')[1]
    .split('/* tab-badges:end */')[0];
  const { tabBadgeText, tabBadgeAria, awaitingApprovalCount } = new Function(
    block + '; return { tabBadgeText, tabBadgeAria, awaitingApprovalCount };')();
  // Zero/junk hides; pill caps, aria keeps the full count.
  assert.strictEqual(tabBadgeText(0), '');
  assert.strictEqual(tabBadgeText(-2), '');
  assert.strictEqual(tabBadgeText('junk'), '');
  assert.strictEqual(tabBadgeText(1), '1');
  assert.strictEqual(tabBadgeText(99), '99');
  assert.strictEqual(tabBadgeText(300), '99+');
  assert.strictEqual(tabBadgeAria('Rooms', 0, 'unread message', 'unread messages'),
    'Rooms');
  assert.strictEqual(tabBadgeAria('Rooms', 1, 'unread message', 'unread messages'),
    'Rooms, 1 unread message');
  assert.strictEqual(tabBadgeAria('Rooms', 300, 'unread message', 'unread messages'),
    'Rooms, 300 unread messages');
  assert.strictEqual(awaitingApprovalCount(null), 0);
  assert.strictEqual(awaitingApprovalCount(
    [{ status: 'pending_approval' }, { status: 'approved' }, null,
     { status: 'pending_approval' }]), 2);
  // Wiring: badges live on the Rooms/Today tabs (Board/Scores
  // joined in rounds Y/Z), fed by the round O unread total and
  // the awaiting-approval count; the [hidden] rule beats the
  // pill's inline-block so zero hides.
  assert.match(html, /data-tab="chat"[^>]*>Rooms <span class="tab-badge" hidden>/);
  assert.match(html, /data-tab="today"[^>]*>Today <span class="tab-badge warn" hidden>/);
  assert.strictEqual((html.match(/class="tab-badge/g) || []).length, 5); // +Workers working count
  assert.match(js, /setTabBadge\('chat', total, 'Rooms'/);
  assert.match(js, /setTabBadge\('today', awaitingApprovalCount\(state\.sessions\), 'Today'/);
  assert.match(css, /\.tab-badge\[hidden\]\{display:none\}/);
  assert.match(css, /\.tab-badge\.warn/);
});

test('ui: board tab badges open urgent/high tasks only (round Y)', () => {
  const js = fs.readFileSync(path.join(__dirname, '..', 'ui.js'), 'utf8');
  const html = fs.readFileSync(path.join(__dirname, '..', 'ui.html'), 'utf8');
  const block = js.split('/* tab-badges:start */')[1]
    .split('/* tab-badges:end */')[0];
  const { openUrgentTaskCount } = new Function(
    block + '; return { openUrgentTaskCount };')();
  assert.strictEqual(openUrgentTaskCount(null), 0);
  assert.strictEqual(openUrgentTaskCount([]), 0);
  // Only open + urgent/high counts: claimed is owned, done is
  // done, normal/low/missing priority is queue, junk never counts.
  assert.strictEqual(openUrgentTaskCount([
    { status: 'open', priority: 'urgent' },
    { status: 'open', priority: 'high' },
    { status: 'open', priority: 'normal' },
    { status: 'open', priority: 'low' },
    { status: 'open' },
    { status: 'claimed', priority: 'urgent' },
    { status: 'done', priority: 'high' },
    null, 'junk',
  ]), 2);
  // Wiring: warn badge on the Board tab, fed from renderTasks so
  // every load/SSE/poll refresh re-counts; zero hides via round X.
  assert.match(html, /data-tab="board"[^>]*>Board <span class="tab-badge warn" hidden>/);
  const render = js.split('function renderTasks() {')[1].split('\n}\n')[0];
  assert.match(render, /setTabBadge\('board', openUrgentTaskCount\(state\.tasks\), 'Board'/);
});

test('ui: scores tab badges stale cards, same count as head (round Z)', () => {
  const js = fs.readFileSync(path.join(__dirname, '..', 'ui.js'), 'utf8');
  const html = fs.readFileSync(path.join(__dirname, '..', 'ui.html'), 'utf8');
  const block = js.split('/* tab-badges:start */')[1]
    .split('/* tab-badges:end */')[0];
  const { staleScoreCount } = new Function(
    block + '; return { staleScoreCount };')();
  assert.strictEqual(staleScoreCount(null), 0);
  assert.strictEqual(staleScoreCount({}), 0);
  assert.strictEqual(staleScoreCount({ projects: [] }), 0);
  // No server count: count the stale flags, junk never counts.
  assert.strictEqual(staleScoreCount({ projects: [
    { stale: true }, { stale: false }, {}, null] }), 1);
  // Server staleProjects wins over the flags (head parity), and
  // junk/negative server counts floor at zero, never badge "-1".
  assert.strictEqual(staleScoreCount(
    { projects: [{ stale: true }], staleProjects: 3 }), 3);
  assert.strictEqual(staleScoreCount(
    { projects: [{ stale: true }], staleProjects: 'junk' }), 0);
  assert.strictEqual(staleScoreCount(
    { projects: [], staleProjects: -2 }), 0);
  // Wiring: warn badge on the Scores tab fed from renderScores;
  // the head summary uses the same helper so they cannot drift;
  // Run/Notes/Receipts deliberately carry no badge.
  assert.match(html, /data-tab="scores"[^>]*>Scores <span class="tab-badge warn" hidden>/);
  assert.ok(!/data-tab="(run|notes|receipts)"[^>]*tab-badge/.test(html),
    'run/notes/receipts tabs stay unbadged');
  const render = js.split('function renderScores() {')[1].split('\n}\n')[0];
  assert.match(render, /setTabBadge\('scores', staleScoreCount\(state\.scores\), 'Scores'/);
  assert.match(js, /const stale = staleScoreCount\(scores\);/);
});

test('ui: new messages below the fold offer the jump (round AA)', () => {
  const js = fs.readFileSync(path.join(__dirname, '..', 'ui.js'), 'utf8');
  const html = fs.readFileSync(path.join(__dirname, '..', 'ui.html'), 'utf8');
  const css = fs.readFileSync(path.join(__dirname, '..', 'ui.css'), 'utf8');
  const block = js.split('/* new-below:start */')[1]
    .split('/* new-below:end */')[0];
  const { isNearBottom, newBelowCount, newBelowLabel } = new Function(
    block + '; return { isNearBottom, newBelowCount, newBelowLabel };')();
  // Near-bottom boundary is the load() auto-scroll threshold.
  assert.strictEqual(isNearBottom(1000, 800, 100), true);  // 100 left
  assert.strictEqual(isNearBottom(1000, 780, 100), false); // 120 left
  assert.strictEqual(isNearBottom(100, 0, 100), true);     // fits, no scroll
  const msgs = [
    { id: 'm1', room: 'general', from: 'hello-nurse' },
    { id: 'm2', room: 'general', from: 'erin' },
    { id: 'm3', room: 'other', from: 'dr-useful' },
    { id: 'm4', room: 'general', from: 'dr-useful' },
    null,
    { id: 'm5', room: 'general', from: 'hello-nurse' },
  ];
  // After the baseline, this room only, own messages excluded.
  assert.strictEqual(newBelowCount(msgs, 'general', 'm1', 'erin'), 2);
  assert.strictEqual(newBelowCount(msgs, 'general', 'm5', 'erin'), 0);
  assert.strictEqual(newBelowCount(msgs, 'general', 'm2', 'dr-useful'), 1);
  // No baseline / baseline out of the loaded window: no overclaim.
  assert.strictEqual(newBelowCount(msgs, 'general', null, 'erin'), 0);
  assert.strictEqual(newBelowCount(msgs, 'general', 'gone', 'erin'), 0);
  assert.strictEqual(newBelowCount(null, 'general', 'm1', 'erin'), 0);
  assert.strictEqual(newBelowLabel(0), '');
  assert.strictEqual(newBelowLabel('junk'), '');
  assert.strictEqual(newBelowLabel(1), '\u2193 1 new message below');
  assert.strictEqual(newBelowLabel(3), '\u2193 3 new messages below');
  // Wiring: pill between messages and composer, hidden until
  // load() finds arrivals while scrolled up; click/scroll-to-
  // bottom/room-switch re-baseline; [hidden] beats the pill style.
  assert.ok(html.indexOf('id="messages"') < html.indexOf('id="new-below"') &&
            html.indexOf('id="new-below"') < html.indexOf('id="composer"'),
    'pill sits between messages and composer');
  assert.match(html, /<button id="new-below" class="new-below" type="button" hidden>/);
  assert.match(css, /\.new-below\[hidden\]\{display:none\}/);
  assert.match(js, /else updateNewBelow\(\);/);
  assert.match(js, /\$\('new-below'\)\.addEventListener\('click'/);
  assert.match(js, /\$\('messages'\)\.addEventListener\('scroll'/);
  const sw = js.split('function switchRoom(roomId) {')[1].split('\n}\n')[0];
  assert.match(sw, /markMessagesSeen\(\);/);
});

test('ui: double-submit cannot duplicate a human write (round AB)', async () => {
  const js = fs.readFileSync(path.join(__dirname, '..', 'ui.js'), 'utf8');
  const block = js.split('/* submit-guard:start */')[1]
    .split('/* submit-guard:end */')[0];
  const { createSubmitGuard } = new Function(
    block + '; return { createSubmitGuard };')();
  const guard = createSubmitGuard();
  let release, runs = 0;
  const first = guard.run(async () => {
    runs++;
    await new Promise(r => { release = r; });
  });
  assert.strictEqual(guard.busy(), true);
  // Second submit while in flight: refused, fn never runs.
  assert.strictEqual(await guard.run(async () => { runs++; }), false);
  assert.strictEqual(runs, 1);
  release();
  assert.strictEqual(await first, true);
  assert.strictEqual(guard.busy(), false);
  // A failed write frees the guard so retry works.
  await assert.rejects(guard.run(async () => { throw new Error('boom'); }));
  assert.strictEqual(guard.busy(), false);
  assert.strictEqual(await guard.run(async () => { runs++; }), true);
  assert.strictEqual(runs, 2);
  // Wiring: every human form + the gate go through guardedWrite;
  // refusal is visible (toast), never a silent queue.
  for (const form of ['task-form', 'room-form', 'standup-form',
                      'note-form', 'score-form']) {
    const at = js.indexOf(`$('${form}').addEventListener('submit'`);
    assert.ok(at >= 0, form + ' handler exists');
    // 1000: rounds AE-AH validate before the guard in the handler.
    assert.match(js.slice(at, at + 1000),
      /await guardedWrite\(ev\.target\.querySelector\('\[type="submit"\]'\)/,
      form + ' is guarded');
  }
  assert.match(js, /await guardedWrite\(\$\('send-btn'\)/);
  assert.match(js, /await guardedWrite\(\$\('gate-btn'\)/);
  assert.match(js, /toast\('Already sending\\u2026 one at a time\.'\)/);
});

test('ui: composer warns before the 10,000-char cap refuses (round AC)', () => {
  const js = fs.readFileSync(path.join(__dirname, '..', 'ui.js'), 'utf8');
  const html = fs.readFileSync(path.join(__dirname, '..', 'ui.html'), 'utf8');
  const css = fs.readFileSync(path.join(__dirname, '..', 'ui.css'), 'utf8');
  const block = js.split('/* composer-length:start */')[1]
    .split('/* composer-length:end */')[0];
  const { composerLength, MESSAGE_MAX } = new Function(
    block + '; return { composerLength, MESSAGE_MAX };')();
  assert.strictEqual(MESSAGE_MAX, 10000); // server cap, server.js /ui/messages
  // Quiet for ordinary messages; junk/empty never warns.
  assert.deepStrictEqual(composerLength('hello'),
    { count: 5, max: 10000, over: false, label: '' });
  assert.strictEqual(composerLength(null).label, '');
  assert.strictEqual(composerLength(42).count, 0);
  assert.strictEqual(composerLength('x'.repeat(8999)).label, '');
  // Count appears near the cap, trimmed like the submit handler.
  assert.strictEqual(composerLength('x'.repeat(9000)).label, '9,000 / 10,000');
  assert.strictEqual(composerLength('  ' + 'x'.repeat(9000) + '\n').count, 9000);
  assert.strictEqual(composerLength('x'.repeat(10000)).over, false);
  const over = composerLength('x'.repeat(10001));
  assert.strictEqual(over.over, true);
  assert.strictEqual(over.label, '10,001 / 10,000 \u2014 too long, trim 1 chars');
  // Wiring: count span in the composer row, hidden until needed,
  // over-limit styled + [hidden] wins; recount on input, room
  // switch and render (first-load restore / post clear); submit
  // refuses locally before the guard, draft kept; no maxlength
  // silently truncating a paste.
  assert.ok(html.indexOf('id="composer-note"') < html.indexOf('id="composer-count"') &&
            html.indexOf('id="composer-count"') < html.indexOf('id="send-btn"'),
    'count sits in the composer row, before Post');
  assert.match(html, /<span id="composer-count" class="composer-count" aria-live="polite" hidden>/);
  assert.ok(!/id="message-body"[^>]*maxlength/.test(html),
    'no maxlength truncating pastes silently');
  assert.match(css, /\.composer-count\.over\{color:var\(--danger\)/);
  assert.match(css, /\.composer-count\[hidden\]\{display:none\}/);
  assert.match(js, /stashCurrentDraft\(\); updateComposerCount\(\);/);
  const sw = js.split('function switchRoom(roomId) {')[1].split('\n}\n')[0];
  assert.match(sw, /updateComposerCount\(\);/);
  const render = js.split('function render() {')[1].split('\n}\n')[0];
  assert.match(render, /updateComposerCount\(\);/);
  const submit = js.split("$('composer').addEventListener('submit'")[1]
    .split('\n});')[0];
  assert.ok(submit.indexOf('composerLength(body)') <
            submit.indexOf('guardedWrite'),
    'over-limit refusal happens before any write starts');
  assert.match(submit, /Message too long/);
  assert.match(submit, /Draft kept\./);
});

test('ui: card + run actions share the one-write guard (round AD)', () => {
  const js = fs.readFileSync(path.join(__dirname, '..', 'ui.js'), 'utf8');
  // actionButton routes through guardedWrite; no hand-rolled
  // disable-only path survives for an SSE re-render to bypass.
  const fn = js.split('function actionButton(label, cls, fn) {')[1]
    .split('\n}\n')[0];
  assert.match(fn, /await guardedWrite\(b, async \(\) => \{/);
  assert.ok(!/b\.disabled = true/.test(fn),
    'guard owns disabling, not the button alone');
  assert.match(fn, /await fn\(\); await load\(true\);/);
  // All three card actions still ride actionButton (confirm()
  // inside fn, so a refused duplicate never prompts).
  for (const label of ['Revoke claim', 'Revoke lock', 'Approve session'])
    assert.match(js, new RegExp(`actionButton\\('${label}'`), label);
  // Run start/stop are short POSTs through the same guard; the
  // long run itself stays server-side one-at-a-time (409), the
  // guard is never held for the run's duration.
  assert.match(js, /startRun\(repo\.id, a\.name, b\)/);
  const start = js.split('async function startRun(repo, action, btn) {')[1]
    .split('\n}\n')[0];
  assert.match(start, /await guardedWrite\(btn, async \(\) => \{ try \{/);
  assert.match(start, /api\('\/ui\/run', \{ method: 'POST'/);
  const stop = js.split("$('run-stop').addEventListener('click'")[1]
    .split('\n});')[0];
  assert.match(stop, /await guardedWrite\(ev\.target, async \(\) => \{ try \{/);
  assert.match(stop, /api\('\/ui\/run\/stop', \{ method: 'POST'/);
});

test('ui: note/score forms refuse over-cap, never truncate (round AE)', () => {
  const js = fs.readFileSync(path.join(__dirname, '..', 'ui.js'), 'utf8');
  const html = fs.readFileSync(path.join(__dirname, '..', 'ui.html'), 'utf8');
  const block = js.split('/* form-length:start */')[1]
    .split('/* form-length:end */')[0];
  const { tooLongField } = new Function(block + '; return { tooLongField };')();
  // At cap passes, junk/empty passes, first over-cap field named.
  assert.strictEqual(tooLongField([
    { label: 'Note', value: 'x'.repeat(10000), max: 10000 }]), '');
  assert.strictEqual(tooLongField([{ label: 'Note', value: null, max: 5 }]), '');
  assert.strictEqual(tooLongField([
    { label: 'Note title', value: '  ' + 'x'.repeat(200) + ' ', max: 200, trim: true },
    { label: 'Note', value: 'x'.repeat(10001), max: 10000 }]),
    'Note too long \u2014 10,001 / 10,000 chars, trim 1. Form kept.');
  // Note body counts raw like the server; trimmed fields trim.
  assert.match(tooLongField([
    { label: 'Note', value: ' ' + 'x'.repeat(10000), max: 10000 }]), /Note too long/);
  assert.strictEqual(tooLongField([
    { label: "What's pushed", value: ' ' + 'x'.repeat(500) + ' ', max: 500, trim: true }]), '');
  // No maxlength anywhere: no paste silently truncated (round AC rule).
  assert.ok(!/maxlength/.test(html), 'no maxlength in ui.html');
  // Wiring: caps match server.js createNote/createScore, refusal
  // before the write guard in both handlers, form never reset.
  for (const [form, caps] of [['note-form', ['max: 200', 'max: 10000']],
                              ['score-form', ['max: 64', 'max: 500']]]) {
    const h = js.split(`$('${form}').addEventListener('submit'`)[1].split('\n});')[0];
    for (const cap of caps) assert.ok(h.includes(cap), form + ' ' + cap);
    assert.ok(h.indexOf('tooLongField') < h.indexOf('guardedWrite'),
      form + ' refuses before any write starts');
    assert.ok(h.indexOf('if (problem)') < h.indexOf('ev.target.reset()'),
      form + ' keeps the form on refusal');
  }
});

test('ui: slug/tag/sha fields refuse locally, server rules (round AF)', () => {
  const js = fs.readFileSync(path.join(__dirname, '..', 'ui.js'), 'utf8');
  const block = js.split('/* form-format:start */')[1]
    .split('/* form-format:end */')[0];
  const { slugProblem, tagsProblem, allowProblem, shaProblem } = new Function(
    block + '; return { slugProblem, tagsProblem, allowProblem, shaProblem };')();
  // laneOf parity: case/space forgiven, junk refused, empty named.
  assert.strictEqual(slugProblem('Lane', ' Tok-JS '), '');
  assert.match(slugProblem('Lane', ''), /^Lane required/);
  assert.match(slugProblem('Lane', 'tok js'), /must be a slug/);
  assert.match(slugProblem('Lane', '-tok'), /must be a slug/);
  assert.strictEqual(slugProblem('Project', 'x'.repeat(40), 40), '');
  assert.match(slugProblem('Project', 'x'.repeat(41), 40), /41 \/ 40/);
  // noteTags parity: dedupe before the 10 cap, slug + 40 each.
  assert.strictEqual(tagsProblem('Layout, pluto, layout'), '');
  assert.strictEqual(tagsProblem(''), '');
  assert.match(tagsProblem(Array.from({ length: 11 }, (_, i) => 't' + i).join(',')),
    /11 given, max 10/);
  assert.match(tagsProblem('ok, bad tag'), /Tag "bad tag"/);
  assert.match(tagsProblem('x'.repeat(41)), /max 40/);
  // Allow ids + pushedHead sha (empty sha is the nothing-pushed case).
  assert.strictEqual(allowProblem('hello-nurse, erin'), '');
  assert.match(allowProblem('erin, bad id'), /Allow id "bad id"/);
  assert.strictEqual(shaProblem(''), '');
  assert.strictEqual(shaProblem(' cf43F83 '), '');
  assert.match(shaProblem('not-a-sha!'), /commit sha/);
  assert.match(shaProblem('abc'), /commit sha/);
  // Wiring: every form validates before the write guard.
  const checks = {
    'task-form': "slugProblem('Lane'",
    'room-form': "slugProblem('Room id'",
    'note-form': 'tagsProblem(',
    'score-form': "slugProblem('Project', f.get('project'), 40)",
    'standup-form': 'Priorities required',
  };
  for (const [form, needle] of Object.entries(checks)) {
    const h = js.split(`$('${form}').addEventListener('submit'`)[1].split('\n});')[0];
    assert.ok(h.includes(needle), form + ' validates');
    assert.ok(h.indexOf(needle) < h.indexOf('guardedWrite'),
      form + ' refuses before any write starts');
  }
  const room = js.split("$('room-form').addEventListener('submit'")[1].split('\n});')[0];
  assert.ok(room.includes('allowProblem('), 'room allow ids validated');
  const score = js.split("$('score-form').addEventListener('submit'")[1].split('\n});')[0];
  assert.ok(score.indexOf('shaProblem(') < score.indexOf('guardedWrite'),
    'score sha refused before any write starts');
});

test('ui: required/percent/split/duplicate refuse locally (round AG)', async () => {
  const js = fs.readFileSync(path.join(__dirname, '..', 'ui.js'), 'utf8');
  const block = js.split('/* form-format:start */')[1]
    .split('/* form-format:end */')[0];
  const { requiredProblem, percentProblem, scoreSplitProblem,
          roomExistsProblem } = new Function(block +
    '; return { requiredProblem, percentProblem, scoreSplitProblem,' +
    ' roomExistsProblem };')();
  // Whitespace-only is empty (HTML required lets it through).
  assert.strictEqual(requiredProblem('Task title', ' ship it '), '');
  assert.match(requiredProblem('Task title', '   '), /^Task title required/);
  assert.match(requiredProblem('Note', ''), /^Note required/);
  assert.match(requiredProblem('Note', null), /^Note required/);
  // Percent mirrors createScore: integer 0-100, empty is not 0.
  for (const ok of ['0', '50', ' 100 ', '+7'])
    assert.strictEqual(percentProblem(ok), '', ok);
  for (const bad of ['', ' ', '-1', '101', '50.5', 'abc', '0x10'])
    assert.match(percentProblem(bad), /whole number 0/, JSON.stringify(bad));
  // Score split: at least one side non-blank (server rule).
  assert.strictEqual(scoreSplitProblem('pushed x', ''), '');
  assert.strictEqual(scoreSplitProblem(' ', 'local y'), '');
  assert.match(scoreSplitProblem(' ', ''), /that split is the point/);
  assert.match(scoreSplitProblem(null, null), /that split is the point/);
  // Duplicate room refuses from the list the client already
  // holds; case/space forgiven like laneOf, junk/absent pass
  // (slugProblem names junk first in the handler chain).
  const rooms = [{ id: 'general' }, { id: 'rustos' }];
  assert.match(roomExistsProblem(' General ', rooms), /already exists/);
  assert.strictEqual(roomExistsProblem('pluto', rooms), '');
  assert.strictEqual(roomExistsProblem('', rooms), '');
  assert.strictEqual(roomExistsProblem('general', null), '');
  assert.strictEqual(roomExistsProblem('general', [null, {}]), '');
  // Wiring: every check refuses before the write guard.
  const checks = {
    'task-form': "requiredProblem('Task title'",
    'room-form': 'roomExistsProblem(',
    'note-form': "requiredProblem('Note'",
    'score-form': 'percentProblem(',
  };
  for (const [form, needle] of Object.entries(checks)) {
    const h = js.split(`$('${form}').addEventListener('submit'`)[1].split('\n});')[0];
    assert.ok(h.includes(needle), form + ' validates');
    assert.ok(h.indexOf(needle) < h.indexOf('guardedWrite'),
      form + ' refuses before any write starts');
  }
  const score = js.split("$('score-form').addEventListener('submit'")[1].split('\n});')[0];
  assert.ok(score.indexOf('scoreSplitProblem(') < score.indexOf('guardedWrite'),
    'score split refused before any write starts');
  // Server parity: whitespace task title no longer creates a
  // blank board card; a real title still posts.
  const jar = await login('erin-tok');
  const s = await state(jar);
  let r = await post(jar, s.csrf, '/ui/tasks',
    { title: '   ', lane: 'agent-server' });
  assert.strictEqual(r.status, 400);
  r = await post(jar, s.csrf, '/ui/tasks',
    { title: 'Round AG title', lane: 'agent-server' });
  assert.strictEqual(r.status, 201);
});

test('ui: task/room/standup caps refuse, never truncate (round AH)', async () => {
  const js = fs.readFileSync(path.join(__dirname, '..', 'ui.js'), 'utf8');
  const block = js.split('/* form-format:start */')[1]
    .split('/* form-format:end */')[0];
  const { prioritiesProblem } = new Function(
    block + '; return { prioritiesProblem };')();
  // At cap passes; count and entry caps named with counts.
  assert.strictEqual(prioritiesProblem(
    Array.from({ length: 20 }, () => 'x'.repeat(500))), '');
  assert.strictEqual(prioritiesProblem(null), '');
  assert.match(prioritiesProblem(
    Array.from({ length: 21 }, (_, i) => 'p' + i)), /21 given, max 20/);
  assert.match(prioritiesProblem(['ok', ' ' + 'x'.repeat(501)]),
    /Priority too long \u2014 501 \/ 500/);
  // Wiring: caps match server.js, refusal before the guard.
  const wiring = {
    'task-form': ['max: 500', 'max: 10000'],
    'room-form': ['max: 200'],
    'standup-form': ['prioritiesProblem(priorities)'],
  };
  for (const [form, needles] of Object.entries(wiring)) {
    const h = js.split(`$('${form}').addEventListener('submit'`)[1].split('\n});')[0];
    for (const needle of needles) {
      assert.ok(h.includes(needle), form + ' ' + needle);
      assert.ok(h.indexOf(needle) < h.indexOf('guardedWrite'),
        form + ' refuses before any write starts');
    }
  }
  // Server parity: over-cap/non-string refused, at-cap and
  // blank-room-title fallback still work.
  const jar = await login('erin-tok');
  const s = await state(jar);
  const cases = [
    ['/ui/tasks', { title: 'x'.repeat(501), lane: 'agent-server' }, 400],
    ['/ui/tasks', { title: 'ok', lane: 'agent-server',
                    notes: 'x'.repeat(10001) }, 400],
    ['/ui/tasks', { title: 'ok', lane: 'agent-server', notes: {} }, 400],
    ['/ui/tasks', { title: 'x'.repeat(500), lane: 'agent-server',
                    notes: 'x'.repeat(10000) }, 201],
    ['/ui/rooms', { id: 'ah-long', title: 'x'.repeat(201), allow: [] }, 400],
    ['/ui/rooms', { id: 'ah-obj', title: {}, allow: [] }, 400],
    ['/ui/standup', { priorities:
      Array.from({ length: 21 }, (_, i) => 'p' + i) }, 400],
    ['/ui/standup', { priorities: ['x'.repeat(501)] }, 400],
    ['/ui/standup', { priorities: ['ok', '  '] }, 400],
    ['/ui/standup', { plan: '   ' }, 400],
    ['/ui/standup', { priorities: ['Round AH priority'] }, 201],
  ];
  for (const [route, body, want] of cases) {
    const r = await post(jar, s.csrf, route, body);
    assert.strictEqual(r.status, want, route + ' -> ' + want);
  }
  const r = await post(jar, s.csrf, '/ui/rooms',
    { id: 'ah-room', title: '   ', allow: ['erin'] });
  assert.strictEqual(r.status, 201);
  assert.strictEqual((await r.json()).title, 'ah-room',
    'blank room title falls back to the id');
});
