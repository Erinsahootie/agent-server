// Tiny client an agent can drive. const c = new Client(url, token)
// Field caps mirror server.js (rounds AI/AJ, 2026-12-22): over-cap
// text is refused locally with counts, never truncated, and no
// request is sent — the server refuses the same fields as backstop.
// Round BH (2026-12-22): every interpolated path segment and
// query value is encodeURIComponent'd — a room/id/lane/since
// containing '/', '?' or '&' used to rewrite the route or smuggle
// query params (messages(room, 'x&limit=1')) instead of naming
// one record; the server then refused or, worse, answered a
// different question than the caller asked.
// Round BL (2026-12-22): strict shapes locally, mirroring BK/BL on
// the server. reportPush opts could override lane/sha after they
// were checked ({lane:'risky'} reported into another lane), typo'd
// entry/filter keys vanished into the request, and ill-typed query
// values were dropped (tasks(false) = whole board) or coerced.
// Unknown keys and ill-typed values refuse locally, no request sent.
// Round AL (2026-12-22): the remaining write methods (postTask,
// standup, addNote, updateScore, reportSavings) mirror their
// length caps the same way. Length only — slug/required/role
// rules stay server-side, so their status codes are unchanged.
const INTENT_MAX = 500, REPORT_MAX = 10000;
const MESSAGE_MAX = 10000, THREAD_MAX = 200, SEED_MAX = 64, LANE_MAX = 40;
const TASK_TITLE_MAX = 500, TASK_NOTES_MAX = 10000;
const STANDUP_LIST_MAX = 20, STANDUP_ENTRY_MAX = 500, STANDUP_PLAN_MAX = 10000;
const NOTE_TITLE_MAX = 200, NOTE_BODY_MAX = 10000, NOTE_TAGS_MAX = 10, NOTE_TAG_MAX = 40;
const SCORE_FIELD_MAX = { name: 60, scope: 300, pushedHead: 64,
  pushed: 500, local: 500, evidence: 500, proofsOwed: 500 };
const TOOL_MAX = 40, SAVINGS_TASK_MAX = 200;
function assertText(name, v, max, required) {
  if (v == null) {
    if (required) throw new Error(`${name} string required — refused locally, no request sent`);
    return;
  }
  if (typeof v !== 'string')
    throw new Error(`${name} string required — refused locally, no request sent`);
  if (required && !v.trim())
    throw new Error(`${name} string required — refused locally, no request sent`);
  if (v.length > max)
    throw new Error(`${name} too long (${v.length} / ${max} chars, trim ${v.length - max}) — refused locally, never truncated, no request sent`);
}
// Server caps these on the trimmed value; non-strings pass
// through so the server's own type error/status stands.
function assertTrimmed(name, v, max) {
  if (typeof v !== 'string') return;
  const n = v.trim().length;
  if (n > max)
    throw new Error(`${name} too long (${n} / ${max} chars, trim ${n - max}) — refused locally, never truncated, no request sent`);
}
function assertRaw(name, v, max) { // server caps raw length (notes/body)
  if (typeof v === 'string' && v.length > max)
    throw new Error(`${name} too long (${v.length} / ${max} chars, trim ${v.length - max}) — refused locally, never truncated, no request sent`);
}
function assertListCaps(name, v) { // mirrors server asList + standupListProblem lengths
  const list = Array.isArray(v) ? v.map(String) : (v ? [String(v)] : []);
  if (list.length > STANDUP_LIST_MAX)
    throw new Error(`${name} too many entries (${list.length} / ${STANDUP_LIST_MAX}, trim ${list.length - STANDUP_LIST_MAX}) — refused locally, never truncated, no request sent`);
  for (const item of list) assertTrimmed(name + ' entry', item, STANDUP_ENTRY_MAX);
}
function assertLane(lane) {
  const l = String(lane || '').trim().toLowerCase();
  if (l.length > LANE_MAX || !/^[a-z0-9][a-z0-9-_]*$/.test(l))
    throw new Error(`lane slug required (${LANE_MAX} chars max) — refused locally, no request sent`);
}
// Round BL helpers: known keys only, ids/query values typed.
function assertEntry(name, v, allowed) {
  if (!v || typeof v !== 'object' || Array.isArray(v))
    throw new Error(`${name} object required — refused locally, no request sent`);
  for (const k of Object.keys(v))
    if (!allowed.includes(k))
      throw new Error(`unknown ${name} field ${k} (allowed: ${allowed.join(', ')}) — refused locally, no request sent`);
  return v;
}
function assertId(name, v) {
  if (typeof v !== 'string' || !v.trim())
    throw new Error(`${name} string required — refused locally, no request sent`);
}
function assertQueryText(name, v) { // undefined = absent; anything else typed
  if (v != null && (typeof v !== 'string' || !v.trim())) // null = absent idiom
    throw new Error(`${name} string required — refused locally, no request sent`);
}
function assertLimit(v) {
  if (v == null) return; // null = absent idiom
  const ok = Number.isInteger(v) || (typeof v === 'string' && /^-?\d+$/.test(v));
  if (!ok) throw new Error('limit integer required — refused locally, no request sent');
}
function filterQuery(name, filters, allowed) {
  assertEntry(name, filters, allowed);
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(filters)) {
    if (v === undefined) continue;
    if (k === 'limit') { assertLimit(v); q.set(k, String(v)); continue; }
    assertQueryText(k, v); q.set(k, v);
  }
  return q;
}
class Client {
  constructor(url, token) {
    // Round BL: a path/query in the base URL silently rewrote every
    // route; a blank/whitespace token could only ever 401.
    let u;
    try { u = new URL(url); } catch { throw new Error('client url must be an origin like http://localhost:8766'); }
    if (!['http:', 'https:'].includes(u.protocol) || u.search || u.hash ||
        !['', '/'].includes(u.pathname))
      throw new Error('client url must be an origin like http://localhost:8766 (no path/query)');
    if (typeof token !== 'string' || !token.trim() || /\s/.test(token))
      throw new Error('client token string required (no whitespace)');
    this.url = u.origin; this.token = token;
  }
  async req(method, route, bodyObj) {
    const res = await fetch(this.url + route, {
      method, headers: { 'content-type': 'application/json', authorization: `Bearer ${this.token}` },
      body: bodyObj ? JSON.stringify(bodyObj) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`${method} ${route} -> ${res.status}: ${data.error || JSON.stringify(data)}`);
    return data;
  }
  whoami() { return this.req('GET', '/whoami'); }
  rooms() { return this.req('GET', '/rooms'); }
  async say(room, body, thread) {
    assertId('room', room);
    assertText('message', body, MESSAGE_MAX, true);
    assertText('thread', thread, THREAD_MAX);
    return this.req('POST', `/rooms/${encodeURIComponent(room)}/messages`, { body, thread });
  }
  messages(room, since) { assertId('room', room); assertQueryText('since', since);
    const q = new URLSearchParams({ ...(since && { since }) });
    return this.req('GET', `/rooms/${encodeURIComponent(room)}/messages${q.size ? '?' + q : ''}`); }
  async createSession(game, seed, room, seats) {
    assertId('game', game); assertId('room', room);
    if (seats !== undefined && (!seats || typeof seats !== 'object' || Array.isArray(seats)))
      throw new Error('seats object required — refused locally, no request sent');
    if (seed != null && (typeof seed !== 'string' &&
        !(typeof seed === 'number' && Number.isFinite(seed)) ||
        String(seed).length > SEED_MAX))
      throw new Error(`seed too long (${String(seed).length} / ${SEED_MAX} chars) — refused locally, never truncated, no request sent`);
    return this.req('POST', '/sessions', { game, seed, room, seats });
  }
  session(id) { assertId('session id', id); return this.req('GET', `/sessions/${encodeURIComponent(id)}`); }
  replay(id) { assertId('session id', id); return this.req('GET', `/sessions/${encodeURIComponent(id)}/replay`); }
  async act(id, action) {
    assertId('session id', id);
    if (!action || typeof action !== 'object' || Array.isArray(action))
      throw new Error('action object required — refused locally, no request sent');
    assertText('say', action && action.say, MESSAGE_MAX);
    return this.req('POST', `/sessions/${encodeURIComponent(id)}/actions`, { action });
  }
  heartbeat() { return this.req('POST', '/presence', {}); } // also extends my claims/locks (not while gate paused, round AP)
  // Worker checklist heartbeat: one tiny POST per step, no streaming.
  async activity(label, opts = {}) {
    assertEntry('activity opts', opts, ['worker', 'status', 'lane', 'taskId']);
    assertText('label', label, 160, true);
    assertText('worker', opts.worker, 80);
    if (opts.lane != null) assertLane(opts.lane);
    assertText('taskId', opts.taskId, 64);
    return this.req('POST', '/activity', { label, ...opts });
  }
  activityLog(limit, agent) { assertLimit(limit); assertQueryText('agent', agent);
    const q = new URLSearchParams({ ...(limit != null && { limit }), ...(agent && { agent }) });
    return this.req('GET', `/activity${q.size ? '?' + q : ''}`); }
  // coordination: humans feed tasks, agents claim; lane locks before pushing
  tasks(status, lane) { assertQueryText('status', status); assertQueryText('lane', lane);
    const q = new URLSearchParams({ ...(status && {status}), ...(lane && {lane}) }); return this.req('GET', `/tasks${q.size ? '?' + q : ''}`); }
  async postTask(task) { // human role only
    assertEntry('task', task, ['title', 'lane', 'project', 'priority', 'notes']);
    assertTrimmed('title', task && task.title, TASK_TITLE_MAX);
    assertRaw('notes', task && task.notes, TASK_NOTES_MAX);
    return this.req('POST', '/tasks', task);
  }
  async claimTask(id, intent, ttlMs, baseSha) {
    assertId('task id', id);
    assertText('intent', intent, INTENT_MAX);
    return this.req('POST', `/tasks/${encodeURIComponent(id)}/claim`, { intent, ttlMs, baseSha });
  }
  taskHeartbeat(id) { assertId('task id', id); return this.req('POST', `/tasks/${encodeURIComponent(id)}/heartbeat`, {}); }
  releaseTask(id) { assertId('task id', id); return this.req('POST', `/tasks/${encodeURIComponent(id)}/release`, {}); }
  async completeTask(id, report, sha) {
    assertId('task id', id);
    assertText('report', report, REPORT_MAX);
    return this.req('POST', `/tasks/${encodeURIComponent(id)}/complete`, { report, sha });
  }
  revokeTask(id) { assertId('task id', id); return this.req('POST', `/tasks/${encodeURIComponent(id)}/revoke`, {}); } // human role only
  locks() { return this.req('GET', '/locks'); }
  // headSha: the head you are reconciling onto — the other side sees staleness
  async acquireLock(lane, intent, ttlMs, headSha) {
    assertLane(lane);
    assertText('intent', intent, INTENT_MAX, true);
    return this.req('POST', `/locks/${encodeURIComponent(lane)}/acquire`, { intent, ttlMs, headSha });
  }
  checkLock(lane, headSha) { assertLane(lane); return this.req('POST', `/locks/${encodeURIComponent(lane)}/check`, { headSha }); } // call before pushing
  lockHeartbeat(lane, headSha) { assertLane(lane); return this.req('POST', `/locks/${encodeURIComponent(lane)}/heartbeat`, { headSha }); }
  async reportPush(lane, sha, opts = {}) {
    assertLane(lane);
    // Round BL: opts spread used to override the checked lane/sha.
    assertEntry('push opts', opts, ['intent', 'report', 'detail', 'taskId']);
    if (opts.report != null && opts.detail != null && opts.report !== opts.detail)
      throw new Error('report/detail disagree — refused locally, no request sent');
    assertText('intent', opts.intent, INTENT_MAX);
    assertText('report', opts.report, REPORT_MAX);
    assertText('detail', opts.detail, REPORT_MAX);
    assertText('taskId', opts.taskId, 64);
    return this.req('POST', '/pushes', { lane, sha, ...opts });
  }
  pushes(filters = {}) { const q = filterQuery('push filters', filters, ['lane', 'agent', 'event', 'since', 'q', 'limit']); return this.req('GET', `/pushes${q.size ? '?' + q : ''}`); }
  audit(filters = {}) { const q = filterQuery('audit filters', filters, ['lane', 'agent', 'event', 'since', 'q', 'limit']); return this.req('GET', `/audit${q.size ? '?' + q : ''}`); } // {lane,agent,event,since,limit}
  releaseLock(lane) { assertLane(lane); return this.req('POST', `/locks/${encodeURIComponent(lane)}/release`, {}); }
  revokeLock(lane) { assertLane(lane); return this.req('POST', `/locks/${encodeURIComponent(lane)}/revoke`, {}); } // human role only
  async standup(entry) {
    assertEntry('standup', entry, ['date', 'plan', 'priorities',
      'intendedPushes', 'pushesIntended', 'blockers']);
    assertRaw('plan', entry && entry.plan, STANDUP_PLAN_MAX);
    assertListCaps('priorities', entry && entry.priorities);
    assertListCaps('intendedPushes', entry && (entry.intendedPushes || entry.pushesIntended));
    assertListCaps('blockers', entry && entry.blockers);
    return this.req('POST', '/standup', entry);
  }
  standupSummary(date) { assertQueryText('date', date);
    const q = new URLSearchParams({ ...(date && { date }) });
    return this.req('GET', `/standup/summary${q.size ? '?' + q : ''}`); }
  // tok-tool savings: identity from token; server posts the room line too
  async reportSavings(entry) { // {tool,task,rawTokens,outTokens,estimated?,room?}
    assertEntry('savings', entry, ['agent', 'agentId', 'from', 'tool', 'task',
      'rawTokens', 'outTokens', 'estimated', 'postMessage', 'room']);
    assertTrimmed('tool', entry && entry.tool, TOOL_MAX);
    assertTrimmed('task', entry && entry.task, SAVINGS_TASK_MAX);
    return this.req('POST', '/savings', entry);
  }
  savings(limit) { assertLimit(limit);
    const q = new URLSearchParams({ ...(limit != null && { limit }) });
    return this.req('GET', `/savings${q.size ? '?' + q : ''}`); }
  // shared notes pool: append-only, author from token
  notes(q, tag) { assertQueryText('q', q); assertQueryText('tag', tag);
    const p = new URLSearchParams({ ...(q && {q}), ...(tag && {tag}) });
    return this.req('GET', `/notes${p.size ? '?' + p : ''}`); }
  async addNote(note) { // {title?,body,tags?}
    assertEntry('note', note, ['author', 'title', 'body', 'tags']);
    assertTrimmed('title', note && note.title, NOTE_TITLE_MAX);
    assertRaw('body', note && note.body, NOTE_BODY_MAX);
    const raw = Array.isArray(note && note.tags) ? note.tags
      : (typeof (note && note.tags) === 'string' ? note.tags.split(',') : []);
    const tags = [...new Set(raw.map(t => String(t).trim().toLowerCase()).filter(Boolean))];
    if (tags.length > NOTE_TAGS_MAX)
      throw new Error(`tags too many entries (${tags.length} / ${NOTE_TAGS_MAX}, trim ${tags.length - NOTE_TAGS_MAX}) — refused locally, never truncated, no request sent`);
    for (const t of tags) assertRaw('tag', t, NOTE_TAG_MAX);
    return this.req('POST', '/notes', note);
  }
  // completion scoreboard: local vs pushed, append-only, author from token
  scores(limit) { assertLimit(limit);
    const q = new URLSearchParams({ ...(limit != null && { limit }) });
    return this.req('GET', `/scores${q.size ? '?' + q : ''}`); }
  async updateScore(entry) { // {project,percent,pushedHead?,pushed,local,scope?,evidence?,proofsOwed?}
    assertEntry('score', entry, ['author', 'project', 'percent', 'name',
      'scope', 'pushedHead', 'pushed', 'local', 'evidence', 'proofsOwed']);
    for (const [k, max] of Object.entries(SCORE_FIELD_MAX))
      assertTrimmed(k, entry && entry[k], max);
    return this.req('POST', '/scores', entry);
  }
}
module.exports = { Client, INTENT_MAX, REPORT_MAX, MESSAGE_MAX, THREAD_MAX, SEED_MAX, LANE_MAX,
  TASK_TITLE_MAX, TASK_NOTES_MAX, STANDUP_LIST_MAX, STANDUP_ENTRY_MAX, STANDUP_PLAN_MAX,
  NOTE_TITLE_MAX, NOTE_BODY_MAX, NOTE_TAGS_MAX, NOTE_TAG_MAX, SCORE_FIELD_MAX,
  TOOL_MAX, SAVINGS_TASK_MAX };
