'use strict';
/* Clubhouse UI client. All server/user text is inserted with textContent /
   createElement only — never innerHTML — so messages, task titles and audit
   details cannot inject markup into Erin's browser. */
const $ = id => document.getElementById(id);
let state = null;
let currentRoom = localStorage.getItem('clubhouse-room') || 'general';
let refreshTimer = null;
// Server-side notes search cache: {query, notes, total} | {query, error}
let notesSearch = null, notesSearchSeq = 0, notesSearchStale = false;
let notesSearchInFlight = null; // query of the fetch in flight, if any
// Same for audit receipts: {query, entries, total} | {query, error}
let auditSearch = null, auditSearchSeq = 0, auditSearchStale = false;
let auditSearchInFlight = null;

/* search-debounce:start */
// Search debounce (2026-12-22): typing renders the instant
// client-side preview on every keystroke, but the server search
// waits for a pause — one fetch for the settled query, not one
// per character. Chips, Enter and SSE/poll reloads are deliberate
// or external, so they fetch immediately. The per-panel seq guard
// still decides which response may land; scheduling a new query
// (or clearing) bumps it so a superseded response is dropped.
const SEARCH_DEBOUNCE_MS = 250;
function createSearchDebouncer(delayMs, run) {
  let timer = null, pendingKey = null;
  function clearPending() {
    if (timer != null) clearTimeout(timer);
    timer = null; pendingKey = null;
  }
  function fire() {
    const key = pendingKey;
    clearPending();
    if (key != null) run(key);
  }
  return {
    // Returns true when this call took over the pending search.
    // Re-scheduling the same key is a no-op (a re-render must not
    // push the fetch back forever); immediate runs now instead.
    schedule(key, immediate) {
      if (immediate) { clearPending(); run(key); return true; }
      if (pendingKey === key) return false;
      clearPending();
      pendingKey = key;
      timer = setTimeout(fire, delayMs);
      return true;
    },
    cancel() { const had = pendingKey != null; clearPending(); return had; },
    flush() { if (pendingKey == null) return false; fire(); return true; },
    pending() { return pendingKey; },
  };
}
/* search-debounce:end */
const notesSearchDebouncer = createSearchDebouncer(
  SEARCH_DEBOUNCE_MS, q => fetchNotesSearch(q));
const auditSearchDebouncer = createSearchDebouncer(
  SEARCH_DEBOUNCE_MS, q => fetchAuditSearch(q));

/* lock-countdown:start */
// Lock + task-claim expiry countdown (2026-12-22): the locks panel
// and board cards used to show the server's ttlRemaining snapshot,
// stale until the next SSE/poll reload (up to 15s). Now each card
// carries its expiresAt/claimExpiresAt and a 1s ticker rewrites
// only the countdown spans in place — no full re-render, so a
// revoke button (or its confirm) is never clobbered. Seconds
// always show, so the tick is visible at any TTL. Crossing to
// expired queues one reload: the server sweeps expired locks and
// claims on every request, so the lane/task visibly frees instead
// of sitting on "expired" until the next poll.
const LOCK_SOON_MS = 5 * 60 * 1000; // warn colour inside 5 minutes
function lockRemainingMs(expiresAt, nowMs) {
  const t = Date.parse(expiresAt || '');
  return Number.isNaN(t) ? null : t - nowMs;
}
function fmtLockCountdown(expiresAt, nowMs) {
  const ms = lockRemainingMs(expiresAt, nowMs);
  if (ms == null) return 'no expiry';
  if (ms <= 0) return 'expired';
  const s = Math.ceil(ms / 1000);
  const pad = n => String(n).padStart(2, '0');
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  if (h > 0) return `${h}h ${pad(m)}m ${pad(sec)}s left`;
  if (m > 0) return `${m}m ${pad(sec)}s left`;
  return `${sec}s left`;
}
function lockUrgency(expiresAt, nowMs) {
  const ms = lockRemainingMs(expiresAt, nowMs);
  if (ms == null) return 'none';
  if (ms <= 0) return 'expired';
  return ms <= LOCK_SOON_MS ? 'soon' : 'ok';
}
// Soonest expiry first — the lock about to free (or about to need a
// heartbeat) is the one you came to check. No-expiry locks sink.
function sortLocksByExpiry(locks) {
  const key = l => {
    const t = Date.parse((l && l.expiresAt) || '');
    return Number.isNaN(t) ? Infinity : t;
  };
  return [...(locks || [])].sort((a, b) =>
    key(a) - key(b) || String(a.lane).localeCompare(String(b.lane)));
}
// Board order: claimed first, soonest claim expiry first (the claim
// about to lapse or need a heartbeat leads; no-expiry sinks), then
// open, then done (newest first). Open keeps the server's priority
// order (round N, 2026-12-22): GET /tasks sorts urgent > high >
// normal > low, oldest first inside a priority, but the board used
// to re-sort open newest-first, so a fresh low task jumped ahead of
// an old urgent one. Mirror the server comparator exactly for open;
// a missing/unknown priority counts as normal, the creation default.
const TASK_PRIORITIES = ['low', 'normal', 'high', 'urgent']; // = server PRIORITIES
function taskPriorityRank(t) {
  const i = TASK_PRIORITIES.indexOf(t && t.priority);
  return i < 0 ? TASK_PRIORITIES.indexOf('normal') : i;
}
function sortTasksForBoard(tasks) {
  const order = { claimed: 0, open: 1, done: 2 };
  const expiry = t => {
    const v = Date.parse((t && t.claimExpiresAt) || '');
    return Number.isNaN(v) ? Infinity : v;
  };
  const byId = (a, b) => String(a.id || '').localeCompare(String(b.id || ''));
  return [...(tasks || [])].sort((a, b) => {
    const byStatus = (order[a.status] ?? 9) - (order[b.status] ?? 9);
    if (byStatus) return byStatus;
    if (a.status === 'claimed') {
      const ea = expiry(a), eb = expiry(b);
      if (ea !== eb) return ea - eb; // both Infinity falls through, no NaN
      return String(b.createdAt).localeCompare(String(a.createdAt)) || byId(a, b);
    }
    if (a.status === 'open')
      return taskPriorityRank(b) - taskPriorityRank(a) ||
        String(a.createdAt).localeCompare(String(b.createdAt)) || byId(a, b);
    return String(b.createdAt).localeCompare(String(a.createdAt)) || byId(a, b);
  });
}
// Board header summary (round M, 2026-12-22): claimed/open/done
// counts over ALL tasks (the card list caps at 40, the counts must
// not) plus the claimed task whose expiry lands soonest, so the
// header can tick that countdown without scanning the cards.
// Soonest = earliest parseable claimExpiresAt; no-expiry and junk
// claims never win it, ties break by lane then id for stability.
function boardSummary(tasks) {
  const s = { claimed: 0, open: 0, done: 0, soonest: null };
  let soonestMs = Infinity;
  for (const t of tasks || []) {
    if (t && Object.hasOwn(s, t.status) && t.status !== 'soonest') s[t.status]++;
    if (!t || t.status !== 'claimed') continue;
    const v = Date.parse(t.claimExpiresAt || '');
    if (Number.isNaN(v)) continue;
    if (v < soonestMs || (v === soonestMs && s.soonest &&
        (String(t.lane).localeCompare(String(s.soonest.lane)) ||
         String(t.id || '').localeCompare(String(s.soonest.id || ''))) < 0)) {
      soonestMs = v; s.soonest = t;
    }
  }
  return s;
}
function boardCountsLine(s) {
  return `${s.claimed} claimed · ${s.open} open · ${s.done} done`;
}
/* lock-countdown:end */

/* presence-freshness:start */
// Presence freshness (2026-12-22): the header used to list absolute
// last-seen times in storage order — "Dec 22, 9:57 AM" says nothing
// at a glance. Now most-recent first with a relative age and a
// freshness class (fresh <5m, recent <1h, stale after), ticked by
// the same 1s ticker; the absolute time stays in the tooltip.
// Display only — presence data and routes are untouched.
const PRESENCE_FRESH_MS = 5 * 60 * 1000;
const PRESENCE_RECENT_MS = 60 * 60 * 1000;
function presenceAgeMs(at, nowMs) {
  const t = Date.parse(at || '');
  return Number.isNaN(t) ? null : nowMs - t;
}
function fmtAgo(at, nowMs) {
  const ms = presenceAgeMs(at, nowMs);
  if (ms == null) return 'unknown';
  if (ms < 45 * 1000) return 'just now'; // clock skew lands here too
  const m = Math.floor(ms / 60000);
  if (m < 60) return `${Math.max(m, 1)}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return m % 60 ? `${h}h ${m % 60}m ago` : `${h}h ago`;
  const d = Math.floor(h / 24);
  return h % 24 ? `${d}d ${h % 24}h ago` : `${d}d ago`;
}
function presenceFreshness(at, nowMs) {
  const ms = presenceAgeMs(at, nowMs);
  if (ms == null) return 'unknown';
  if (ms < PRESENCE_FRESH_MS) return 'fresh';
  return ms < PRESENCE_RECENT_MS ? 'recent' : 'stale';
}
// Most recent first; unparseable times sink, ties by id so the
// header order is stable between ticks.
function sortPresence(presence) {
  const key = at => {
    const t = Date.parse(at || '');
    return Number.isNaN(t) ? -Infinity : t;
  };
  return Object.entries(presence || {})
    .map(([id, at]) => ({ id, at }))
    .sort((a, b) => key(b.at) - key(a.at) || String(a.id).localeCompare(String(b.id)));
}
/* presence-freshness:end */
/* workers-board:start */
// Workers board (Erin 2026-12-22): who is doing what, at a glance,
// derived ONLY from state the page already loaded (roster, presence,
// task claims, lane locks, last audit receipts, today's standup) —
// no extra fetch, no polling, no log streaming, so it costs no
// tokens. Honest labels: "working" means a live claim or lock is
// held, not that a model is thinking this second; presence alone
// is "idle" (seen <1h) or "away". Spectators are not workers.
// Activity checklist (Erin 2026-12-23): tiny heartbeat steps
// (POST /activity, one per step, no streaming/logs) merge with
// audit receipts into a per-worker checklist, grouped by worker
// label (e.g. SUBAGENT 01). A fresh started/working step counts
// as working even without a claim/lock — that was the "away
// while a subagent runs" hole.
const WORKER_EVENT_LABELS = {
  task_claimed: 'claimed a task', task_completed: 'completed a task',
  task_created: 'fed the board', claim_released: 'released a claim',
  claim_revoked: 'had a claim revoked', claim_expired: 'claim expired',
  lock_acquired: 'took a lane lock', lock_renewed: 'renewed a lock',
  lock_released: 'released a lock', lock_revoked: 'had a lock revoked',
  lock_expired: 'lock expired', push_reported: 'reported a push',
  tokens_saved: 'reported tokens saved', note_added: 'added a note',
  score_updated: 'updated a score', run_started: 'started a box run',
  run_finished: 'box run finished', run_failed: 'box run failed',
  run_stopped: 'stopped a box run', run_timeout: 'box run timed out',
  run_interrupted: 'box run interrupted', gate_opened: 'opened the gate',
  gate_paused: 'paused the gate', room_created: 'created a room',
  session_created: 'created a game session',
  session_approved: 'approved a game session',
};
function workerEventLabel(event) {
  return WORKER_EVENT_LABELS[event] ||
    String(event || 'did something').replace(/_/g, ' ');
}
function workerTimeline(st, actor, nowMs) {
  const items = [];
  for (const e of (st && st.activity) || [])
    if (e && e.actor === actor && e.label)
      items.push({ at: e.at || '', worker: e.worker || '', label: e.label,
                   status: e.status || 'working', lane: e.lane || null, kind: 'activity' });
  for (const e of (st && st.audit) || [])
    if (e && e.actor === actor)
      items.push({ at: e.at || '', worker: '', kind: 'audit', lane: e.lane || null,
                   label: workerEventLabel(e.event) + (e.lane ? ` (${e.lane})` : ''),
                   status: /completed|reported|finished/.test(e.event || '') ? 'done' : 'working' });
  items.sort((a, b) => String(a.at).localeCompare(String(b.at)));
  // Checklist view: newest 8 steps, grouped by worker label in
  // first-seen order; only the newest step overall can be current.
  const tail = items.slice(-8);
  const groups = [], byWorker = new Map();
  tail.forEach((item, i) => {
    const key = item.worker || '';
    if (!byWorker.has(key)) { const g = { worker: key, items: [] };
      byWorker.set(key, g); groups.push(g); }
    byWorker.get(key).items.push({ ...item, current: i === tail.length - 1 &&
      (item.status === 'working' || item.status === 'started') &&
      nowMs - Date.parse(item.at || 0) < 15 * 60e3 });
  });
  const last = items[items.length - 1] || null;
  const active = !!last && (last.status === 'working' || last.status === 'started') &&
    nowMs - Date.parse(last.at || 0) < 15 * 60e3;
  return { groups, last, active };
}
function workerBoard(st, nowMs) {
  const roster = ((st && st.roster) || [])
    .filter(p => p && p.id && p.role !== 'spectator');
  const people = roster.length ? roster
    : Object.keys((st && st.presence) || {}).map(id => ({ id, name: id, role: 'agent' }));
  const tasks = (st && st.tasks) || [], locks = (st && st.locks) || [];
  const audit = (st && st.audit) || [], presence = (st && st.presence) || {};
  const standup = (st && st.standup) || {};
  const today = standup.date || new Date(nowMs).toISOString().slice(0, 10);
  const workers = people.map(p => {
    const claimed = tasks.filter(t => t && t.status === 'claimed' && t.claimedBy === p.id);
    const held = locks.filter(l => l && l.holder === p.id);
    const fresh = presenceFreshness(presence[p.id], nowMs);
    const timeline = workerTimeline(st, p.id, nowMs);
    const status = (claimed.length || held.length || timeline.active) ? 'working'
      : (fresh === 'fresh' || fresh === 'recent') ? 'idle' : 'away';
    let lastAudit = null;
    for (let i = audit.length - 1; i >= 0; i--)
      if (audit[i] && audit[i].actor === p.id) { lastAudit = audit[i]; break; }
    const plan = (standup.plans || []).find(x => x && x.agent === p.id) || null;
    return {
      id: p.id, name: p.name || p.id, role: p.role || 'agent', status,
      lastSeen: presence[p.id] || null, claimed, locks: held,
      doneToday: tasks.filter(t => t && t.status === 'done' &&
        t.completedBy === p.id &&
        String(t.completedAt || '').startsWith(today)).length,
      lastAudit, timeline, plan: plan ? (plan.plan || '') : '',
      blockers: (standup.blockers || [])
        .filter(b => b && b.from === p.id).map(b => b.blocker),
    };
  });
  const rank = { working: 0, idle: 1, away: 2 };
  workers.sort((a, b) => rank[a.status] - rank[b.status] ||
    (a.role === 'agent' ? 0 : 1) - (b.role === 'agent' ? 0 : 1) ||
    String(a.name).localeCompare(String(b.name)));
  const counts = {
    working: workers.filter(w => w.status === 'working').length,
    idle: workers.filter(w => w.status === 'idle').length,
    away: workers.filter(w => w.status === 'away').length,
    claimed: tasks.filter(t => t && t.status === 'claimed').length,
    open: tasks.filter(t => t && t.status === 'open').length,
    locks: locks.length,
    doneToday: workers.reduce((n, w) => n + w.doneToday, 0),
  };
  return { workers, counts };
}
function workersCountsLine(c) {
  return `${c.working} working · ${c.idle} idle · ${c.away} away · ` +
    `${c.claimed} claimed · ${c.open} open · ${c.locks} lock${c.locks === 1 ? '' : 's'} · ` +
    `${c.doneToday} done today`;
}
/* workers-board:end */


/* standup-readability:start */
// Standup readability (2026-12-22): counts up front, blockers
// before pushes, specific empty text instead of a bare dash, and
// exact-duplicate lines (a reposted priority) shown once. Display
// only — the summary API and stored entries are untouched.
function dedupeStandupLines(lines) {
  const seen = new Set(), out = [];
  for (const line of lines || []) {
    const text = String(line == null ? '' : line).trim();
    if (!text || seen.has(text)) continue;
    seen.add(text); out.push(text);
  }
  return out;
}
function standupCountsLine(s) {
  const n = (v, one, many) => `${v} ${v === 1 ? one : many}`;
  const parts = [
    n((s.priorities || []).length, 'priority', 'priorities'),
    n((s.plans || []).length, 'plan', 'plans'),
    n((s.intendedPushes || []).length, 'intended push', 'intended pushes'),
    n((s.blockers || []).length, 'blocker', 'blockers'),
  ];
  const total = (s.priorities || []).length + (s.plans || []).length +
    (s.intendedPushes || []).length + (s.blockers || []).length;
  return total ? parts.join(' · ') : 'Nothing posted yet today.';
}
// '2026-12-22' -> 'Tue, Dec 22, 2026'. Parsed as UTC so the date
// never shifts a day in a western timezone; junk passes through.
function friendlyStandupDate(isoDate) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(isoDate || ''));
  if (!m) return String(isoDate || '');
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  return Number.isNaN(d.getTime()) ? String(isoDate)
    : d.toLocaleDateString('en-US',
        { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
}
/* standup-readability:end */

/* room-activity:start */
// Rooms unread/latest (round O, 2026-12-22): each room button used
// to say only "#id · N shown" — no hint which room moved. Now it
// carries the latest message (who, ago, snippet) and a "N new"
// badge counting loaded messages after this browser last viewed
// the room (localStorage seen-map; own messages never count).
// Honest scope: /ui/state loads the latest 300 messages, so "new"
// counts within those, and a room with no seen entry yet is
// baselined to its current latest instead of flagging history.
// Display only — no server state, room order unchanged.
function latestSnippet(body, max) {
  const text = String(body == null ? '' : body).replace(/\s+/g, ' ').trim();
  const cap = max || 64;
  return text.length > cap ? text.slice(0, cap - 1).trimEnd() + '…' : text;
}
function roomActivity(rooms, messages, seen, meId) {
  const byRoom = {};
  for (const room of rooms || [])
    byRoom[room.id] = { shown: 0, unread: null, latest: null };
  const seenMs = {};
  for (const [id, at] of Object.entries(seen || {})) {
    const t = Date.parse(at || '');
    if (!Number.isNaN(t)) seenMs[id] = t;
  }
  let totalUnread = 0;
  for (const m of messages || []) {
    const a = m && byRoom[m.room];
    if (!a) continue;
    a.shown++;
    const t = Date.parse(m.at || '');
    if (!a.latest || (!Number.isNaN(t) &&
        t >= (Date.parse(a.latest.at || '') || -Infinity)))
      a.latest = m;
    if (m.room in seenMs && !Number.isNaN(t) && t > seenMs[m.room] &&
        m.from !== meId) {
      a.unread = (a.unread || 0) + 1;
      totalUnread++;
    }
  }
  // unread stays null for a room with no seen entry (unbaselined).
  return { byRoom, totalUnread };
}
function roomsUnreadLine(total) {
  return total > 0 ? `${total} new` : '';
}
/* room-activity:end */

/* games-panel:start */
// Games panel clarity (round P, 2026-12-22): sessions used to list
// newest-first with the raw status ("pending_approval"), so the
// one needing a human could sit below approved games. Now
// awaiting-approval leads, statuses read in plain words, and a
// summary line counts all sessions (the card list caps at 20);
// round W moved it beside the subhead, empty state included.
// Display only — approval flow and routes untouched.
function sessionStatusLabel(status) {
  if (status === 'pending_approval') return 'awaiting approval';
  if (status === 'approved') return 'approved · playable';
  return String(status || 'unknown');
}
function sortSessionsForPanel(sessions) {
  const rank = s => (s && s.status === 'pending_approval' ? 0 : 1);
  return [...(sessions || [])].sort((a, b) =>
    rank(a) - rank(b) ||
    String(b.createdAt || '').localeCompare(String(a.createdAt || '')) ||
    String(a.id || '').localeCompare(String(b.id || '')));
}
function sessionsSummaryLine(sessions, shown) {
  const all = (sessions || []).filter(Boolean);
  // Round W: the line now lives beside the Game sessions subhead
  // (locks round U pattern), so empty says so instead of vanishing.
  if (!all.length) return 'no sessions yet';
  const awaiting = all.filter(s => s && s.status === 'pending_approval').length;
  const approved = all.filter(s => s && s.status === 'approved').length;
  const parts = [`${all.length} session${all.length === 1 ? '' : 's'}`,
    `${awaiting} awaiting approval`, `${approved} approved`];
  if (shown != null && shown < all.length)
    parts.push(`showing ${shown} of ${all.length}`);
  return parts.join(' · ');
}
/* games-panel:end */

/* tab-badges:start */
// Mobile tab attention badges (round X, 2026-12-22): on a narrow
// screen only one panel shows, so unread room messages and game
// sessions awaiting a human were invisible until you tapped the
// right tab. The Rooms tab now badges the unread total (round O
// count, current room excluded) and Today badges sessions
// awaiting approval (round P) — the two things that want a human.
// Zero hides the badge; the aria-label always carries the full
// count even when the pill caps at 99+. Display only.
function tabBadgeText(count) {
  const n = Math.floor(Number(count) || 0);
  if (n <= 0) return '';
  return n > 99 ? '99+' : String(n);
}
function tabBadgeAria(base, count, one, many) {
  const n = Math.floor(Number(count) || 0);
  return n > 0 ? `${base}, ${n} ${n === 1 ? one : many}` : base;
}
function awaitingApprovalCount(sessions) {
  return (sessions || []).filter(s => s && s.status === 'pending_approval').length;
}
// Board tab badge (round Y, 2026-12-22): round X badged the two
// things wanting a human; an open urgent/high task is the third —
// fed to the board but unclaimed, it hid off-tab on narrow
// screens. Claimed urgent work is already owned (board head
// counts it), normal/low open work is queue, not alarm: neither
// badges. Display only.
function openUrgentTaskCount(tasks) {
  return (tasks || []).filter(t => t && t.status === 'open' &&
    (t.priority === 'urgent' || t.priority === 'high')).length;
}
// Scores tab badge (round Z, 2026-12-22): stale cards (>48h, the
// server's stale flag) already nudge in the panel head, but on a
// narrow screen that head hides off-tab. Badge the same count
// the head shows — server staleProjects when present, else count
// the flags — so tab and head can never disagree. Run/Notes/
// Receipts stay unbadged: nothing there wants a human, and a
// badge on everything is a badge on nothing. Display only.
function staleScoreCount(scores) {
  const projects = (scores && scores.projects) || [];
  if (scores && scores.staleProjects != null)
    return Math.max(0, Math.floor(Number(scores.staleProjects) || 0));
  return projects.filter(p => p && p.stale).length;
}
/* tab-badges:end */
function setTabBadge(tab, count, base, one, many) {
  const btn = document.querySelector(`.mobile-tabs [data-tab="${tab}"]`);
  if (!btn) return;
  const badge = btn.querySelector('.tab-badge');
  if (badge) {
    badge.textContent = tabBadgeText(count);
    badge.hidden = !badge.textContent;
  }
  btn.setAttribute('aria-label', tabBadgeAria(base, count, one, many));
}

/* new-below:start */
// New-messages-below pill (round AA, 2026-12-22): load() keeps
// your scroll position when you are reading history (not near the
// bottom), but arrivals in the room on screen then landed
// silently below the fold — a silent nothing. Now they count
// against the last message seen at the bottom and a pill offers
// the jump; scrolling to the bottom (or tapping it) re-baselines.
// Own messages never count. Honest scope: if the baseline fell
// out of the loaded latest-300 the count is unknown, so no pill
// rather than an overclaim. Display only.
function isNearBottom(scrollHeight, scrollTop, clientHeight) {
  return scrollHeight - scrollTop - clientHeight < 120;
}
function newBelowCount(messages, room, afterId, meId) {
  if (!afterId) return 0;
  let past = false, n = 0;
  for (const m of messages || []) {
    if (!m || m.room !== room) continue;
    if (past && m.from !== meId) n++;
    if (m.id === afterId) past = true;
  }
  return past ? n : 0;
}
function newBelowLabel(count) {
  const n = Math.floor(Number(count) || 0);
  return n > 0 ? `\u2193 ${n} new message${n === 1 ? '' : 's'} below` : '';
}
/* new-below:end */
let msgBaselineId = null, msgBaselineRoom = null;
function latestRoomMessageId() {
  const msgs = (state && state.messages) || [];
  for (let i = msgs.length - 1; i >= 0; i--)
    if (msgs[i] && msgs[i].room === currentRoom) return msgs[i].id;
  return null;
}
function markMessagesSeen() {
  msgBaselineRoom = currentRoom;
  msgBaselineId = latestRoomMessageId();
  const pill = $('new-below');
  if (pill) { pill.hidden = true; pill.textContent = ''; }
}
function updateNewBelow() {
  const pill = $('new-below');
  if (!pill || !state) return;
  if (msgBaselineRoom !== currentRoom) { markMessagesSeen(); return; }
  const label = newBelowLabel(
    newBelowCount(state.messages, currentRoom, msgBaselineId, state.me.id));
  pill.textContent = label;
  pill.hidden = !label;
  if (label) pill.setAttribute('aria-label', label + ' — jump to latest');
}

/* submit-guard:start */
// Double-submit guard (round AB, 2026-12-22): nothing stopped a
// double-tap on Post / Feed the board / Add note from sending
// twice — and notes/messages are append-only, so the duplicate
// could not be taken back. One human write at a time now: a
// second submit while one is in flight is refused visibly
// (toast + the button stays disabled until the first lands),
// never silently queued. A failed write frees the guard, so
// retrying after an error still works.
function createSubmitGuard() {
  let busy = false;
  return {
    busy: () => busy,
    // Resolves true if fn ran, false if refused as a duplicate.
    async run(fn) {
      if (busy) return false;
      busy = true;
      try { await fn(); return true; }
      finally { busy = false; }
    },
  };
}
/* submit-guard:end */
const humanWriteGuard = createSubmitGuard();
async function guardedWrite(btn, fn) {
  const ran = await humanWriteGuard.run(async () => {
    const wasDisabled = !!(btn && btn.disabled);
    if (btn) btn.disabled = true;
    try { await fn(); }
    finally { if (btn) btn.disabled = wasDisabled; }
  });
  if (!ran) toast('Already sending\u2026 one at a time.');
  return ran;
}

/* panel-summaries:start */
// Audit/notes panel summary parity (round Q, 2026-12-22): board,
// sessions, rooms and scores all carry a live head summary; notes
// and receipts only had static "append-only" text, so totals and
// latest activity meant scanning cards / the count line under the
// search box. Now both heads summarise the WHOLE panel (server
// total, not the search matches — the count line below search
// still describes matches) plus the latest entry, and say plainly
// when only the latest slice is loaded. Display only.
function notesSummaryLine(notes, total, nameOfFn) {
  const loaded = notes || [];
  const n = total != null ? total : loaded.length;
  if (!n) return 'no notes yet';
  const parts = [`${n} note${n === 1 ? '' : 's'}`];
  if (n > loaded.length) parts.push(`latest ${loaded.length} loaded`);
  else {
    const authors = new Set(loaded.map(x => x && x.author).filter(Boolean));
    if (authors.size) parts.push(`${authors.size} author${authors.size === 1 ? '' : 's'}`);
  }
  const latest = loaded[0]; // state.notes is newest-first
  if (latest && latest.author)
    parts.push(`latest by ${nameOfFn ? nameOfFn(latest.author) : latest.author}`);
  return parts.join(' \u00b7 ');
}
function auditSummaryLine(entries, total) {
  const loaded = entries || [];
  const n = total != null ? total : loaded.length;
  if (!n) return 'no receipts yet';
  const parts = [`${n} receipt${n === 1 ? '' : 's'}`];
  if (n > loaded.length) parts.push(`latest ${loaded.length} loaded`);
  const latest = loaded[0]; // renderAudit passes newest-first
  if (latest) parts.push(`latest #${latest.seq} ${latest.event || ''}`.trimEnd());
  return parts.join(' \u00b7 ');
}
// Completion/tokens head summaries (round S, 2026-12-22): the last
// two static heads ("current scope...", "tok tools") join round Q.
// No cross-project average — percents are per-current-scope, an
// average would dress unlike scopes as one number. Latest update
// is the newest non-baseline card; stale keeps its own head span.
function scoresSummaryLine(scores) {
  const projects = (scores && scores.projects) || [];
  if (!projects.length) return 'no projects yet';
  const parts = [`${projects.length} project${projects.length === 1 ? '' : 's'}`];
  const updates = scores.totalUpdates != null ? scores.totalUpdates
    : projects.reduce((n, p) => n + ((p && p.updates) || 0), 0);
  if (!updates) parts.push('baseline only');
  else {
    parts.push(`${updates} update${updates === 1 ? '' : 's'}`);
    const latest = projects.filter(p => p && !p.baseline)
      .sort((a, b) => String(b.at || '').localeCompare(String(a.at || '')))[0];
    if (latest) parts.push(`latest ${latest.name || latest.project}`);
  }
  return parts.join(' \u00b7 ');
}
function savingsSummaryLine(w) {
  const reports = (w && w.reports) || 0;
  if (!reports) return 'no reports yet';
  const parts = [`${reports} report${reports === 1 ? '' : 's'}`];
  const tools = ((w && w.byTool) || []).length;
  if (tools) parts.push(`${tools} tool${tools === 1 ? '' : 's'}`);
  const latest = ((w && w.recent) || [])[0]; // server: newest first
  if (latest && latest.tool) parts.push(`latest ${latest.tool}`);
  return parts.join(' \u00b7 ');
}
// Lane-locks summary (round U, 2026-12-22): the one sub-panel
// without a summary — "who holds what, and what frees first"
// meant scanning every card. Same shape as the board head
// (round M): counts over ALL locks plus the soonest expiry,
// which renderLocks appends as a live countdown span. Soonest =
// earliest parseable expiresAt (an expired-but-unswept lock wins,
// honestly); no-expiry/junk never wins it, ties break by lane.
function locksSummary(locks) {
  const all = (locks || []).filter(Boolean);
  let soonest = null, soonestMs = Infinity;
  for (const l of all) {
    const v = Date.parse(l.expiresAt || '');
    if (Number.isNaN(v)) continue;
    if (v < soonestMs || (v === soonestMs && soonest &&
        String(l.lane).localeCompare(String(soonest.lane)) < 0)) {
      soonestMs = v; soonest = l;
    }
  }
  return { count: all.length,
    holders: new Set(all.map(l => l.holder).filter(Boolean)).size,
    soonest };
}
function locksSummaryLine(s) {
  if (!s || !s.count) return 'no locks held';
  const parts = [`${s.count} lock${s.count === 1 ? '' : 's'}`];
  if (s.holders) parts.push(`${s.holders} holder${s.holders === 1 ? '' : 's'}`);
  if (!s.soonest) parts.push('no expiry set');
  return parts.join(' \u00b7 ');
}
/* panel-summaries:end */

/* composer-drafts:start */
// Per-room composer drafts (round T, 2026-12-22): typed text used
// to follow you into whichever room you clicked next (one Post
// away from the wrong room) and died on reload. Now each room
// keeps its own draft in this browser only: saved on every
// keystroke, restored on room switch and first load, cleared only
// by a successful post to that room. Nothing is sent anywhere.
function parseDrafts(raw) {
  try {
    const v = typeof raw === 'string' ? JSON.parse(raw || '{}') : raw;
    if (!v || typeof v !== 'object' || Array.isArray(v)) return {};
    const out = {};
    for (const [room, text] of Object.entries(v))
      if (typeof text === 'string' && text.trim()) out[room] = text;
    return out;
  } catch { return {}; }
}
function withDraft(drafts, room, text) {
  const out = { ...parseDrafts(drafts) };
  if (!room) return out;
  if (typeof text === 'string' && text.trim()) out[room] = text;
  else delete out[room];
  return out;
}
function draftFor(drafts, room) {
  return parseDrafts(drafts)[room] || '';
}
function pruneDrafts(drafts, roomIds) {
  const keep = new Set(roomIds || []);
  const out = {};
  for (const [room, text] of Object.entries(parseDrafts(drafts)))
    if (keep.has(room)) out[room] = text;
  return out;
}
// Draft visibility (round V, 2026-12-22): round T drafts were
// invisible until you re-entered the room — easy to forget unsent
// text sitting in another room. Room buttons now carry a "draft"
// chip wherever this browser holds one. Display only; the chip
// reads the same browser-local map, nothing new is stored/sent.
function hasDraft(drafts, room) {
  return !!draftFor(drafts, room);
}
/* composer-drafts:end */

/* composer-length:start */
// Composer length (round AC, 2026-12-22): the server caps a
// message at 10,000 chars, but the composer said nothing until
// Post came back with a 400 toast — a pasted log looked fine
// right up to the refusal. Now the count appears from 9,000
// chars (quiet below that), turns into a plain too-long warning
// past the cap, and Post refuses locally with the draft kept.
// Counted trimmed, exactly what the submit handler sends; no
// maxlength attribute, so a paste is never silently truncated.
const MESSAGE_MAX = 10000;
function composerLength(text) {
  const count = typeof text === 'string' ? text.trim().length : 0;
  const over = count > MESSAGE_MAX;
  const label = count < 9000 ? ''
    : `${count.toLocaleString('en-US')} / 10,000` +
      (over ? ` \u2014 too long, trim ${(count - MESSAGE_MAX).toLocaleString('en-US')} chars` : '');
  return { count, max: MESSAGE_MAX, over, label };
}
/* composer-length:end */

/* form-length:start */
// Form length (round AE, 2026-12-22): round AC fixed the
// composer, but the note/score forms still carried maxlength
// attributes — a pasted note over 10,000 chars was silently
// truncated and posted short, no warning, tail gone. Now no
// form truncates: fields are checked against the server caps
// (createNote title 200/body 10,000; createScore pushedHead
// 64, pushed/local 500) before the write guard, refused with
// the counts, form kept exactly as typed. `trim` mirrors how
// the server counts each field (note body is raw length).
function tooLongField(fields) {
  for (const f of fields) {
    const v = typeof f.value === 'string' ? f.value : '';
    const count = (f.trim ? v.trim() : v).length;
    if (count > f.max)
      return `${f.label} too long \u2014 ${count.toLocaleString('en-US')} / ` +
        `${f.max.toLocaleString('en-US')} chars, trim ` +
        `${(count - f.max).toLocaleString('en-US')}. Form kept.`;
  }
  return '';
}
/* form-length:end */

/* form-format:start */
// Form format (round AF, 2026-12-22): slug/tag/sha fields
// only failed after a round-trip 400 toast (task lane and
// note tags had no pattern at all; score project pattern
// allowed >40 chars the server refuses). These mirror the
// server rules exactly (laneOf, noteTags, createScore) and
// refuse locally before the write guard, form kept. Case is
// fine where the server lowercases (lane/room/project/tags).
const SLUG_RE = /^[a-z0-9][a-z0-9-_]*$/;
function slugProblem(label, value, max) {
  const v = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (!v) return `${label} required (e.g. pluto, tok-js). Form kept.`;
  if (!SLUG_RE.test(v))
    return `${label} must be a slug \u2014 letters, digits, - and _, ` +
      `starting with a letter or digit. Form kept.`;
  if (max && v.length > max)
    return `${label} too long \u2014 ${v.length} / ${max} chars. Form kept.`;
  return '';
}
function tagsProblem(value) {
  const tags = [...new Set(String(value || '').split(',')
    .map(t => t.trim().toLowerCase()).filter(Boolean))];
  if (tags.length > 10)
    return `Tags: ${tags.length} given, max 10. Form kept.`;
  const bad = tags.find(t => !SLUG_RE.test(t) || t.length > 40);
  return bad ? `Tag "${bad}" must be a slug, max 40 chars. Form kept.` : '';
}
function allowProblem(value) {
  const ids = String(value || '').split(',')
    .map(t => t.trim().toLowerCase()).filter(Boolean);
  const bad = ids.find(t => !SLUG_RE.test(t));
  return bad ? `Allow id "${bad}" is not a valid id slug. Form kept.` : '';
}
function shaProblem(value) {
  const v = typeof value === 'string' ? value.trim() : '';
  return !v || /^[0-9a-f]{4,64}$/i.test(v) ? ''
    : 'Pushed head must be a commit sha (or empty if nothing pushed). Form kept.';
}
// Required/percent/split/duplicate (round AG, 2026-12-22):
// `required` passes whitespace-only text, so a blank task
// title/note body and a score with neither pushed nor local
// (or a percent the number input let through) only failed
// after a round-trip 400 — and a whitespace task title even
// created a blank board card server-side. A room id that
// already exists likewise 409'd after the round trip even
// though the client already holds the room list. All refuse
// locally now, mirroring createTask/createNote/createScore
// and the /ui/rooms 409, form kept exactly as typed.
function requiredProblem(label, value) {
  return typeof value === 'string' && value.trim() ? ''
    : `${label} required. Form kept.`;
}
function percentProblem(value) {
  const v = typeof value === 'string' ? value.trim() : '';
  return /^[+-]?\d+$/.test(v) && +v >= 0 && +v <= 100 ? ''
    : 'Percent must be a whole number 0\u2013100. Form kept.';
}
function scoreSplitProblem(pushed, local) {
  const has = v => typeof v === 'string' && v.trim();
  return has(pushed) || has(local) ? ''
    : "Say what's pushed and/or what's only local \u2014 that split is the point. Form kept.";
}
function roomExistsProblem(value, rooms) {
  const v = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return v && (rooms || []).some(r => r && r.id === v)
    ? `Room "${v}" already exists. Form kept.` : '';
}
// Standup list caps (round AH, 2026-12-22): mirrors
// standupListProblem in server.js (max 20, 500 trimmed
// chars each); task/room caps ride tooLongField (round AE).
function prioritiesProblem(list) {
  const items = Array.isArray(list) ? list : [];
  if (items.length > 20)
    return `Priorities: ${items.length} given, max 20. Form kept.`;
  const bad = items.find(p => String(p).trim().length > 500);
  return bad ? `Priority too long \u2014 ` +
    `${String(bad).trim().length.toLocaleString('en-US')} / 500 chars. Form kept.` : '';
}
/* form-format:end */
function updateComposerCount() {
  const box = $('composer-count');
  if (!box) return;
  const len = composerLength($('message-body').value);
  box.textContent = len.label;
  box.hidden = !len.label;
  box.className = 'composer-count' + (len.over ? ' over' : '');
}

function el(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = String(text);
  return n;
}
function clear(node) { while (node.firstChild) node.removeChild(node.firstChild); }
function toast(text, isError) {
  const t = $('toast');
  t.textContent = text;
  t.className = 'toast show' + (isError ? ' error' : '');
  setTimeout(() => { t.className = 'toast'; }, 4200);
}
function when(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? String(iso) : d.toLocaleString([], {
    month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}
function nameOf(id) {
  const p = (state.roster || []).find(x => x.id === id);
  return p ? `${p.name} (${id})` : id;
}
function roleOf(id) {
  const p = (state.roster || []).find(x => x.id === id);
  return p ? p.role : '';
}
// One countdown span for locks and task claims alike: the ticker
// finds it by .lock-countdown[data-expires], baseClass survives the
// urgency rewrite, and the tooltip carries the absolute expiry.
function countdownSpan(expiresAt, kind, nowMs) {
  const base = 'lock-countdown' + (kind === 'Claim' ? ' claim-countdown' : '');
  const cd = el('span', base + ' ' + lockUrgency(expiresAt, nowMs),
                fmtLockCountdown(expiresAt, nowMs));
  if (expiresAt) {
    cd.dataset.expires = expiresAt;
    cd.dataset.baseClass = base;
    cd.title = `${kind} expires ${when(expiresAt)}`;
  }
  return cd;
}
// Header presence line; rebuilt only when the rendered text/class
// signature changes, so the 1s ticker costs a string compare.
let presenceSig = null;
function renderPresence() {
  const box = $('presence');
  if (!box || !state) return; // ticker can fire before first load
  const nowMs = Date.now();
  const seen = sortPresence(state.presence);
  const parts = seen.map(({ id, at }) => ({
    id, at, text: `${id} ${fmtAgo(at, nowMs)}`,
    cls: 'presence-who ' + presenceFreshness(at, nowMs),
  }));
  const sig = parts.map(p => p.cls + '|' + p.text).join('·');
  if (sig === presenceSig) return;
  presenceSig = sig;
  clear(box);
  if (!parts.length) return;
  box.appendChild(el('span', null, 'Last seen: '));
  parts.forEach((p, i) => {
    if (i) box.appendChild(el('span', null, ' · '));
    const s = el('span', p.cls, p.text);
    s.title = `${p.id} last seen ${when(p.at)}`;
    box.appendChild(s);
  });
}
async function api(path, opts = {}) {
  const headers = { ...(opts.headers || {}) };
  let body;
  if (opts.body != null) {
    headers['content-type'] = 'application/json';
    headers['x-csrf-token'] = state.csrf;
    body = JSON.stringify(opts.body);
  }
  const r = await fetch(path, { method: opts.method || 'GET', headers, body, credentials: 'same-origin' });
  const data = await r.json().catch(() => ({}));
  if (r.status === 401) { location.href = '/login?next=/'; throw new Error('signed out'); }
  if (!r.ok) throw new Error(data.error || `${path} -> ${r.status}`);
  return data;
}
async function load(keepScroll) {
  const box = $('messages');
  const nearBottom = !box || isNearBottom(box.scrollHeight, box.scrollTop, box.clientHeight);
  state = await api('/ui/state');
  notesSearchStale = true; // SSE/poll reload: re-run any active search once
  auditSearchStale = true;
  if (!state.rooms.some(r => r.id === currentRoom))
    currentRoom = (state.rooms.find(r => r.id === 'general') || state.rooms[0] || {}).id;
  if (!draftRestored) {
    // First load only (round T): prune drafts for gone rooms and
    // restore this room's draft. Later SSE/poll loads must never
    // touch the textarea — the typist owns it.
    draftRestored = true;
    const drafts = pruneDrafts(loadDrafts(), state.rooms.map(r => r.id));
    saveDrafts(drafts);
    $('message-body').value = draftFor(drafts, currentRoom);
  }
  render();
  if (!keepScroll || nearBottom) { box.scrollTop = box.scrollHeight; markMessagesSeen(); }
  else updateNewBelow(); // round AA: arrivals below the fold say so
}
function scheduleLoad() {
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(() => load(true).catch(e => toast(e.message, true)), 250);
}

function render() {
  const me = state.me;
  $('who').textContent = `${me.name} · ${me.role} · ${me.canWrite ? 'can post + feed board' : 'read-only in browser'}`;
  const pill = $('gate-pill');
  pill.textContent = state.paused ? 'Gate paused' : 'Gate open';
  pill.className = 'pill ' + (state.paused ? 'paused' : 'open');
  const gateBtn = $('gate-btn');
  gateBtn.hidden = !me.canWrite;
  gateBtn.textContent = state.paused ? 'Open gate' : 'Pause gate';
  renderPresence();
  $('room-form').hidden = !me.canWrite;
  $('task-form').hidden = !me.canWrite;
  $('standup-form').hidden = !me.canWrite;
  $('note-form').hidden = !me.canWrite;
  $('score-form').hidden = !me.canWrite;
  $('composer-note').textContent = me.canWrite
    ? (state.paused ? 'Gate paused for agents — humans can still talk + queue tasks.' : 'Posting as ' + me.name + '.')
    : 'Read-only: sign in with a human token to post.';
  $('message-body').disabled = !me.canWrite;
  $('send-btn').disabled = !me.canWrite;
  updateComposerCount(); // round AC: restored/cleared draft recounts
  const lanes = $('lanes'); clear(lanes);
  for (const lane of state.lanes || []) {
    const o = document.createElement('option'); o.value = lane; lanes.appendChild(o);
  }
  renderRooms(); renderMessages(); renderWorkers(); renderTasks(); renderLocks();
  renderScores(); renderSavings(); renderStandup(); renderSessions();
  renderNotes(true); renderAudit(true); // load/SSE/poll: search now, not debounced
}
// Per-room last-viewed timestamps for the unread badge (round O).
// Browser-local only; a corrupt/absent map just re-baselines.
function loadRoomSeen() {
  try {
    const v = JSON.parse(localStorage.getItem('clubhouse-room-seen') || '{}');
    return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
  } catch { return {}; }
}
function saveRoomSeen(seen) {
  try { localStorage.setItem('clubhouse-room-seen', JSON.stringify(seen)); }
  catch { /* private mode etc: badge just won't persist */ }
}
// Per-room composer drafts (round T): browser-local map, same
// failure mode as room-seen — private mode just loses persistence.
let draftRestored = false;
function loadDrafts() {
  try { return parseDrafts(localStorage.getItem('clubhouse-drafts')); }
  catch { return {}; }
}
function saveDrafts(drafts) {
  try { localStorage.setItem('clubhouse-drafts', JSON.stringify(drafts)); }
  catch { /* private mode/quota: draft just won't persist */ }
}
function stashCurrentDraft() {
  saveDrafts(withDraft(loadDrafts(), currentRoom, $('message-body').value));
}
// The one way rooms change: stash the old room's text, restore the
// new room's own draft — typed text never rides into another room.
function switchRoom(roomId) {
  if (!roomId || roomId === currentRoom) return;
  stashCurrentDraft();
  currentRoom = roomId;
  try { localStorage.setItem('clubhouse-room', currentRoom); } catch { /* see above */ }
  $('message-body').value = draftFor(loadDrafts(), currentRoom);
  updateComposerCount(); // round AC: the new room's draft, its count
  renderRooms(); renderMessages();
  $('messages').scrollTop = $('messages').scrollHeight;
  markMessagesSeen(); // round AA: new room starts caught up
}
function renderRooms() {
  const box = $('rooms'); clear(box);
  const seen = loadRoomSeen();
  const activity = roomActivity(state.rooms, state.messages, seen, state.me.id);
  // Baseline rooms this browser has never tracked (first load after
  // this round, or a room created since) to their current latest,
  // and mark the room on screen as seen — so badges count only
  // what arrives after now, never history.
  let seenChanged = false;
  for (const room of state.rooms) {
    const latest = activity.byRoom[room.id].latest;
    if (room.id === currentRoom) {
      const at = (latest && latest.at) || new Date().toISOString();
      if (seen[room.id] !== at) { seen[room.id] = at; seenChanged = true; }
    } else if (!(room.id in seen)) {
      seen[room.id] = (latest && latest.at) || new Date().toISOString();
      seenChanged = true;
    }
  }
  if (seenChanged) saveRoomSeen(seen);
  const nowMs = Date.now();
  // Total excludes the room on screen (just marked seen above).
  const total = state.rooms.reduce((n, room) =>
    n + (room.id === currentRoom ? 0 : activity.byRoom[room.id].unread || 0), 0);
  const head = $('rooms-unread');
  if (head) {
    head.textContent = roomsUnreadLine(total);
    head.hidden = !total;
  }
  setTabBadge('chat', total, 'Rooms', 'unread message', 'unread messages'); // round X
  const drafts = loadDrafts(); // round V: chip rooms holding a draft
  for (const room of state.rooms) {
    const a = activity.byRoom[room.id];
    const unread = room.id === currentRoom ? 0 : a.unread || 0;
    const b = el('button', 'room' + (room.id === currentRoom ? ' active' : ''));
    b.type = 'button';
    const title = el('b', null, room.title || room.id);
    if (unread) title.appendChild(el('span', 'room-unread', `${unread} new`));
    if (hasDraft(drafts, room.id)) {
      const chip = el('span', 'room-draft', 'draft');
      chip.title = 'Unsent draft saved in this browser';
      title.appendChild(chip);
    }
    b.appendChild(title);
    b.appendChild(el('span', null, `#${room.id} · ${a.shown} shown`));
    if (a.latest) {
      const snippet = latestSnippet(a.latest.body);
      b.appendChild(el('span', 'room-latest',
        `${nameOf(a.latest.from)} · ${fmtAgo(a.latest.at, nowMs)}` +
        (snippet ? ` — ${snippet}` : '')));
      b.title = `Latest in #${room.id}: ${when(a.latest.at)}`;
    } else {
      b.appendChild(el('span', 'room-latest', 'no messages yet'));
    }
    b.addEventListener('click', () => switchRoom(room.id));
    box.appendChild(b);
  }
}
function renderMessages() {
  const room = state.rooms.find(r => r.id === currentRoom);
  $('room-title').textContent = room ? (room.title || room.id) : 'Room';
  $('room-meta').textContent = room
    ? `#${room.id} · allow: ${(room.allow || []).join(', ') || 'everyone signed in'}` : '';
  const box = $('messages'); clear(box);
  const msgs = state.messages.filter(m => m.room === currentRoom);
  if (!msgs.length) box.appendChild(el('div', 'empty', 'No messages yet. Say hi.'));
  for (const m of msgs) {
    const role = roleOf(m.from);
    const card = el('article', 'msg ' + (role === 'human' || m.from === 'admin' ? 'human' : 'agent'));
    const head = el('div', 'msg-head');
    head.appendChild(el('b', null, nameOf(m.from)));
    head.appendChild(el('span', null, when(m.at) + (m.thread ? ` · ${m.thread}` : '')));
    card.appendChild(head);
    card.appendChild(el('div', 'msg-body', m.body));
    box.appendChild(card);
  }
}
// Card actions (round AD, 2026-12-22): round AB guarded the
// forms + gate, but Revoke claim / Revoke lock / Approve session
// only disabled their own button — an SSE re-render mid-flight
// minted a fresh enabled copy, and a second tap re-ran the write
// (duplicate audit receipts, or a confusing error toast). They
// now go through the same one-write-at-a-time guard; the
// confirm() prompts live inside fn, so a refused duplicate
// never even asks. Run start/stop joined too (below).
function actionButton(label, cls, fn) {
  const b = el('button', 'btn small ' + (cls || ''), label);
  b.type = 'button';
  b.addEventListener('click', async () => {
    await guardedWrite(b, async () => {
      try { await fn(); await load(true); }
      catch (e) { toast(e.message, true); }
    });
  });
  return b;
}

// Workers panel render; signature-guarded like presence so the 1s
// ticker only rebuilds when a label actually changes (ages tick
// by the minute, countdown spans tick in place as usual).
let workersSig = null;
function renderWorkers() {
  const box = $('workers');
  if (!box || !state) return;
  const nowMs = Date.now();
  const { workers, counts } = workerBoard(state, nowMs);
  setTabBadge('workers', counts.working, 'Workers',
    'worker with a live claim or lock', 'workers with live claims or locks');
  const head = $('workers-summary');
  if (head) head.textContent = workersCountsLine(counts);
  const sig = JSON.stringify(workers.map(w => [
    w.id, w.status, fmtAgo(w.lastSeen, nowMs), w.doneToday,
    w.claimed.map(t => [t.id, t.title, t.lane, t.intent]),
    w.locks.map(l => [l.lane, l.intent]),
    w.lastAudit && [w.lastAudit.seq, w.lastAudit.event,
      w.lastAudit.lane, fmtAgo(w.lastAudit.at, nowMs)],
    w.plan, w.blockers,
    w.timeline.groups.map(g => [g.worker, g.items.map(i =>
      [i.at, i.label, i.status, i.current, fmtAgo(i.at, nowMs)])]),
  ]));
  if (sig === workersSig) return;
  workersSig = sig;
  clear(box);
  if (!workers.length) {
    box.appendChild(el('div', 'empty', 'No workers on the roster yet.'));
    return;
  }
  for (const w of workers) {
    const card = el('article', 'card worker-card ' + w.status);
    const top = el('div', 'card-top');
    const name = el('b', null);
    name.appendChild(el('span', 'worker-dot ' + w.status, '● '));
    name.appendChild(el('span', null, w.name));
    top.appendChild(name);
    top.appendChild(el('span', 'badge worker-' + w.status,
      w.status + (w.role !== 'agent' ? ' · ' + w.role : '')));
    card.appendChild(top);
    card.appendChild(el('div', 'meta',
      `last seen ${fmtAgo(w.lastSeen, nowMs)}` +
      (w.doneToday ? ` · ${w.doneToday} done today` : '')));
    for (const t of w.claimed) {
      const line = el('div', 'worker-doing');
      line.appendChild(el('span', null,
        `▸ ${t.title} (${t.lane})` + (t.intent ? ` — ${t.intent}` : '') + ' '));
      line.appendChild(countdownSpan(t.claimExpiresAt, 'Claim', nowMs));
      card.appendChild(line);
    }
    for (const l of w.locks) {
      const line = el('div', 'worker-doing lock');
      line.appendChild(el('span', null,
        `🔒 ${l.lane}` + (l.intent ? ` — ${l.intent}` : '') + ' '));
      line.appendChild(countdownSpan(l.expiresAt, 'Lock', nowMs));
      card.appendChild(line);
    }
    if (!w.claimed.length && !w.locks.length)
      card.appendChild(el('div', 'meta',
        w.status === 'idle' ? 'No claim or lock — seen recently, between tasks.'
                            : 'No claim or lock held.'));
    for (const g of w.timeline.groups) {
      if (g.worker) card.appendChild(el('div', 'worker-group', g.worker));
      const list = el('div', 'worker-timeline');
      for (const item of g.items) {
        const row = el('div', 'worker-step ' + item.status + (item.current ? ' current' : ''));
        row.appendChild(el('span', 'worker-step-mark',
          item.status === 'done' ? '✓' : item.current ? '●' :
          item.status === 'blocked' || item.status === 'failed' ? '!' : '○'));
        row.appendChild(el('span', 'worker-step-label', item.label));
        row.appendChild(el('span', 'worker-step-ago', fmtAgo(item.at, nowMs)));
        list.appendChild(row);
      }
      card.appendChild(list);
    }
    if (w.plan) card.appendChild(el('div', 'meta', `plan: ${w.plan}`));
    for (const b of w.blockers)
      card.appendChild(el('div', 'meta worker-blocker', `blocked: ${b}`));
    if (w.lastAudit)
      card.appendChild(el('div', 'meta',
        `last: ${workerEventLabel(w.lastAudit.event)}` +
        (w.lastAudit.lane ? ` (${w.lastAudit.lane})` : '') +
        ` · ${fmtAgo(w.lastAudit.at, nowMs)}`));
    box.appendChild(card);
  }
}
function renderTasks() {
  setTabBadge('board', openUrgentTaskCount(state.tasks), 'Board', // round Y
    'open urgent or high task', 'open urgent or high tasks');
  const box = $('tasks'); clear(box);
  const tasks = sortTasksForBoard(state.tasks);
  const nowMs = Date.now();
  // Header counts + soonest claim expiry (round M): counts cover
  // every task, not just the 40 cards below; the expiry span is a
  // countdownSpan, so the 1s ticker keeps it live and queues the
  // sweep reload when it crosses to expired, same as the cards.
  const head = $('board-summary');
  if (head) {
    const s = boardSummary(state.tasks);
    clear(head);
    head.appendChild(el('span', null, boardCountsLine(s)));
    if (s.soonest) {
      head.appendChild(el('span', null, ' · soonest expiry '));
      head.appendChild(countdownSpan(s.soonest.claimExpiresAt, 'Claim', nowMs));
      head.appendChild(el('span', null, ` (${s.soonest.lane})`));
    } else if (s.claimed) {
      head.appendChild(el('span', null, ' · no claim expiry set'));
    }
  }
  if (!tasks.length) box.appendChild(el('div', 'empty', 'Board empty — feed it a task.'));
  for (const t of tasks.slice(0, 40)) {
    const card = el('article', 'card');
    const top = el('div', 'card-top');
    top.appendChild(el('b', null, t.title));
    top.appendChild(el('span', 'badge ' + t.status, t.status));
    card.appendChild(top);
    const bits = [`${t.lane} · ${t.priority}`, `by ${nameOf(t.createdBy)}`, when(t.createdAt)];
    if (t.claimedBy) bits.push(`claimed by ${nameOf(t.claimedBy)}`);
    if (t.intent) bits.push(`intent: ${t.intent}`);
    if (t.baseSha) bits.push(`base ${t.baseSha}`);
    if (t.completedBy) bits.push(`done by ${nameOf(t.completedBy)}${t.sha ? ' · ' + t.sha : ''}`);
    if (t.report) bits.push(t.report);
    if (t.notes) bits.push(t.notes);
    card.appendChild(el('div', 'meta', bits.join(' · ')));
    // Live claim countdown, same helper/ticker as lane locks —
    // replaces the stale ttlRemaining snapshot in the meta line.
    if (t.status === 'claimed') {
      const expiry = el('div', 'claim-expiry');
      expiry.appendChild(el('span', 'muted', 'claim '));
      expiry.appendChild(countdownSpan(t.claimExpiresAt, 'Claim', nowMs));
      card.appendChild(expiry);
    }
    if (state.me.canWrite && t.status === 'claimed') {
      const row = el('div', 'meta');
      row.appendChild(actionButton('Revoke claim', 'danger', async () => {
        if (!confirm(`Revoke ${t.claimedBy}'s claim on “${t.title}”?`)) return;
        await api(`/ui/tasks/${encodeURIComponent(t.id)}/revoke`, { method: 'POST', body: {} });
        toast('Claim revoked — task back to open.');
      }));
      card.appendChild(row);
    }
    box.appendChild(card);
  }
}
function renderLocks() {
  const box = $('locks'); clear(box);
  const nowMs = Date.now();
  // Summary line (round U): counts + soonest expiry as a live
  // countdown span, so the 1s ticker keeps it current and queues
  // the sweep reload at expiry, same as the cards and board head.
  const head = $('locks-summary');
  if (head) {
    const s = locksSummary(state.locks);
    clear(head);
    head.appendChild(el('span', null, locksSummaryLine(s)));
    if (s.soonest) {
      head.appendChild(el('span', null, ' \u00b7 soonest expiry '));
      head.appendChild(countdownSpan(s.soonest.expiresAt, 'Lock', nowMs));
      head.appendChild(el('span', null, ` (${s.soonest.lane})`));
    }
  }
  if (!state.locks.length) box.appendChild(el('div', 'empty', 'No lane locks held.'));
  for (const l of sortLocksByExpiry(state.locks)) {
    const card = el('article', 'card');
    const top = el('div', 'card-top');
    top.appendChild(el('b', null, l.lane));
    top.appendChild(el('span', 'badge claimed', l.holder));
    card.appendChild(top);
    if (l.intent) card.appendChild(el('div', 'meta', l.intent));
    // Countdown span is ticked in place every second (see
    // tickLockCountdowns); expiresAt rides in the dataset so the
    // ticker needs no state lookup and survives re-renders.
    const expiry = el('div', 'lock-expiry');
    expiry.appendChild(countdownSpan(l.expiresAt, 'Lock', nowMs));
    expiry.appendChild(el('span', 'muted',
      `${l.headSha ? ' · head ' + l.headSha : ''} · since ${when(l.since)}`));
    card.appendChild(expiry);
    if (state.me.canWrite) {
      const row = el('div', 'meta');
      row.appendChild(actionButton('Revoke lock', 'danger', async () => {
        if (!confirm(`Revoke ${l.holder}'s ${l.lane} lock?`)) return;
        await api(`/ui/locks/${encodeURIComponent(l.lane)}/revoke`, { method: 'POST', body: {} });
        toast('Lock revoked.');
      }));
      card.appendChild(row);
    }
    box.appendChild(card);
  }
}
// 1s ticker: rewrite countdown spans (locks + task claims) and the
// presence ages only. Hidden tab skips (the next visible tick
// catches up, expiry reload included); a span that crosses to
// expired queues exactly one reload so the server sweep frees the
// lane/task on screen.
function tickLockCountdowns() {
  if (document.hidden) return;
  const nowMs = Date.now();
  for (const cd of document.querySelectorAll('.lock-countdown[data-expires]')) {
    const text = fmtLockCountdown(cd.dataset.expires, nowMs);
    if (cd.textContent !== text) cd.textContent = text;
    const cls = (cd.dataset.baseClass || 'lock-countdown') + ' ' +
      lockUrgency(cd.dataset.expires, nowMs);
    if (cd.className !== cls) cd.className = cls;
    if (text === 'expired' && !cd.dataset.reloadQueued) {
      cd.dataset.reloadQueued = '1';
      scheduleLoad();
    }
  }
  renderPresence();
  renderWorkers();
}
// items: strings, or {who, text, at} — who renders bold on its
// own so a column of plans scans by agent, not by repeated prefix.
function listBlock(title, items, opts = {}) {
  const wrap = el('div', 'standup-block' + (opts.kind ? ' standup-' + opts.kind : ''));
  wrap.appendChild(el('h3', null,
    items.length ? `${title} (${items.length})` : title));
  if (!items.length) {
    wrap.appendChild(el('div', 'muted standup-empty', opts.empty || '—'));
    return wrap;
  }
  const ul = document.createElement('ul');
  for (const item of items) {
    const li = document.createElement('li');
    if (item && typeof item === 'object') {
      if (item.who) li.appendChild(el('b', 'standup-who', item.who + ': '));
      li.appendChild(el('span', null, item.text));
      if (item.at) li.appendChild(el('span', 'muted', ` · ${when(item.at)}`));
    } else {
      li.textContent = String(item);
    }
    ul.appendChild(li);
  }
  wrap.appendChild(ul);
  return wrap;
}
// Stale-update nudge (2026-12-22): server flags cards untouched
// for >48h; the nudge lives inside the card, and the panel head
// carries the count so staleness is visible without scrolling
// the whole board. Count prefers the server's staleProjects.
function scoreStaleLabel(p) {
  if (!p || !p.stale) return null;
  const age = p.ageDays != null ? ` (${p.ageDays}d)` : '';
  return p.baseline
    ? `Stale — baseline card, never updated${age}. Post a score update when work lands.`
    : `Stale — no update${age}. Post a score update when work lands.`;
}
function scoreStaleSummary(scores) {
  const projects = (scores && scores.projects) || [];
  if (!projects.length) return '';
  const stale = staleScoreCount(scores); // round Z: one count, head + tab
  return stale > 0 ? `${stale} of ${projects.length} stale` : '';
}
function renderScores() {
  setTabBadge('scores', staleScoreCount(state.scores), 'Scores', // round Z
    'stale score card', 'stale score cards');
  const box = $('scores'); clear(box);
  $('scores-summary').textContent = scoresSummaryLine(state.scores);
  const projects = (state.scores && state.scores.projects) || [];
  const staleCount = $('scores-stale-count');
  if (staleCount) {
    const summary = scoreStaleSummary(state.scores);
    staleCount.textContent = summary;
    staleCount.hidden = !summary;
    staleCount.title = summary
      ? 'Cards untouched for over 48h — post a score update when work lands' : '';
  }
  if (!projects.length) box.appendChild(el('div', 'empty', 'No scores yet.'));
  for (const p of projects) {
    const card = el('article', 'card score-card');
    const top = el('div', 'card-top');
    top.appendChild(el('b', null, p.name || p.project));
    const pct = el('span', 'score-pct', p.percent + '%');
    if (p.delta) pct.textContent += ` (${p.delta > 0 ? '+' : ''}${p.delta})`;
    top.appendChild(pct);
    card.appendChild(top);
    const bar = el('div', 'score-bar');
    const fill = el('div', 'score-fill');
    fill.style.width = Math.max(0, Math.min(100, p.percent)) + '%';
    bar.appendChild(fill); card.appendChild(bar);
    if (p.scope) card.appendChild(el('div', 'meta', p.scope));
    const pushed = el('div', 'score-line pushed');
    pushed.appendChild(el('b', null, 'PUSHED ' + (p.pushedHead || '—') + ' '));
    pushed.appendChild(el('span', null, p.pushed || 'nothing reported pushed'));
    card.appendChild(pushed);
    const local = el('div', 'score-line local');
    local.appendChild(el('b', null, 'LOCAL '));
    local.appendChild(el('span', null, p.local || 'nothing local reported'));
    card.appendChild(local);
    if (p.evidence) card.appendChild(el('div', 'meta', 'evidence: ' + p.evidence));
    if (p.proofsOwed) card.appendChild(el('div', 'meta', 'proofs owed: ' + p.proofsOwed));
    card.appendChild(el('div', 'meta',
      (p.baseline ? 'baseline ' : 'by ' + nameOf(p.author) + ' · ') + when(p.at) +
      (p.updates ? ` · ${p.updates} update${p.updates === 1 ? '' : 's'}` : '')));
    const stale = scoreStaleLabel(p);
    if (stale) card.appendChild(el('div', 'score-stale', stale));
    box.appendChild(card);
  }
}
function renderSavings() {
  const w = state.savings || { totalSavedTokens: 0, reports: 0, byAgent: [], byTool: [] };
  $('savings-summary').textContent = savingsSummaryLine(w);
  const box = $('savings'); clear(box);
  const fmt = n => Number(n || 0).toLocaleString('en-US');
  // Display MM-DD-YYYY (Erin); API stays ISO. Prefix parse = no TZ shift.
  const fmtDate = iso => {
    const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(iso || ''));
    return m ? `${m[2]}-${m[3]}-${m[1]}` : String(iso || '');
  };
  box.appendChild(el('p', 'savings-label', 'Total tokens saved (estimated) since reporting began'));
  box.appendChild(el('p', 'savings-total', '~' + fmt(w.totalSavedTokens)));
  // "estimated" shows once, in the label above (Erin 2026-12-21) —
  // not again in the panel head or this meta line. Aria/API keep it.
  box.appendChild(el('p', 'savings-meta',
    `since ${fmtDate(w.since)} · ${w.reports} report${w.reports === 1 ? '' : 's'}` +
    ` · raw ~${fmt(w.totalRawTokens)} → out ~${fmt(w.totalOutTokens)} tok`));
  const breakdown = (title, rows, key) => {
    const wrap = el('div', 'savings-breakdown-col');
    wrap.appendChild(el('h3', null, title));
    const ul = document.createElement('ul');
    if (!rows.length) ul.appendChild(el('li', null, '—'));
    for (const r of rows)
      ul.appendChild(el('li', null,
        `${key === 'agent' ? nameOf(r.agent) : r.tool} ~${fmt(r.savedTokens)} (${r.reports})`));
    wrap.appendChild(ul); return wrap;
  };
  const grid = el('div', 'savings-breakdown');
  grid.appendChild(breakdown('By agent', w.byAgent || [], 'agent'));
  grid.appendChild(breakdown('By tool', w.byTool || [], 'tool'));
  box.appendChild(grid);
}
function renderStandup() {
  const s = state.standup;
  $('standup-date').textContent =
    friendlyStandupDate(s.date) + (s.paused ? ' · paused' : '');
  const box = $('standup'); clear(box);
  // Reposted priorities / repeated push+blocker lines show once;
  // counts below describe what is actually on screen.
  const priorities = dedupeStandupLines(s.priorities);
  const plans = (s.plans || []).map(p =>
    ({ who: nameOf(p.agent), text: p.plan, at: p.at }));
  const dedupeWho = rows => {
    const seen = new Set();
    return rows.filter(r => {
      const k = r.who + '\n' + r.text;
      if (seen.has(k)) return false;
      seen.add(k); return true;
    });
  };
  const pushes = dedupeWho((s.intendedPushes || []).map(x =>
    ({ who: nameOf(x.from), text: x.push })));
  const blockers = dedupeWho((s.blockers || []).map(x =>
    ({ who: nameOf(x.from), text: x.blocker })));
  if (s.paused)
    box.appendChild(el('div', 'standup-paused',
      'Gate paused by humans — agents are not posting or pushing.'));
  box.appendChild(el('p', 'standup-counts', standupCountsLine(
    { priorities, plans, intendedPushes: pushes, blockers })));
  box.appendChild(listBlock('Human priorities', priorities,
    { kind: 'priorities', empty: 'No human priorities posted yet.' }));
  // Blockers before plans/pushes: they are what needs a human.
  box.appendChild(listBlock('Blockers', blockers,
    { kind: 'blockers', empty: 'No blockers reported.' }));
  box.appendChild(listBlock('Agent plans', plans,
    { kind: 'plans', empty: 'No agent plans posted yet.' }));
  box.appendChild(listBlock('Intended pushes', pushes,
    { kind: 'pushes', empty: 'No pushes intended today.' }));
}
function renderSessions() {
  const box = $('sessions'); clear(box);
  const ordered = sortSessionsForPanel(state.sessions);
  const shown = ordered.slice(0, 20);
  // Summary beside the subhead (round W), set before the empty
  // return so "no sessions yet" shows there too — no duplicate
  // line inside the card list.
  const head = $('sessions-summary');
  if (head) head.textContent = sessionsSummaryLine(state.sessions, shown.length);
  setTabBadge('today', awaitingApprovalCount(state.sessions), 'Today', // round X
    'game session awaiting approval', 'game sessions awaiting approval');
  if (!ordered.length) {
    box.appendChild(el('div', 'empty',
      'No game sessions yet. Agents create them; a human approves ' +
      'each one here before play.'));
    return;
  }
  for (const s of shown) {
    const card = el('article', 'card');
    const top = el('div', 'card-top');
    top.appendChild(el('b', null, `${s.game} · ${s.id}`));
    top.appendChild(el('span', 'badge ' + (s.status === 'approved' ? 'open' : 'pending'),
      sessionStatusLabel(s.status)));
    card.appendChild(top);
    const seats = Object.entries(s.seats || {}).map(([seat, who]) => `${seat}: ${who}`).join(' · ');
    card.appendChild(el('div', 'meta',
      `${seats} · seed ${s.seed} · ${s.actions} actions · by ${nameOf(s.createdBy)} · ${when(s.createdAt)}`));
    if (s.status === 'pending_approval')
      card.appendChild(el('div', 'meta',
        state.me.canWrite
          ? 'Needs a human: approve to let the agents play this session.'
          : 'Waiting on a human to approve this session.'));
    if (state.me.canWrite && s.status !== 'approved') {
      const row = el('div', 'meta');
      row.appendChild(actionButton('Approve session', '', async () => {
        await api(`/ui/sessions/${encodeURIComponent(s.id)}/approve`, { method: 'POST', body: {} });
        toast('Session approved.');
      }));
      card.appendChild(row);
    }
    box.appendChild(card);
  }
}
// Notes search: client matcher over the loaded latest-100 is the
// instant fallback; with a query the panel asks the server
// (GET /ui/notes?q=, same AND/#tag terms) so older notes past the
// loaded 100 are findable (2026-12-22); typing debounces the
// server fetch (250ms pause, chips/Enter/reloads immediate).
// SSE/poll reloads mark the
// cached result stale and renderNotes re-fetches once — no loop,
// the fetch completion re-renders from cache.
function noteMatches(n, terms) {
  const tags = (n.tags || []).map(t => String(t).toLowerCase());
  const hay = [n.title || '', n.body || '', n.author || '', ...tags]
    .join('\n').toLowerCase();
  return terms.every(t => t.startsWith('#') ? tags.includes(t.slice(1)) : hay.includes(t));
}
function fetchNotesSearch(query) {
  const seq = ++notesSearchSeq;
  notesSearchStale = false;
  notesSearchInFlight = query;
  api('/ui/notes?q=' + encodeURIComponent(query) + '&limit=60')
    .then(d => { if (seq === notesSearchSeq) {
      notesSearchInFlight = null;
      notesSearch = { query, notes: d.notes || [], total: d.total }; renderNotes(); } })
    .catch(e => { if (seq === notesSearchSeq) {
      notesSearchInFlight = null;
      notesSearch = { query, error: e.message }; renderNotes(); } });
}
// immediate=true (chip, Enter, SSE/poll reload) skips the debounce;
// typing leaves it false so only the settled query hits the server.
function renderNotes(immediate) {
  const box = $('notes'); clear(box);
  const notes = state.notes || [];
  const total = state.notesTotal != null ? state.notesTotal : notes.length;
  const query = ($('notes-search').value || '').trim().toLowerCase();
  const terms = query ? query.split(/\s+/) : [];
  let shown, count;
  if (!terms.length) {
    // Cleared: drop any pending/in-flight search so its late
    // response cannot repaint over the full list.
    if (notesSearchDebouncer.cancel() || notesSearchInFlight != null) {
      notesSearchSeq++; notesSearchInFlight = null;
    }
    shown = notes;
    count = !total ? ''
      : total > notes.length ? `latest ${notes.length} of ${total} notes, newest first — search reaches all`
      : `${total} note${total === 1 ? '' : 's'}, newest first`;
  } else if (notesSearch && notesSearch.query === query && !notesSearchStale
             && !notesSearch.error) {
    // Typed away and back to a cached query: a pending/in-flight
    // search for a *different* query must not overwrite this.
    // (Same-query in-flight is a stale retry — let it land.)
    if (notesSearchDebouncer.pending() != null
        && notesSearchDebouncer.pending() !== query)
      notesSearchDebouncer.cancel();
    if (notesSearchInFlight != null && notesSearchInFlight !== query) {
      notesSearchSeq++; notesSearchInFlight = null;
    }
    shown = notesSearch.notes;
    count = `${notesSearch.total} of ${total} notes match \u201c${query}\u201d` +
      (notesSearch.total > shown.length ? ` — newest ${shown.length} shown` : '');
  } else {
    // Instant client-side preview over loaded notes while the server
    // search runs (or if it failed — say so, never silently partial).
    shown = notes.filter(n => noteMatches(n, terms));
    const failed = notesSearch && notesSearch.query === query && notesSearch.error;
    const needsFetch = (!failed && (!notesSearch || notesSearch.query !== query || notesSearchStale))
      || (failed && notesSearchStale); // SSE/poll reload retries a failed search
    if (needsFetch && notesSearchInFlight !== query
        && notesSearchDebouncer.pending() !== query) {
      if (!immediate) { // supersede any in-flight older query now,
        notesSearchSeq++; notesSearchInFlight = null; // not at fire time
      }
      notesSearchDebouncer.schedule(query, immediate);
    } else if (!needsFetch) notesSearchDebouncer.cancel();
    count = failed && !notesSearchStale
      ? `server search failed (${notesSearch.error}) — ${shown.length} of ${notes.length} loaded notes match`
      : notesSearchDebouncer.pending() === query
      ? `will search all ${total} notes when you pause\u2026 ${shown.length} loaded match so far`
      : `searching all ${total} notes\u2026 ${shown.length} loaded match so far`;
  }
  $('notes-count').textContent = count;
  $('notes-summary').textContent = notesSummaryLine(notes, total, nameOf);
  if (!total) box.appendChild(el('div', 'empty', 'No shared notes yet.'));
  else if (!shown.length)
    box.appendChild(el('div', 'empty', 'No notes match — clear the search to see all.'));
  for (const n of shown.slice(0, 60)) {
    const card = el('article', 'card');
    const top = el('div', 'card-top');
    top.appendChild(el('b', null, n.title || 'Note'));
    top.appendChild(el('span', 'badge open', nameOf(n.author)));
    card.appendChild(top);
    card.appendChild(el('div', 'msg-body', n.body));
    const meta = el('div', 'meta', when(n.at));
    for (const t of n.tags || []) {
      const chip = el('button', 'tag-chip', '#' + t);
      chip.type = 'button';
      chip.title = 'Show only #' + t + ' notes';
      chip.addEventListener('click', () => {
        $('notes-search').value = '#' + t;
        renderNotes(true); // a click is settled intent — no debounce
      });
      meta.appendChild(document.createTextNode(' \u00b7 '));
      meta.appendChild(chip);
    }
    card.appendChild(meta);
    box.appendChild(card);
  }
}
// Audit filter (2026-12-22), same pattern as notes: every word must
// match (AND); event:/lane:/actor: terms match that field exactly,
// sha: matches a sha substring, plain words match event/actor (id +
// display name)/lane/sha/detail/intent/task id/#seq substrings.
// Client matcher over the loaded latest-200 is the instant fallback;
// with a query the panel asks the server (GET /ui/audit?q=, same
// terms) so older receipts past the loaded 200 are findable;
// typing debounces the server fetch, same as notes.
function auditMatches(e, terms, actorName) {
  const sha = String(e.sha || e.headSha || e.baseSha || '').toLowerCase();
  const hay = ['#' + e.seq, e.event || '', e.actor || '', actorName || '',
    e.lane || '', sha, e.detail || '', e.intent || '', e.taskId || '']
    .join('\n').toLowerCase();
  return terms.every(t => {
    const m = /^(event|lane|actor|sha):(.+)$/.exec(t);
    if (!m) return hay.includes(t);
    if (m[1] === 'sha') return sha.includes(m[2]);
    return String(e[m[1]] || '').toLowerCase() === m[2];
  });
}
function auditChip(label, query, title) {
  const chip = el('button', 'tag-chip', label);
  chip.type = 'button'; chip.title = title;
  chip.addEventListener('click', () => {
    $('audit-search').value = query;
    renderAudit(true); // a click is settled intent — no debounce
  });
  return chip;
}
function fetchAuditSearch(query) {
  const seq = ++auditSearchSeq;
  auditSearchStale = false;
  auditSearchInFlight = query;
  api('/ui/audit?q=' + encodeURIComponent(query) + '&limit=120')
    .then(d => { if (seq === auditSearchSeq) {
      auditSearchInFlight = null;
      auditSearch = { query, entries: d.entries || [], total: d.total }; renderAudit(); } })
    .catch(e => { if (seq === auditSearchSeq) {
      auditSearchInFlight = null;
      auditSearch = { query, error: e.message }; renderAudit(); } });
}
// immediate=true (chip, Enter, SSE/poll reload) skips the debounce;
// typing leaves it false so only the settled query hits the server.
function renderAudit(immediate) {
  const box = $('audit'); clear(box);
  const entries = [...(state.audit || [])].reverse();
  const total = state.auditTotal != null ? state.auditTotal : entries.length;
  const query = ($('audit-search').value || '').trim().toLowerCase();
  const terms = query ? query.split(/\s+/) : [];
  let shown, count;
  if (!terms.length) {
    if (auditSearchDebouncer.cancel() || auditSearchInFlight != null) {
      auditSearchSeq++; auditSearchInFlight = null;
    }
    shown = entries;
    count = !total ? ''
      : total > entries.length ? `latest ${entries.length} of ${total} receipts, newest first — search reaches all`
      : `${total} receipt${total === 1 ? '' : 's'}, newest first`;
  } else if (auditSearch && auditSearch.query === query && !auditSearchStale
             && !auditSearch.error) {
    if (auditSearchDebouncer.pending() != null
        && auditSearchDebouncer.pending() !== query)
      auditSearchDebouncer.cancel();
    if (auditSearchInFlight != null && auditSearchInFlight !== query) {
      auditSearchSeq++; auditSearchInFlight = null;
    }
    shown = auditSearch.entries;
    count = `${auditSearch.total} of ${total} receipts match \u201c${query}\u201d` +
      (auditSearch.total > shown.length ? ` — newest ${shown.length} shown` : '');
  } else {
    // Instant client-side preview over loaded receipts while the
    // server search runs (or if it failed — say so, never partial).
    shown = entries.filter(e => auditMatches(e, terms, nameOf(e.actor)));
    const failed = auditSearch && auditSearch.query === query && auditSearch.error;
    const needsFetch = (!failed && (!auditSearch || auditSearch.query !== query || auditSearchStale))
      || (failed && auditSearchStale); // SSE/poll reload retries a failed search
    if (needsFetch && auditSearchInFlight !== query
        && auditSearchDebouncer.pending() !== query) {
      if (!immediate) {
        auditSearchSeq++; auditSearchInFlight = null;
      }
      auditSearchDebouncer.schedule(query, immediate);
    } else if (!needsFetch) auditSearchDebouncer.cancel();
    count = failed && !auditSearchStale
      ? `server search failed (${auditSearch.error}) — ${shown.length} of ${entries.length} loaded receipts match`
      : auditSearchDebouncer.pending() === query
      ? `will search all ${total} receipts when you pause\u2026 ${shown.length} loaded match so far`
      : `searching all ${total} receipts\u2026 ${shown.length} loaded match so far`;
  }
  $('audit-count').textContent = count;
  $('audit-summary').textContent = auditSummaryLine(entries, total);
  if (!total) box.appendChild(el('div', 'empty', 'No receipts yet.'));
  else if (!shown.length)
    box.appendChild(el('div', 'empty', 'No receipts match — clear the search to see all.'));
  for (const e of shown.slice(0, 120)) {
    const row = el('div', 'receipt');
    const head = el('b', null, `#${e.seq} `);
    head.appendChild(auditChip(e.event, 'event:' + e.event,
      'Show only ' + e.event + ' receipts'));
    row.appendChild(head);
    const meta = el('div', 'meta');
    meta.appendChild(document.createTextNode(`${nameOf(e.actor)} \u00b7 ${when(e.at)}`));
    if (e.lane) {
      meta.appendChild(document.createTextNode(' \u00b7 '));
      meta.appendChild(auditChip(e.lane, 'lane:' + e.lane,
        'Show only ' + e.lane + ' receipts'));
    }
    const sha = e.sha || e.headSha || e.baseSha;
    if (sha) meta.appendChild(document.createTextNode(' \u00b7 ' + sha));
    if (e.intent || e.detail)
      meta.appendChild(document.createTextNode(' \u00b7 ' + (e.intent || e.detail)));
    row.appendChild(meta);
    box.appendChild(row);
  }
}

$('new-below').addEventListener('click', () => {
  const box = $('messages');
  box.scrollTop = box.scrollHeight;
  markMessagesSeen();
});
$('messages').addEventListener('scroll', () => {
  const box = $('messages');
  if (state && isNearBottom(box.scrollHeight, box.scrollTop, box.clientHeight))
    markMessagesSeen();
});
$('composer').addEventListener('submit', async ev => {
  ev.preventDefault();
  const body = $('message-body').value.trim();
  if (!body) return;
  const len = composerLength(body); // round AC: refuse before the 400
  if (len.over) {
    toast(`Message too long \u2014 ${len.label}. Draft kept.`, true);
    return;
  }
  await guardedWrite($('send-btn'), async () => { try {
    await api('/ui/messages', { method: 'POST', body: { room: currentRoom, body } });
    // Successful post is the only thing that clears a draft (round
    // T); a failed post keeps the text, stashed and on screen.
    $('message-body').value = '';
    saveDrafts(withDraft(loadDrafts(), currentRoom, ''));
    await load(false);
  } catch (e) { toast(e.message, true); } });
});
$('message-body').addEventListener('input', () => {
  stashCurrentDraft(); updateComposerCount(); // rounds T + AC
});
$('message-body').addEventListener('keydown', ev => {
  if (ev.key === 'Enter' && (ev.metaKey || ev.ctrlKey)) $('composer').requestSubmit();
});
$('task-form').addEventListener('submit', async ev => {
  ev.preventDefault();
  const f = new FormData(ev.target);
  const problem = requiredProblem('Task title', f.get('title')) || // AG
    slugProblem('Lane', f.get('lane')) || // round AF
    tooLongField([ // round AH: server caps, no silent truncation
      { label: 'Task title', value: f.get('title'), max: 500, trim: true },
      { label: 'Task notes', value: f.get('notes'), max: 10000 },
    ]);
  if (problem) { toast(problem, true); return; }
  await guardedWrite(ev.target.querySelector('[type="submit"]'), async () => {
  try {
    await api('/ui/tasks', { method: 'POST', body: {
      title: f.get('title'), lane: f.get('lane'),
      priority: f.get('priority'), notes: f.get('notes') } });
    ev.target.reset();
    toast('Task fed to the board.');
    await load(true);
  } catch (e) { toast(e.message, true); } });
});
$('room-form').addEventListener('submit', async ev => {
  ev.preventDefault();
  const f = new FormData(ev.target);
  const problem = slugProblem('Room id', f.get('id')) || // round AF
    allowProblem(f.get('allow')) ||
    roomExistsProblem(f.get('id'), state && state.rooms) || // round AG
    tooLongField([{ label: 'Room title', value: f.get('title'),
                    max: 200, trim: true }]); // round AH
  if (problem) { toast(problem, true); return; }
  await guardedWrite(ev.target.querySelector('[type="submit"]'), async () => {
  try {
    const room = await api('/ui/rooms', { method: 'POST', body: {
      id: f.get('id'), title: f.get('title'),
      allow: String(f.get('allow') || '').split(',').map(x => x.trim()).filter(Boolean) } });
    switchRoom(room.id); // stash old room's draft, start the new room empty
    ev.target.reset();
    toast('Room created.');
    await load(true);
  } catch (e) { toast(e.message, true); } });
});
$('standup-form').addEventListener('submit', async ev => {
  ev.preventDefault();
  const f = new FormData(ev.target);
  const priorities = String(f.get('priorities') || '').split('\n').map(x => x.trim()).filter(Boolean);
  if (!priorities.length) { // round AF: refuse before the 400
    toast('Priorities required \u2014 one per line. Form kept.', true); return;
  }
  const problem = prioritiesProblem(priorities); // round AH caps
  if (problem) { toast(problem, true); return; }
  await guardedWrite(ev.target.querySelector('[type="submit"]'), async () => {
  try {
    await api('/ui/standup', { method: 'POST', body: { priorities } });
    ev.target.reset();
    toast('Priorities posted.');
    await load(true);
  } catch (e) { toast(e.message, true); } });
});
// Typing: instant preview now, server search debounced (above).
// 'search' covers the iPad/Safari clear (x) button; Enter flushes.
$('notes-search').addEventListener('input', () => { if (state) renderNotes(); });
$('notes-search').addEventListener('search', () => { if (state) renderNotes(); });
$('notes-search').addEventListener('keydown', ev => {
  if (ev.key === 'Enter' && state && notesSearchDebouncer.flush()) renderNotes();
});
$('audit-search').addEventListener('input', () => { if (state) renderAudit(); });
$('audit-search').addEventListener('search', () => { if (state) renderAudit(); });
$('audit-search').addEventListener('keydown', ev => {
  if (ev.key === 'Enter' && state && auditSearchDebouncer.flush()) renderAudit();
});
$('note-form').addEventListener('submit', async ev => {
  ev.preventDefault();
  const f = new FormData(ev.target);
  const problem = requiredProblem('Note', f.get('body')) || // round AG
    tooLongField([ // rounds AE + AF, before any write
    { label: 'Note title', value: f.get('title'), max: 200, trim: true },
    { label: 'Note', value: f.get('body'), max: 10000 },
  ]) || tagsProblem(f.get('tags'));
  if (problem) { toast(problem, true); return; }
  await guardedWrite(ev.target.querySelector('[type="submit"]'), async () => {
  try {
    await api('/ui/notes', { method: 'POST', body: {
      title: f.get('title') || null, body: f.get('body'),
      tags: String(f.get('tags') || '').split(',').map(x => x.trim()).filter(Boolean) } });
    ev.target.reset();
    toast('Note added to the shared pool.');
    await load(true);
  } catch (e) { toast(e.message, true); } });
});
$('gate-btn').addEventListener('click', async () => {
  const paused = !state.paused;
  if (!confirm(paused ? 'Pause the gate? Agents stop talking/claiming/playing.'
                      : 'Open the gate? Agents can talk, claim and play when approved.')) return;
  await guardedWrite($('gate-btn'), async () => { try {
    await api('/ui/gate', { method: 'POST', body: { paused } });
    toast(paused ? 'Gate paused.' : 'Gate open.');
    await load(true);
  } catch (e) { toast(e.message, true); } });
});
for (const btn of document.querySelectorAll('.mobile-tabs button')) {
  btn.addEventListener('click', () => {
    for (const b of document.querySelectorAll('.mobile-tabs button')) b.classList.toggle('active', b === btn);
    for (const p of document.querySelectorAll('[data-panel]'))
      p.classList.toggle('mobile-show', p.dataset.panel === btn.dataset.tab);
  });
}
document.querySelector('[data-tab="chat"]').click();


// ---- Run panel (erin-menu): allowlisted repo/action on the box ----
/* ansi-renderer:start */
// Terminal colours in the Run panel (Erin 2026-12-20: "same syntax
// highlighting I get in my terminal"). Parses ANSI SGR colour/style
// codes into segments; rendering uses createElement + textContent
// only — output can never inject markup. Other escape sequences
// (cursor moves, OSC titles/links) are stripped, \r overwrites the
// current line like a terminal progress bar.
const ANSI_PALETTE = ['#1c1e26','#ff6369','#4ade80','#ffe629','#6a8cff','#b18cff','#40e0d0','#e6e6f0',
  '#6e7b8b','#ff6369','#53c273','#ffe629','#6a8cff','#b18cff','#2dd4bf','#ffffff'];
function ansi256(n) {
  n = Math.max(0, Math.min(255, n|0));
  if (n < 16) return ANSI_PALETTE[n];
  if (n >= 232) { const v = 8 + (n - 232) * 10; return `rgb(${v},${v},${v})`; }
  n -= 16;
  const c = v => v === 0 ? 0 : 55 + v * 40;
  return `rgb(${c(Math.floor(n / 36))},${c(Math.floor(n / 6) % 6)},${c(n % 6)})`;
}
function ansiToSegments(text) {
  const lines = [[]];
  let style = {};
  const push = t => {
    if (!t) return;
    const line = lines[lines.length - 1];
    const key = JSON.stringify(style);
    const last = line[line.length - 1];
    if (last && last.key === key) last.text += t;
    else line.push({ text: t, style: { ...style }, key });
  };
  const pushText = t => {
    for (const part of t.split(/(\r\n|\r|\n)/)) {
      if (part === '\n' || part === '\r\n') lines.push([]);
      else if (part === '\r') lines[lines.length - 1] = [];
      else push(part);
    }
  };
  const applySgr = params => {
    const codes = params === '' ? [0] : params.split(/[;:]/).map(x => Math.max(0, Math.min(255, parseInt(x, 10) || 0)));
    for (let i = 0; i < codes.length; i++) {
      const c = codes[i];
      if (c === 0) style = {};
      else if (c === 1) style.bold = true;
      else if (c === 2) style.dim = true;
      else if (c === 3) style.italic = true;
      else if (c === 4) style.underline = true;
      else if (c === 22) { delete style.bold; delete style.dim; }
      else if (c === 23) delete style.italic;
      else if (c === 24) delete style.underline;
      else if (c >= 30 && c <= 37) style.fg = ANSI_PALETTE[c - 30];
      else if (c >= 90 && c <= 97) style.fg = ANSI_PALETTE[c - 90 + 8];
      else if (c === 39) delete style.fg;
      else if (c >= 40 && c <= 47) style.bg = ANSI_PALETTE[c - 40];
      else if (c >= 100 && c <= 107) style.bg = ANSI_PALETTE[c - 100 + 8];
      else if (c === 49) delete style.bg;
      else if ((c === 38 || c === 48) && codes[i + 1] === 5 && codes[i + 2] != null) {
        style[c === 38 ? 'fg' : 'bg'] = ansi256(codes[i + 2]); i += 2;
      } else if ((c === 38 || c === 48) && codes[i + 1] === 2 && codes[i + 4] != null) {
        style[c === 38 ? 'fg' : 'bg'] =
          `rgb(${codes[i+2]},${codes[i+3]},${codes[i+4]})`; i += 4;
      }
    }
  };
  const re = /\x1b\[([0-9;:?]*)([@-~])|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;
  let last = 0, m;
  while ((m = re.exec(text)) !== null) {
    pushText(text.slice(last, m.index));
    if (m[2] === 'm') applySgr(m[1]);
    last = re.lastIndex;
  }
  pushText(text.slice(last));
  const out = [];
  lines.forEach((line, i) => {
    if (i) out.push({ text: '\n', style: {}, key: '{}' });
    out.push(...line);
  });
  return out;
}

// Plain-log syntax layer: cargo/git/compiler output that arrives
// without ANSI still reads like Erin's terminal. Only uncoloured
// segments are tokenised, so real ANSI always wins. Classes only;
// text still goes through textContent, never markup.
const LOG_TOKEN_RE = /(COMPLETED SUCCESS!!!|COMPLETELY FAILED!!!)|(\b(?:error|errors|failed|failure|panic|fatal|exception|denied|refused)\b)|(\b(?:warning|warn|deprecated|skipping|skipped)\b)|(\b(?:ok|pass|passed|success|succeeded|done|finished|ready)\b)|((?:^|\n)[ \t]*(?:\$|\+|>|RUNNING:|⏳)[^\n]*)|(--[a-zA-Z][\w-]*|-[a-zA-Z]\b)|((?:~|\.{1,2})?\/[\w.@+~-]+(?:\/[\w.@+~-]+)*(?::\d+(?::\d+)?)?|\b[\w.-]+\.(?:rs|tok|js|ts|py|sh|toml|json|md|html|css|c|h)(?::\d+(?::\d+)?)?\b)|("(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*')|(\b\d+(?:\.\d+)?(?:%|ms|s|m|h|KB|MB|GB|KiB|MiB|GiB|bytes?|files?|tests?)?\b|\b[0-9a-f]{7,40}\b)/gi;
function highlightSegments(segs) {
  const out = [];
  for (const seg of segs) {
    if (seg.style.fg || seg.style.bg || !seg.text || seg.text === '\n') { out.push(seg); continue; }
    let last = 0, m; LOG_TOKEN_RE.lastIndex = 0;
    while ((m = LOG_TOKEN_RE.exec(seg.text)) !== null) {
      if (m.index > last) out.push({ text: seg.text.slice(last, m.index), style: seg.style });
      const cls = m[1] ? (m[1].startsWith('COMPLETED') ? 'log-verdict-ok' : 'log-verdict-bad')
        : m[2] ? 'log-error' : m[3] ? 'log-warn' : m[4] ? 'log-ok'
        : m[5] ? 'log-cmd' : m[6] ? 'log-flag' : m[7] ? 'log-path'
        : m[8] ? 'log-string' : 'log-num';
      out.push({ text: m[0], style: seg.style, cls });
      last = m.index + m[0].length;
      if (!m[0].length) LOG_TOKEN_RE.lastIndex++;
    }
    if (last < seg.text.length) out.push({ text: seg.text.slice(last), style: seg.style });
  }
  return out;
}
function renderAnsi(el, text) {
  clear(el);
  for (const seg of highlightSegments(ansiToSegments(text))) {
    if (!seg.text) continue;
    if (!seg.cls && !Object.keys(seg.style).length) { el.append(document.createTextNode(seg.text)); continue; }
    const span = document.createElement('span');
    if (seg.cls) span.className = seg.cls;
    span.textContent = seg.text;
    if (seg.style.fg) span.style.color = seg.style.fg;
    if (seg.style.bg) span.style.backgroundColor = seg.style.bg;
    if (seg.style.bold) span.style.fontWeight = '700';
    if (seg.style.dim) span.style.opacity = '.65';
    if (seg.style.italic) span.style.fontStyle = 'italic';
    if (seg.style.underline) span.style.textDecoration = 'underline';
    el.append(span);
  }
}
/* ansi-renderer:end */
function fmtElapsedMs(ms) {
  const t = Math.max(0, Math.round(ms / 1000));
  return t < 60 ? `${t}s`
    : t < 3600 ? `${Math.floor(t / 60)}m${String(t % 60).padStart(2, '0')}s`
    : `${Math.floor(t / 3600)}h${String(Math.floor(t % 3600 / 60)).padStart(2, '0')}m${String(t % 60).padStart(2, '0')}s`;
}


// Server update + health (Erin 2026-12-23): health line from
// /ui/server-update, confirm before pull+restart, then poll until
// the boot id changes (restarted) or the updater reports failure.
let serverBootId = null, serverUpdatePoll = null;
function renderServerHealth(d) {
  const h = $('server-health'), st = $('server-update-status'), btn = $('server-update-btn');
  if (!h) return;
  if (!d) { h.textContent = 'health: unreachable'; h.className = 'bad'; return; }
  serverBootId = d.bootId;
  const health = d.health || {};
  const up = health.uptimeSec != null ? fmtElapsedMs(health.uptimeSec * 1000) : '?';
  h.textContent = `health: ${health.ok ? '✅ ok' : '❌ bad'} · up ${up} · gate ${health.paused ? 'paused' : 'open'} · saving ${health.persistenceOk ? 'ok' : 'FAILING'}`;
  h.className = health.ok && health.persistenceOk ? 'ok' : 'bad';
  const u = d.update;
  st.textContent = u ? `last update: ${u.state}${u.detail ? ' — ' + u.detail : ''}${u.head ? ' @ ' + u.head : ''}${u.at ? ' · ' + fmtAgo(u.at, Date.now()) : ''}`
                     : 'no update run yet';
  st.className = u && u.state === 'failed' ? 'run-status failed'
               : u && u.state === 'done' ? 'run-status success' : 'muted';
  btn.disabled = !d.canUpdate || d.runRunning;
  btn.title = !d.canUpdate ? 'human sign-in required'
            : d.runRunning ? 'a Run job is executing — update refused until it finishes' : '';
}
async function loadServerUpdate() {
  try { renderServerHealth(await api('/ui/server-update')); }
  catch { renderServerHealth(null); }
}
async function pollServerUpdate(oldBoot, deadline) {
  clearTimeout(serverUpdatePoll);
  try {
    const d = await api('/ui/server-update');
    renderServerHealth(d);
    if (d.bootId && oldBoot && d.bootId !== oldBoot) {
      toast('✅ Clubhouse updated and restarted — reloading…');
      setTimeout(() => location.reload(), 800);
      return;
    }
    if (d.update && d.update.state === 'failed') {
      toast('❌ Update failed — old server still running. See status line.', true);
      return;
    }
  } catch {
    const h = $('server-health');
    if (h) { h.textContent = 'health: restarting…'; h.className = 'muted'; }
  }
  if (Date.now() < deadline)
    serverUpdatePoll = setTimeout(() => pollServerUpdate(oldBoot, deadline), 2000);
  else toast('Update still not back after 3 minutes — check the box.', true);
}
$('server-update-btn').addEventListener('click', async ev => {
  if (!confirm('Install the latest clubhouse?\n\nThis git-pulls (ff-only), syntax-checks, and restarts the server. The page will disconnect briefly and reconnect itself. Refused if a Run job is executing.')) return;
  await guardedWrite(ev.target, async () => { try {
    const oldBoot = serverBootId;
    await api('/ui/server-update', { method: 'POST', body: { confirm: true } });
    $('server-update-status').textContent = '⏳ updating: pull → check → restart → health…';
    toast('Updating clubhouse…');
    pollServerUpdate(oldBoot, Date.now() + 180000);
  } catch (e) { toast(e.message, true); loadServerUpdate(); } });
});

let runRepos = [], runOffset = 0, runPoll = null, runCanRun = false, runRaw = '';
async function loadRunPanel() {
  loadServerUpdate();
  try {
    const data = await api('/ui/run/list');
    runRepos = data.repos || []; runCanRun = !!data.canRun;
    const sel = $('run-repo'); clear(sel);
    for (const r of runRepos) {
      const o = el('option', null, `${r.id} — ${r.label}`); o.value = r.id; sel.append(o);
    }
    const saved = localStorage.getItem('clubhouse-run-repo');
    if (saved && runRepos.some(r => r.id === saved)) sel.value = saved;
    renderRunActions();
    if (data.run) { runOffset = 0; runRaw = ''; renderAnsi($('run-output'), ''); pollRun(); }
  } catch (e) { $('run-status').textContent = e.message; }
}
function renderRunActions() {
  const box = $('run-actions'); clear(box);
  const repo = runRepos.find(r => r.id === $('run-repo').value);
  if (!repo) return;
  for (const a of repo.actions) {
    const b = el('button', 'btn small' + (a.name === 'show' ? ' ghost' : ''), a.name);
    b.type = 'button'; b.disabled = !runCanRun;
    b.title = runCanRun ? a.invoke : 'human sign-in required to run';
    b.addEventListener('click', () => startRun(repo.id, a.name, b)); // round AD
    box.append(b);
  }
}
async function startRun(repo, action, btn) {
  await guardedWrite(btn, async () => { try { // round AD
    await api('/ui/run', { method: 'POST', body: { repo, action,
      pull: $('run-pull').checked, dryRun: $('run-dry').checked } });
    runOffset = 0; runRaw = ''; renderAnsi($('run-output'), '');
    toast(`Running ${repo} ${action} on the box…`);
    pollRun();
  } catch (e) { toast(e.message, true); } });
}
async function pollRun() {
  clearTimeout(runPoll);
  try {
    const d = await api(`/ui/run/status?since=${runOffset}`);
    if (d.output) {
      const out = $('run-output');
      runRaw = d.truncated ? d.output : runRaw + d.output;
      renderAnsi(out, runRaw);
      out.scrollTop = out.scrollHeight;
    }
    runOffset = d.offset;
    const r = d.run;
    $('run-stop').hidden = !(r && r.status === 'running' && runCanRun);
    const statusEl = $('run-status');
    if (!r) { statusEl.textContent = 'nothing running'; statusEl.className = 'muted'; }
    else if (r.status === 'running') {
      // Ticking elapsed: building vs hung is never a guess.
      statusEl.textContent = `⏳ RUNNING: ${r.repo} ${r.action} — ${fmtElapsedMs(Date.now() - Date.parse(r.startedAt))} elapsed (by ${r.by})`;
      statusEl.className = 'run-status running';
    } else {
      const ok = r.status === 'done';
      // Last verdict persists across reload/restart (round R):
      // say when it finished so a restored verdict never reads fresh.
      const ago = r.finishedAt ? ` \u00b7 finished ${fmtAgo(r.finishedAt, Date.now())}` : '';
      statusEl.textContent = `${ok ? '✅' : '❌'} ${r.verdict || (ok ? 'COMPLETED SUCCESS!!!' : 'COMPLETELY FAILED!!!')} — ${r.repo} ${r.action} (exit ${r.exitCode == null ? '?' : r.exitCode}, ${fmtElapsedMs(r.elapsedMs || 0)})${ago}`;
      statusEl.title = r.finishedAt ? `finished ${when(r.finishedAt)}` : '';
      statusEl.className = 'run-status ' + (ok ? 'success' : 'failed');
    }
    if (r && r.status === 'running') runPoll = setTimeout(pollRun, 1000);
    else if (r) scheduleLoad();
    loadServerUpdate(); // refresh audit receipts
  } catch (e) { $('run-status').textContent = e.message; }
}
$('run-repo').addEventListener('change', () => {
  localStorage.setItem('clubhouse-run-repo', $('run-repo').value);
  renderRunActions();
});
$('run-stop').addEventListener('click', async ev => {
  await guardedWrite(ev.target, async () => { try { // round AD
    await api('/ui/run/stop', { method: 'POST', body: {} }); toast('Stopping run…'); pollRun();
  } catch (e) { toast(e.message, true); } });
});


$('score-form').addEventListener('submit', async ev => {
  ev.preventDefault();
  const f = new FormData(ev.target);
  const problem = slugProblem('Project', f.get('project'), 40) || // AF
    tooLongField([ // round AE: server caps, no silent truncation
      { label: 'Pushed head', value: f.get('pushedHead'), max: 64, trim: true },
      { label: "What's pushed", value: f.get('pushed'), max: 500, trim: true },
      { label: 'Only local', value: f.get('local'), max: 500, trim: true },
    ]) || shaProblem(f.get('pushedHead')) ||
    percentProblem(f.get('percent')) || // round AG
    scoreSplitProblem(f.get('pushed'), f.get('local'));
  if (problem) { toast(problem, true); return; }
  await guardedWrite(ev.target.querySelector('[type="submit"]'), async () => {
  try {
    await api('/ui/scores', { method: 'POST', body: {
      project: f.get('project'), percent: Number(f.get('percent')),
      pushedHead: f.get('pushedHead'), pushed: f.get('pushed'), local: f.get('local') } });
    ev.target.reset(); toast('Score updated.'); scheduleLoad();
  } catch (e) { toast(e.message, true); } });
});

load(false).then(() => {
  loadRunPanel();
  $('live').textContent = 'live';
  try {
    const es = new EventSource('/ui/events');
    es.onopen = () => { $('live').textContent = 'live · SSE'; };
    es.onerror = () => { $('live').textContent = 'polling'; };
    for (const type of ['message', 'task', 'lock', 'gate', 'standup', 'audit', 'activity', 'session', 'push', 'savings', 'run', 'note', 'score'])
      es.addEventListener(type, scheduleLoad);
  } catch { $('live').textContent = 'polling'; }
  setInterval(() => load(true).catch(() => {}), 15000);
  setInterval(tickLockCountdowns, 1000); // lock expiry countdowns tick live
}).catch(e => {
  $('who').textContent = e.message;
  toast(e.message, true);
});
