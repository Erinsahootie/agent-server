// Workers board (Erin 2026-12-22): who is doing what, derived only
// from state /ui/state already carries — no extra fetch or polling.
// Run: node --test tests/test_workers.js
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs'), path = require('path');

const js = fs.readFileSync(path.join(__dirname, '..', 'ui.js'), 'utf8');
const html = fs.readFileSync(path.join(__dirname, '..', 'ui.html'), 'utf8');
const css = fs.readFileSync(path.join(__dirname, '..', 'ui.css'), 'utf8');
const psrc = js.match(/\/\* presence-freshness:start \*\/([\s\S]*?)\/\* presence-freshness:end \*\//)[1];
const wsrc = js.match(/\/\* workers-board:start \*\/([\s\S]*?)\/\* workers-board:end \*\//)[1];
const { workerBoard, workersCountsLine, workerEventLabel } =
  eval('(function () {' + psrc + wsrc +
       '; return { workerBoard, workersCountsLine, workerEventLabel }; })()');

const t0 = Date.parse('2026-12-22T23:59:00Z');
const ago = ms => new Date(t0 - ms).toISOString();
const state = {
  roster: [
    { id: 'hello-nurse', name: 'Hootie', role: 'agent' },
    { id: 'dr-useful', name: 'Dr Useful', role: 'agent' },
    { id: 'erin', name: 'Erin', role: 'human' },
    { id: 'watcher', name: 'Watcher', role: 'spectator' },
  ],
  presence: { 'hello-nurse': ago(60e3), 'dr-useful': ago(3 * 3600e3), erin: ago(10 * 60e3) },
  tasks: [
    { id: 't1', title: 'tok-ui rounds', lane: 'tok-ui', status: 'claimed',
      claimedBy: 'hello-nurse', intent: 'smallest payoff first' },
    { id: 't2', title: 'queued thing', lane: 'pluto', status: 'open' },
    { id: 't3', title: 'done thing', lane: 'gist', status: 'done',
      completedBy: 'hello-nurse', completedAt: '2026-12-22T20:00:00Z' },
    { id: 't4', title: 'old done', lane: 'gist', status: 'done',
      completedBy: 'hello-nurse', completedAt: '2026-12-21T20:00:00Z' },
  ],
  locks: [{ lane: 'pluto-android', holder: 'dr-useful', intent: 'round 6 paint' }],
  audit: [
    { seq: 1, actor: 'hello-nurse', event: 'task_claimed', lane: 'tok-ui', at: ago(5 * 60e3) },
    { seq: 2, actor: 'dr-useful', event: 'lock_acquired', lane: 'pluto-android', at: ago(9 * 60e3) },
    { seq: 3, actor: 'hello-nurse', event: 'tokens_saved', lane: 'tok-tools', at: ago(2 * 60e3) },
  ],
  standup: {
    date: '2026-12-22',
    plans: [{ agent: 'hello-nurse', plan: 'tok-ui rounds' }],
    blockers: [{ from: 'dr-useful', blocker: 'black canvas' }],
  },
};

test('workers: working = live claim or lock, idle = seen recently, away = stale', () => {
  const { workers, counts } = workerBoard(state, t0);
  assert.deepStrictEqual(workers.map(w => w.id),
    ['dr-useful', 'hello-nurse', 'erin']); // spectator excluded, working first, then name
  const [dr, hootie, erin] = workers;
  assert.strictEqual(hootie.status, 'working');
  assert.strictEqual(hootie.claimed.length, 1);
  assert.strictEqual(hootie.doneToday, 1); // yesterday's done does not count
  assert.strictEqual(hootie.lastAudit.event, 'tokens_saved'); // latest, not first
  assert.strictEqual(hootie.plan, 'tok-ui rounds');
  assert.strictEqual(dr.status, 'working'); // lock held even though presence stale
  assert.deepStrictEqual(dr.blockers, ['black canvas']);
  assert.strictEqual(erin.status, 'idle');
  assert.deepStrictEqual(counts,
    { working: 2, idle: 1, away: 0, claimed: 1, open: 1, locks: 1, doneToday: 1 });
  assert.strictEqual(workersCountsLine(counts),
    '2 working · 1 idle · 0 away · 1 claimed · 1 open · 1 lock · 1 done today');
});

test('workers: empty/junk state is honest, never crashes', () => {
  assert.deepStrictEqual(workerBoard(null, t0).workers, []);
  assert.deepStrictEqual(workerBoard({}, t0).counts,
    { working: 0, idle: 0, away: 0, claimed: 0, open: 0, locks: 0, doneToday: 0 });
  const ghost = workerBoard({ presence: { ghost: 'junk' } }, t0).workers[0];
  assert.strictEqual(ghost.status, 'away');
  assert.strictEqual(workerEventLabel('push_reported'), 'reported a push');
  assert.strictEqual(workerEventLabel('some_new_event'), 'some new event');
});

test('workers: panel wired, textContent-only, no extra fetch', () => {
  assert.match(html, /data-panel="workers"/);
  assert.match(html, /data-tab="workers"/);
  assert.match(html, /id="workers-summary"/);
  assert.match(js, /renderWorkers\(\);/);
  assert.match(js, /workersSig/); // ticker rebuilds only on change
  assert.ok(!/\.innerHTML\s*=/.test(js), 'user text via textContent only');
  assert.match(css, /\.worker-card\.working/);
  assert.match(css, /repeat\(8,1fr\)/); // 8 mobile tabs incl. Workers
});

test('workers: activity checklist groups subagents, fresh step = working', () => {
  const st = { ...state,
    presence: { 'hello-nurse': ago(11 * 3600e3) },
    tasks: [], locks: [], audit: [],
    activity: [
      { actor: 'hello-nurse', worker: '', label: 'Started', status: 'started', at: ago(9 * 60e3) },
      { actor: 'hello-nurse', worker: '', label: 'Launched subagent to keep worker on tok-ui', status: 'done', at: ago(8 * 60e3) },
      { actor: 'hello-nurse', worker: 'SUBAGENT 01', label: 'Started keep worker on tok-ui rounds', status: 'done', at: ago(7 * 60e3) },
      { actor: 'hello-nurse', worker: 'SUBAGENT 01', label: 'Read tok.md topic file', status: 'done', at: ago(6 * 60e3) },
      { actor: 'hello-nurse', worker: 'SUBAGENT 01', label: 'Inspected tok-ui workspace', status: 'working', at: ago(30e3) },
      { actor: 'dr-useful', worker: '', label: 'old step', status: 'working', at: ago(60 * 60e3) },
    ] };
  const { workers } = workerBoard(st, t0);
  const hootie = workers.find(w => w.id === 'hello-nurse');
  assert.strictEqual(hootie.status, 'working'); // fresh step, no claim/lock, stale presence
  assert.deepStrictEqual(hootie.timeline.groups.map(g => g.worker), ['', 'SUBAGENT 01']);
  const sub = hootie.timeline.groups[1].items;
  assert.strictEqual(sub[sub.length - 1].label, 'Inspected tok-ui workspace');
  assert.strictEqual(sub[sub.length - 1].current, true);
  assert.strictEqual(sub[0].current, false);
  const dr = workers.find(w => w.id === 'dr-useful');
  assert.strictEqual(dr.timeline.active, false); // hour-old working step is not live
  assert.match(css, /\.worker-step\.current/);
  assert.match(js, /'activity'/); // SSE type wired
});
