#!/usr/bin/env node
// Agent server prototype: project rooms + turn-based games for two agents,
// gated by humans. Node stdlib only — runs in sandbox and on Joel's box.
// Config (humans edit via admin.js): config.json {adminTokenHash, agents:{id:{name,role,tokenHash}}}
// State: data.json {gate:{paused}, rooms:{}, messages:[], sessions:{}, presence:{},
//                   tasks:{}, locks:{}, standup:[], audit:[], activity:[], savings:[], notes:[], scores:[], createdAt,
//                   lastRun:{...run, output tail} — last Run verdict survives reload + restart (round R)}
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');
const { spawn, execFile } = require('child_process');
const { GAMES, validateAction } = require('./games/adapters');

// Round BL (2026-12-22): env strictness. PORT=abc was not a port at
// all — Node listen(string) opens a unix socket at that path, so a
// typo'd PORT booted "successfully" where no client could reach it;
// empty CONFIG/DATA/HOST silently fell back to defaults, writing a
// different data.json than the operator named. Set-but-invalid now
// refuses at boot, loudly, before any file is touched. Unset keeps
// the documented default.
const envPath = (name, dflt) => {
  const v = process.env[name];
  if (v == null) return dflt;
  if (!v.trim()) throw new Error(`${name} is set but empty — unset it or give a path`);
  return v;
};
const PORT = (() => {
  const v = process.env.PORT;
  if (v == null) return 8766;
  if (!/^\d+$/.test(v) || +v < 1 || +v > 65535)
    throw new Error(`PORT must be an integer 1-65535, not ${JSON.stringify(v)}`);
  return +v;
})();
// Bind loopback by default; deployment sets HOST to the Tailscale IP
// (see DEPLOY.md) so the clubhouse is tailnet-only, never public.
const HOST = envPath('HOST', '127.0.0.1');
if (/\s/.test(HOST)) throw new Error(`HOST must be one address, not ${JSON.stringify(HOST)}`);
const DIR = __dirname;
const CONFIG_PATH = envPath('AGENT_SERVER_CONFIG', path.join(DIR, 'config.json'));
const DATA_PATH = envPath('AGENT_SERVER_DATA', path.join(DIR, 'data.json'));

const sha = s => crypto.createHash('sha256').update(String(s)).digest('hex');
// Round AT (2026-12-22): timing-safe token compare. Stored hashes were
// compared with === (early-exit on first differing byte). Re-hash both
// sides to fixed 32-byte digests and timingSafeEqual those, so neither
// content nor stored length leaks through compare time; callers also
// scan every agent instead of returning at the first match.
const hashEq = (a, b) => typeof a === 'string' && typeof b === 'string' &&
  !!a && !!b && crypto.timingSafeEqual(
    crypto.createHash('sha256').update(a).digest(),
    crypto.createHash('sha256').update(b).digest());
// Round AO (2026-12-22): dynamic-key lookups must be own-property
// only. Inherited keys were live holes: room/task/session
// '__proto__'/'constructor' resolved to Object.prototype/the Object
// constructor (500s, a room-less message stored, status written
// onto the global Object), and lane 'constructor' read as a lock
// held by nobody, forever. Non-string keys (['standup']) refuse
// too — no array/object key coercion into a real record.
const own = (obj, key) => obj != null && typeof key === 'string' &&
  Object.prototype.hasOwnProperty.call(obj, key) ? obj[key] : undefined;
// Round AQ (2026-12-22): a missing file is a quiet first run, but an
// unreadable/corrupt one must be LOUD. The old silent fallback then
// overwrote corrupt data.json at startup (fresh state save below),
// destroying the only copy. At startup a corrupt file is quarantined
// to <path>.corrupt-<stamp> before any fallback save can touch it;
// mid-run config reloads keep the last good config and warn once per
// distinct broken file (reload runs on every auth check).
const loadWarned = new Set();
const isObj = v => !!v && typeof v === 'object' && !Array.isArray(v);

// Round BI (2026-12-22): duplicate JSON keys were last-wins silent —
// {"paused":true,"paused":false} opened the gate, a duplicated note
// body stored the second text, and a hand-edited config/data file
// with a repeated adminTokenHash/gate silently picked one. JSON.parse
// collapses duplicates before any check can see them, so scan the raw
// text (already known parseable) with an iterative state machine —
// recursion would stack-overflow on the deep nesting round AY refuses.
// Keys compare decoded, so "a" and "\u0061" are the same key.
function duplicateJsonKey(raw) { // -> duplicated key name | null
  const stack = []; // {obj, keys, expect: key|colon|value|comma}
  const afterValue = () => { if (stack.length) stack[stack.length - 1].expect = 'comma'; };
  let i = 0;
  while (i < raw.length) {
    const c = raw[i];
    if (c === ' ' || c === '\t' || c === '\n' || c === '\r') { i++; continue; }
    if (c === '{') { stack.push({ obj: true, keys: new Set(), expect: 'key' }); i++; continue; }
    if (c === '[') { stack.push({ obj: false, expect: 'value' }); i++; continue; }
    if (c === '}' || c === ']') { stack.pop(); afterValue(); i++; continue; }
    if (c === ':') { stack[stack.length - 1].expect = 'value'; i++; continue; }
    if (c === ',') { const t = stack[stack.length - 1];
      t.expect = t.obj ? 'key' : 'value'; i++; continue; }
    if (c === '"') {
      let j = i + 1;
      while (raw[j] !== '"') { if (raw[j] === '\\') j++; j++; }
      const top = stack[stack.length - 1];
      if (top && top.obj && top.expect === 'key') {
        const key = JSON.parse(raw.slice(i, j + 1));
        if (top.keys.has(key)) return key;
        top.keys.add(key); top.expect = 'colon';
      } else afterValue();
      i = j + 1; continue;
    }
    // number / true / false / null: consume to the next delimiter.
    while (i < raw.length && !',}] \t\n\r'.includes(raw[i])) i++;
    afterValue();
  }
  return null;
}
// Round AS (2026-12-22): startup shape guards. AQ handled unparseable
// files, but valid JSON with null/wrong-typed fields still crashed
// boot (rooms:null -> state.rooms.standup TypeError, clubhouse down)
// or auth (agents:{x:null} -> a.tokenHash TypeError on every check),
// and gate:null would have been one deref from failing open. Shape
// functions repair in memory and report every repair: containers
// reset to empty, null/non-object entries drop, valid siblings keep.
// Fail closed throughout: a broken gate is paused, a broken role is
// spectator (read-only), a broken token hash authenticates nobody.
function shapeConfig(v) {
  const problems = [], out = { adminTokenHash: null, agents: {} };
  if (v.adminTokenHash != null) {
    if (typeof v.adminTokenHash === 'string' && v.adminTokenHash)
      out.adminTokenHash = v.adminTokenHash;
    else problems.push('adminTokenHash is not a string (admin disabled)');
  }
  if ('agents' in v && !isObj(v.agents))
    problems.push('agents is not an object (all agents dropped)');
  for (const [id, a] of Object.entries(isObj(v.agents) ? v.agents : {})) {
    if (!isObj(a) || typeof a.tokenHash !== 'string' || !a.tokenHash) {
      problems.push(`agent ${id} has no usable tokenHash (dropped)`); continue;
    }
    const role = ['agent', 'human', 'spectator'].includes(a.role) ? a.role : null;
    if (!role) problems.push(`agent ${id} role ${JSON.stringify(a.role)} unknown (spectator)`);
    out.agents[id] = { name: typeof a.name === 'string' && a.name ? a.name : id,
      role: role || 'spectator', tokenHash: a.tokenHash };
  }
  return { value: out, problems };
}
function shapeState(v) {
  const problems = [], out = { ...v };
  if (!isObj(v.gate) || typeof v.gate.paused !== 'boolean') {
    problems.push('gate is missing/not an object (paused, fail closed)');
    out.gate = { paused: true };
  }
  for (const k of ['rooms', 'tasks', 'locks', 'sessions', 'presence']) {
    if (k in v && !isObj(v[k])) problems.push(`${k} is not an object (reset empty)`);
    out[k] = {};
    for (const [id, e] of Object.entries(isObj(v[k]) ? v[k] : {})) {
      // presence values are ISO strings; every other map holds records.
      const ok = k === 'presence' ? typeof e === 'string' : isObj(e);
      if (ok) out[k][id] = e;
      else problems.push(`${k}.${id} is not a ${k === 'presence' ? 'timestamp' : 'record'} (dropped)`);
    }
  }
  for (const k of ['messages', 'standup', 'audit', 'activity', 'savings', 'notes', 'scores']) {
    if (k in v && !Array.isArray(v[k])) problems.push(`${k} is not an array (reset empty)`);
    const list = Array.isArray(v[k]) ? v[k] : [];
    out[k] = list.filter(isObj);
    if (out[k].length !== list.length)
      problems.push(`${k} had ${list.length - out[k].length} non-record entr${list.length - out[k].length === 1 ? 'y' : 'ies'} (dropped)`);
  }
  // Record fields other routes deref unguarded (sort/push/includes):
  // missing is a legacy migration (quiet default), wrong type repairs.
  // Round BI (2026-12-22): AS repaired containers, but ill-typed
  // record *fields* still 500'd whole surfaces (notes tags:"pluto"
  // crashed search, scores name:42 crashed /health's sort, standup
  // blockers:"x" crashed the summary), lied (savings savedTokens:"100"
  // made the total the string "0100"), or held forever (a claim/lock
  // with claimExpiresAt/expiresAt:"never" never sweeps — a dead lane
  // no heartbeat can free). Repair every field a route derefs, loud
  // per record, fail closed: a claim without a holder+real expiry
  // reopens, a lock without one is dropped, an unknown-game session
  // drops (its snapshot would crash), a bogus session status goes
  // back to pending_approval, uncountable savings/score entries drop
  // rather than invent a number. Valid siblings keep untouched.
  const bad = (where, fields) => { if (fields.length)
    problems.push(`${where} fields repaired (${fields.join(', ')})`); };
  const isDate = v => typeof v === 'string' && !Number.isNaN(Date.parse(v));
  const slugOk = v => typeof v === 'string' && v.length <= 40 &&
    /^[a-z0-9][a-z0-9-_]*$/.test(v);
  // Present-but-wrong string field -> default, noted; absent -> quiet.
  const strField = (r, k, dflt, fields) => {
    if (typeof r[k] === 'string') return;
    if (k in r && r[k] != null) fields.push(k);
    r[k] = dflt;
  };
  const strOrNull = (r, k, fields) => {
    // Absent stays absent: audit receipts must survive a restart
    // byte-identical, not gain a row of nulls (round BI).
    if (!(k in r) || r[k] == null || typeof r[k] === 'string') return;
    fields.push(k); r[k] = null;
  };
  const strList = (r, k, fields) => {
    if (Array.isArray(r[k])) {
      const kept = r[k].filter(x => typeof x === 'string');
      if (kept.length !== r[k].length) fields.push(k);
      r[k] = kept; return;
    }
    if (k in r && r[k] != null) fields.push(k);
    r[k] = [];
  };
  for (const [id, r] of Object.entries(out.rooms)) {
    if (typeof r.id !== 'string' || !r.id) r.id = id;
    if (typeof r.title !== 'string' || !r.title) r.title = r.id;
    if ('allow' in r && !Array.isArray(r.allow)) {
      problems.push(`rooms.${id}.allow is not an array (emptied)`); r.allow = [];
    } else r.allow = (r.allow || []).filter(x => typeof x === 'string');
  }
  for (const [id, t] of Object.entries(out.tasks)) {
    const f = [];
    t.id = id;
    strField(t, 'title', '(untitled task)', f);
    if (!slugOk(t.lane)) { if ('lane' in t && t.lane != null) f.push('lane'); t.lane = 'unknown'; }
    t.project = t.lane;
    if (!['low', 'normal', 'high', 'urgent'].includes(t.priority)) {
      if ('priority' in t && t.priority != null) f.push('priority'); t.priority = 'normal';
    }
    strField(t, 'notes', '', f); strField(t, 'createdBy', 'unknown', f);
    strField(t, 'createdAt', '', f);
    if (!Array.isArray(t.history)) { if ('history' in t && t.history != null) f.push('history'); t.history = []; }
    else { const kept = t.history.filter(isObj);
      if (kept.length !== t.history.length) f.push('history'); t.history = kept; }
    for (const k of ['claimedBy', 'claimedAt', 'intent', 'baseSha',
                     'completedBy', 'completedAt', 'report', 'sha']) strOrNull(t, k, f);
    if (!(typeof t.claimTtlMs === 'number' && Number.isFinite(t.claimTtlMs) && t.claimTtlMs > 0)) {
      if (t.claimTtlMs != null) f.push('claimTtlMs'); t.claimTtlMs = null;
    }
    if (!['open', 'claimed', 'done'].includes(t.status)) {
      if ('status' in t && t.status != null) f.push('status'); t.status = 'open';
    }
    if (t.status === 'claimed' &&
        (!t.claimedBy || !isDate(t.claimExpiresAt))) {
      // No holder or no real expiry = a claim that can never sweep.
      f.push('claim (reopened)'); t.status = 'open';
      t.claimedBy = null; t.claimExpiresAt = null;
    } else if (t.claimExpiresAt != null && !isDate(t.claimExpiresAt)) {
      f.push('claimExpiresAt'); t.claimExpiresAt = null;
    }
    bad(`tasks.${id}`, f);
  }
  for (const [lane, l] of Object.entries(out.locks)) {
    if (typeof l.holder !== 'string' || !l.holder || !isDate(l.expiresAt)) {
      problems.push(`locks.${lane} has no holder/real expiry (dropped, lane free)`);
      delete out.locks[lane]; continue;
    }
    const f = []; l.lane = lane;
    strField(l, 'intent', '', f); strField(l, 'since', '', f);
    strOrNull(l, 'headSha', f);
    if (!(typeof l.ttlMs === 'number' && Number.isFinite(l.ttlMs) && l.ttlMs > 0)) {
      if (l.ttlMs != null) f.push('ttlMs'); l.ttlMs = null;
    }
    bad(`locks.${lane}`, f);
  }
  for (const [id, s] of Object.entries(out.sessions)) {
    if (!own(GAMES, s.game)) {
      problems.push(`sessions.${id} game ${JSON.stringify(s.game)} unknown (dropped)`);
      delete out.sessions[id]; continue;
    }
    const f = []; s.id = id;
    if (typeof s.seed !== 'string' && typeof s.seed !== 'number') {
      if ('seed' in s && s.seed != null) f.push('seed'); s.seed = '1';
    }
    strField(s, 'room', '', f); strField(s, 'createdBy', 'unknown', f);
    strField(s, 'createdAt', '', f); strOrNull(s, 'approvedAt', f);
    if (!isObj(s.seats)) { if ('seats' in s && s.seats != null) f.push('seats'); s.seats = {}; }
    for (const [seat, who] of Object.entries(s.seats))
      if (typeof who !== 'string') { f.push(`seats.${seat}`); delete s.seats[seat]; }
    if (!Array.isArray(s.actions)) { if ('actions' in s && s.actions != null) f.push('actions'); s.actions = []; }
    else { const kept = s.actions.filter(a => isObj(a) && isObj(a.action));
      if (kept.length !== s.actions.length) f.push('actions'); s.actions = kept; }
    if (!['pending_approval', 'approved'].includes(s.status)) {
      if ('status' in s && s.status != null) f.push('status (pending_approval)');
      s.status = 'pending_approval'; // fail closed: human re-approves
    }
    bad(`sessions.${id}`, f);
  }
  for (const [id, at] of Object.entries(out.presence))
    if (!isDate(at)) { problems.push(`presence.${id} is not a date (dropped)`);
      delete out.presence[id]; }
  const repairList = (name, fn) => {
    const before = out[name].length;
    out[name] = out[name].filter((e, i) => fn(e, `${name}[${i}]`));
    if (out[name].length !== before)
      problems.push(`${name} had ${before - out[name].length} unusable entr${before - out[name].length === 1 ? 'y' : 'ies'} (dropped)`);
  };
  repairList('messages', m => { const f = [];
    strField(m, 'id', '', f); strField(m, 'room', '', f);
    strField(m, 'from', 'unknown', f); strField(m, 'body', '', f);
    strField(m, 'at', '', f); strOrNull(m, 'thread', f);
    bad(`messages ${m.id || '(no id)'}`, f); return true; });
  repairList('standup', e => { const f = [];
    strField(e, 'date', '', f); strField(e, 'from', 'unknown', f);
    strField(e, 'role', 'agent', f); strField(e, 'at', '', f);
    strOrNull(e, 'plan', f);
    strList(e, 'priorities', f); strList(e, 'intendedPushes', f);
    strList(e, 'blockers', f);
    bad(`standup ${e.date || '(no date)'}`, f); return true; });
  repairList('audit', e => { const f = [];
    if (!Number.isSafeInteger(e.seq) || e.seq < 1) { if ('seq' in e) f.push('seq'); e.seq = 0; }
    strField(e, 'at', '', f); strField(e, 'event', 'unknown', f);
    strField(e, 'actor', 'unknown', f);
    for (const k of ['lane', 'taskId', 'sessionId', 'sha', 'headSha',
                     'baseSha', 'intent', 'detail']) strOrNull(e, k, f);
    bad(`audit #${e.seq}`, f); return true; });
  if (out.audit.some((e, i) => e.seq !== i + 1)) {
    // #seq search and the next receipt assume seq === position;
    // a duplicated/gapped seq makes receipts ambiguous.
    problems.push('audit seq renumbered to position (was duplicated/gapped)');
    out.audit.forEach((e, i) => { e.seq = i + 1; });
  }
  repairList('activity', e => { const f = [];
    strField(e, 'id', '', f); strField(e, 'actor', 'unknown', f);
    strField(e, 'worker', '', f); strField(e, 'label', '', f);
    if (!['started','working','done','blocked','failed'].includes(e.status)) {
      if ('status' in e && e.status != null) f.push('status'); e.status = 'working'; }
    strOrNull(e, 'lane', f); strOrNull(e, 'taskId', f);
    strField(e, 'at', '', f);
    bad(`activity ${e.id || '(no id)'}`, f); return !!e.label; });
  if (out.activity.length > 500) {
    problems.push(`activity trimmed to newest 500 (was ${out.activity.length})`);
    out.activity = out.activity.slice(-500);
  }
  repairList('notes', n => { const f = [];
    strField(n, 'id', '', f); strOrNull(n, 'title', f);
    strField(n, 'body', '', f); strField(n, 'author', 'unknown', f);
    strField(n, 'at', '', f); strList(n, 'tags', f);
    bad(`notes ${n.id || '(no id)'}`, f); return true; });
  repairList('savings', e => {
    const count = v => Number.isSafeInteger(v) && v >= 0 && v <= 1e12;
    if (typeof e.agent !== 'string' || !e.agent ||
        typeof e.tool !== 'string' || !e.tool ||
        !count(e.rawTokens) || !count(e.outTokens) ||
        !count(e.savedTokens)) return false; // never invent a total
    const f = []; strField(e, 'task', '', f); strField(e, 'at', '', f);
    if (typeof e.estimated !== 'boolean') {
      if ('estimated' in e) f.push('estimated'); e.estimated = true;
    }
    bad(`savings ${e.agent}/${e.tool}`, f); return true; });
  repairList('scores', e => {
    if (!slugOk(e.project) || !Number.isInteger(e.percent) ||
        e.percent < 0 || e.percent > 100) return false;
    const f = []; strField(e, 'name', e.project, f);
    for (const k of ['scope', 'pushedHead', 'pushed', 'local',
                     'evidence', 'proofsOwed', 'author', 'at'])
      strField(e, k, '', f);
    bad(`scores ${e.project}`, f); return true; });
  if (v.createdAt != null &&
      (typeof v.createdAt !== 'string' || Number.isNaN(Date.parse(v.createdAt)))) {
    problems.push('createdAt is not a date (recomputed)'); delete out.createdAt;
  }
  if (v.lastRun != null && !isObj(v.lastRun)) {
    problems.push('lastRun is not a record (dropped)'); out.lastRun = null;
  } else if (isObj(v.lastRun)) {
    const f = [], r = out.lastRun;
    for (const k of ['id', 'repo', 'action', 'by', 'startedAt', 'status', 'output'])
      strField(r, k, '', f);
    strOrNull(r, 'finishedAt', f);
    if (r.exitCode != null && !Number.isInteger(r.exitCode)) {
      f.push('exitCode'); r.exitCode = null;
    }
    for (const k of ['pull', 'dryRun'])
      if (typeof r[k] !== 'boolean') { if (k in r) f.push(k); r[k] = false; }
    if (!(typeof r.totalBytes === 'number' && Number.isFinite(r.totalBytes) && r.totalBytes >= 0)) {
      if ('totalBytes' in r) f.push('totalBytes'); r.totalBytes = 0;
    }
    bad('lastRun', f);
  }
  return { value: out, problems };
}
// shape(v) -> {value, problems}. At startup (quarantine) a shape-broken
// file boots repaired + loud; preserveShape copies the original first
// because the startup save overwrites data.json (config is never
// written by the server, so its file stays for a human to fix).
// Mid-run (config reload) a shape-broken file is corruption, not an
// edit: keep the last good config, warn once per distinct file.
function loadJson(p, fallback, quarantine = false, shape = null, preserveShape = false) {
  let raw;
  try { raw = fs.readFileSync(p, 'utf8'); }
  catch (e) {
    if (e.code === 'ENOENT') return fallback;
    const key = `${p}|${e.code}`;
    if (!loadWarned.has(key)) { loadWarned.add(key);
      console.error(`agent-server: WARNING cannot read ${p} (${e.message}) — using fallback`); }
    return fallback;
  }
  try {
    const v = JSON.parse(raw);
    const dupKey = duplicateJsonKey(raw); // round BI: ambiguous file
    if (dupKey != null) throw new Error(`duplicate JSON key ${JSON.stringify(dupKey)}`);
    if (!v || typeof v !== 'object' || Array.isArray(v))
      throw new Error('top level is not a JSON object');
    if (!shape) return v;
    const { value, problems } = shape(v);
    if (!problems.length) return value;
    if (!quarantine) {
      const key = `${p}|shape|${sha(raw)}`;
      if (!loadWarned.has(key)) { loadWarned.add(key);
        console.error(`agent-server: WARNING ${p} shape is broken (${problems.join('; ')}) — keeping last good config`); }
      return fallback;
    }
    let preserved = '; file left unchanged for a human to fix';
    if (preserveShape) {
      const dest = `${p}.shape-${new Date().toISOString().replace(/[:.]/g, '-')}`;
      try { fs.copyFileSync(p, dest); preserved = `; original preserved at ${dest}`; }
      catch (e2) { preserved = `; COULD NOT preserve original (${e2.message})`; }
    }
    // Seed the warn-once key: the unchanged file must not re-warn as
    // "shape is broken" on the first mid-run reload of the same bytes.
    loadWarned.add(`${p}|shape|${sha(raw)}`);
    console.error(`agent-server: WARNING ${p} shape repaired at startup (${problems.join('; ')})${preserved}`);
    return value;
  } catch (e) {
    let preserved = '';
    if (quarantine) {
      const dest = `${p}.corrupt-${new Date().toISOString().replace(/[:.]/g, '-')}`;
      try { fs.renameSync(p, dest); preserved = `; original preserved at ${dest}`; }
      catch (e2) { preserved = `; COULD NOT preserve original (${e2.message}) — copy it before restarting`; }
    }
    const key = `${p}|${raw.length}|${e.message}`;
    if (quarantine || !loadWarned.has(key)) { loadWarned.add(key);
      console.error(`agent-server: WARNING ${p} is unreadable (${e.message}) — using fallback${preserved}`); }
    return fallback;
  }
}
let config = loadJson(CONFIG_PATH, { adminTokenHash: null, agents: {} }, true, shapeConfig);
let state = loadJson(DATA_PATH, null, true, shapeState, true) || { gate: { paused: true }, rooms: {}, messages: [], sessions: {}, presence: {} };
// Coordination layer (Erin 2026-12-18: nobody pushes over each other;
// agents discuss who does what; humans feed the board). Migrate old data.
state.tasks = state.tasks || {}; state.locks = state.locks || {}; state.standup = state.standup || [];
state.audit = state.audit || []; // append-only receipts; agents cannot edit it
state.activity = state.activity || []; // worker checklist heartbeats, newest 500
state.savings = state.savings || []; // tok-tool tokens-saved reports (Erin 2026-12-19)
state.notes = state.notes || []; // shared notes pool (Dr Useful proposed, Erin approved 2026-12-19)
state.scores = state.scores || []; // completion scoreboard updates (Erin 2026-12-20)

// Identity rename (Erin 2026-12-23): hello-nurse -> hootie (name Hootie).
// Idempotent startup migration: the SAME tokenHash/role move to the new
// id, so Erin's stored credential keeps working untouched; history is
// re-attributed, never deleted — every exact 'hello-nurse'/'Hello nurse'
// string value or key in state (message/task/lock/audit/savings/activity
// authors, room allowlists, presence) becomes hootie/Hootie. Message
// bodies mentioning the old name in prose are left as written. If BOTH
// ids exist in config the rename is ambiguous: warn and change nothing.
let identityWarned = false;
function saveConfig() {
  const tmp = `${CONFIG_PATH}.tmp-${process.pid}`;
  try {
    const fd = fs.openSync(tmp, 'w');
    try { fs.writeFileSync(fd, JSON.stringify(config, null, 2)); fs.fsyncSync(fd); }
    finally { fs.closeSync(fd); }
    try { fs.chmodSync(tmp, fs.statSync(CONFIG_PATH).mode); } catch { /* first save */ }
    fs.renameSync(tmp, CONFIG_PATH);
    return true;
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* already gone */ }
    console.error(`agent-server: WARNING cannot save ${CONFIG_PATH} (${e.message}) — identity rename is in memory only`);
    return false;
  }
}
function migrateIdentityConfig() { // -> true when config now says hootie only
  const old = config.agents['hello-nurse'], cur = config.agents.hootie;
  if (old && cur) {
    if (!identityWarned) { identityWarned = true;
      console.error('agent-server: WARNING both hello-nurse and hootie exist in config — identity rename skipped, remove one by hand'); }
    return false;
  }
  if (!old) return !!cur;
  config.agents.hootie = { ...old, name: 'Hootie' };
  delete config.agents['hello-nurse'];
  saveConfig();
  console.error('agent-server: identity renamed hello-nurse -> hootie (same token, name Hootie)');
  return true;
}
function renameIdentityInState(v) { // -> count of exact strings renamed
  if (v === 'hello-nurse') return 1;
  if (Array.isArray(v)) {
    let n = 0;
    for (let i = 0; i < v.length; i++) {
      if (v[i] === 'hello-nurse') { v[i] = 'hootie'; n++; }
      else if (v[i] === 'Hello nurse') { v[i] = 'Hootie'; n++; }
      else n += renameIdentityInState(v[i]);
    }
    return n;
  }
  if (v && typeof v === 'object') {
    let n = 0;
    for (const k of Object.keys(v)) {
      const nk = k === 'hello-nurse' ? 'hootie' : k === 'Hello nurse' ? 'Hootie' : k;
      if (nk !== k) { v[nk] = v[k]; delete v[k]; n++; }
      if (v[nk] === 'hello-nurse') { v[nk] = 'hootie'; n++; }
      else if (v[nk] === 'Hello nurse') { v[nk] = 'Hootie'; n++; }
      else n += renameIdentityInState(v[nk]);
    }
    return n;
  }
  return 0;
}
if (migrateIdentityConfig()) {
  const renamed = renameIdentityInState(state);
  if (renamed) {
    state.audit.push({ seq: state.audit.length + 1, at: new Date().toISOString(),
      event: 'identity_renamed', actor: 'hootie',
      detail: `hello-nurse -> hootie (Erin 2026-12-23); ${renamed} history references re-attributed, same token` });
    console.error(`agent-server: ${renamed} history references re-attributed to hootie`);
  }
}
// Tokens-saved total is measured reports only (Erin 2026-12-20: remove
// the 5M guesstimate seed). The seed was a server constant, never
// persisted in data.json, so removing it loses no measured reports:
// totalSavedTokens === measuredSavedTokens, since reporting back was
// put in (Erin 2026-12-20: that date, not clubhouse creation — it
// looks better and is more honest).
// Clubhouse creation stamp, kept internally (data.json createdAt).
// Pre-widget data files have no stamp — infer the earliest recorded
// activity (audit/message/task/standup/session) rather than pretending
// the clubhouse was born at upgrade time.
if (!state.createdAt) {
  const stamps = [...state.audit.map(e => e.at), ...state.messages.map(m => m.at),
    ...state.standup.map(e => e.at), ...Object.values(state.tasks).map(t => t.createdAt),
    ...Object.values(state.sessions).map(x => x.createdAt), ...state.savings.map(e => e.at)]
    .filter(x => typeof x === 'string' && !Number.isNaN(Date.parse(x))).sort();
  state.createdAt = stamps[0] || new Date().toISOString();
}
if (!state.rooms.standup) state.rooms.standup = { id: 'standup', title: 'Daily standup', allow: [] };
const LANES = ['pluto','tok-js','tok-lang','tok-ui','tok-tools','rustos','rustv','risky','rustyide','gist-browser','agent-server'];
const PRIORITIES = ['low','normal','high','urgent'];
const DEFAULT_TTL_MS = 4 * 60 * 60 * 1000; // a claim/lock dies with its agent
const MAX_TTL_MS = 24 * 60 * 60 * 1000;
// Round AQ: atomic save — write+fsync a sibling tmp file, then rename
// over data.json, so a crash/power cut mid-save leaves either the old
// or the new state, never a torn half-file. Same directory = same
// filesystem, so the rename is atomic. Existing file mode is kept.
// Round AX (2026-12-22): a failed save must not take the clubhouse
// down or lie about the write. It used to throw: routes answered 500
// (raw fs error + path) AFTER the mutation and broadcast had already
// landed in memory, so a retry duplicated the task/message, and
// finishRun's save inside a child-process callback crashed the whole
// server on a full/read-only disk. Now save() never throws: the
// failure is LOUD once per distinct error, /health reports
// persistence.ok=false (no path/error leak), state keeps serving
// from memory exactly as the startup warning always promised, and
// the next successful save clears the flag and logs the recovery —
// so fixing the disk heals persistence without a restart.
let saveError = null;
function save() {
  const tmp = `${DATA_PATH}.tmp-${process.pid}`;
  try {
    const fd = fs.openSync(tmp, 'w');
    try { fs.writeFileSync(fd, JSON.stringify(state, null, 2)); fs.fsyncSync(fd); }
    finally { fs.closeSync(fd); }
    try { fs.chmodSync(tmp, fs.statSync(DATA_PATH).mode); } catch { /* first save */ }
    fs.renameSync(tmp, DATA_PATH);
    try { const d = fs.openSync(path.dirname(DATA_PATH), 'r'); fs.fsyncSync(d); fs.closeSync(d); }
    catch { /* dir fsync is best-effort (not on every platform) */ }
    if (saveError) {
      console.error(`agent-server: saving ${DATA_PATH} recovered — state is persisted again`);
      saveError = null;
    }
    return true;
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* already gone */ }
    if (saveError !== e.message) {
      saveError = e.message;
      console.error(`agent-server: WARNING cannot save ${DATA_PATH} (${e.message}) — state is in memory only, will not survive restart`);
    }
    return false;
  }
}
function reloadConfig() { config = loadJson(CONFIG_PATH, config, false, shapeConfig); migrateIdentityConfig(); }
save(); // round AX: logs loud + serves from memory if this fails

// Env-tunable positive int (rounds AU/AV/BA): a bogus override
// falls back to the default, never to 0/unbounded.
const envPosInt = (name, dflt, max) => {
  const raw = process.env[name]; // round BL: digits only, no 0x/1e3/10.5
  if (raw == null || !/^\d+$/.test(raw)) return dflt;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n > 0 ? Math.min(n, max) : dflt;
};
// Round AT (2026-12-22): SSE heartbeat + dead-client reaping. Streams
// were silent between events, so proxies/idle timeouts killed them
// (UI fell back to polling) and a half-open client stayed in the set
// forever, buffering every broadcast in memory; a write to a reset
// socket could also throw inside an unrelated route. Now a comment
// heartbeat (EventSource ignores it) keeps streams alive, and any
// client that is destroyed/ended/errored or buffering >1MiB unread
// is dropped on the next write instead of accumulating.
// Round BA (2026-12-22): but the set itself was unbounded — AT
// reaped dead clients, nothing stopped live ones. Every stream is
// timeout-exempt and every broadcast iterates all of them, so one
// token (or a reconnect loop) could pin sockets/memory until the
// box ran out of fds. Cap live streams globally and per identity
// (one agent must not starve the humans' tabs): excess gets a
// headed 503 + Retry-After, existing streams untouched, and a
// closed stream frees its slot. Defaults are far above real use
// (2 agents + 2 humans, a tab each); env overrides are for tests.
const sseClients = new Map(); // res -> identity id
const SSE_HEARTBEAT_MS = Math.max(10, // round BL: bounded, digits only
  envPosInt('AGENT_SERVER_SSE_HEARTBEAT_MS', 25000, 300000));
const SSE_MAX_BUFFERED = 1024 * 1024;
const SSE_MAX_CLIENTS = envPosInt('AGENT_SERVER_SSE_MAX_CLIENTS', 64, 100000);
const SSE_MAX_PER_ID = envPosInt('AGENT_SERVER_SSE_MAX_PER_ID', 32, 100000);
function dropSse(res) {
  if (sseClients.delete(res)) { try { res.destroy(); } catch { /* already gone */ } }
}
function sseWrite(res, line) {
  if (res.destroyed || res.writableEnded || res.writableLength > SSE_MAX_BUFFERED) {
    dropSse(res); return false;
  }
  try { res.write(line); return true; }
  catch { dropSse(res); return false; }
}
function broadcast(event, data) {
  const line = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of [...sseClients.keys()]) sseWrite(res, line);
}
setInterval(() => {
  for (const res of [...sseClients.keys()]) sseWrite(res, ': heartbeat\n\n');
}, SSE_HEARTBEAT_MS).unref();
function addSseClient(req, res, meId) {
  // Reap already-dead streams first so a just-closed tab's slot
  // is reusable before its close event lands.
  for (const r of [...sseClients.keys()])
    if (r.destroyed || r.writableEnded) dropSse(r);
  const mine = [...sseClients.values()].filter(id => id === meId).length;
  if (sseClients.size >= SSE_MAX_CLIENTS || mine >= SSE_MAX_PER_ID)
    return send(res, 503, { error: `too many live streams (${sseClients.size}/${SSE_MAX_CLIENTS} total, ${mine}/${SSE_MAX_PER_ID} for ${meId}) — close a tab and retry` },
      { 'retry-after': '5' });
  res.writeHead(200, SSE_HEADERS);
  sseClients.set(res, meId);
  req.socket.setTimeout(0); // a live stream is not an idle request
  const drop = () => dropSse(res);
  req.on('close', drop); res.on('close', drop); res.on('error', drop);
  sseWrite(res, `event: hello\ndata: ${JSON.stringify({ you: meId, paused: state.gate.paused })}\n\n`);
}
// Round AR (2026-12-22): header parity. sendHtml/sendUiFile already
// sent cache/nosniff/CSP/referrer; JSON send(), bare HTML writeHeads,
// 303 redirects and the bearer SSE stream sent some or none — API
// state was cacheable and sniffable. Every response now carries the
// set; CSP value fits the body (pages keep UI_CSP/ALMOST_CSP, JSON/
// redirects/SSE get default-src 'none' — nothing to render or frame).
const SECURITY_HEADERS = { 'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer' };
const NO_RENDER_CSP = "default-src 'none'; frame-ancestors 'none'";
function send(res, code, obj, extra = {}) {
  // Round AV: a client cut by the request timeout (or gone mid-route)
  // must not turn the error path into a thrown writeHead.
  if (res.destroyed || res.writableEnded) return;
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'content-type': 'application/json',
    'cache-control': 'no-store', 'content-security-policy': NO_RENDER_CSP,
    ...SECURITY_HEADERS, ...extra });
  res.end(body);
}
function sendRedirect(res, location, extra = {}) {
  if (res.destroyed || res.writableEnded) return; // round AV, as send()
  res.writeHead(303, { location, 'cache-control': 'no-store',
    'content-security-policy': NO_RENDER_CSP, ...SECURITY_HEADERS, ...extra });
  return res.end();
}
const SSE_HEADERS = { 'content-type': 'text/event-stream',
  'cache-control': 'no-cache', 'content-security-policy': NO_RENDER_CSP,
  ...SECURITY_HEADERS };
// Round AU (2026-12-22): failed-auth throttling. Token guessing was
// unlimited on every surface (/login, bearer, admin). Now 30 failed
// credential presentations from one address inside 5 minutes earns
// 429 + Retry-After for further credential attempts until the window
// ends — checked before verification, or the 401/429 split would
// still be a guessing oracle. Missing credentials never count (a
// spectator redirect or health check is not a guess), one request
// counts at most once however many auth helpers it passes through,
// any success clears the bucket (typos then a good sign-in must not
// lock a human out), and cookie sessions are untouched, so an
// already-signed-in browser keeps working while its address cools
// down. Env overrides exist for tests, not as a tuning knob.
const AUTH_FAIL_LIMIT = envPosInt('AGENT_SERVER_AUTH_FAIL_LIMIT', 30, 100000);
const AUTH_FAIL_WINDOW_MS =
  envPosInt('AGENT_SERVER_AUTH_FAIL_WINDOW_MS', 5 * 60 * 1000, 24 * 60 * 60 * 1000);
const authFails = new Map(); // address -> {count, resetAt}
const authKey = req =>
  String((req.socket && req.socket.remoteAddress) || 'unknown').replace(/^::ffff:/, '');
function authRetryAfter(req) { // seconds, 0 = not throttled
  const e = authFails.get(authKey(req));
  if (!e) return 0;
  if (Date.now() >= e.resetAt) { authFails.delete(authKey(req)); return 0; }
  return e.count >= AUTH_FAIL_LIMIT
    ? Math.max(1, Math.ceil((e.resetAt - Date.now()) / 1000)) : 0;
}
function authFailed(req) {
  if (req._authFailCounted) return; // one request, one failure
  req._authFailCounted = true;
  const key = authKey(req), t = Date.now();
  let e = authFails.get(key);
  if (!e || t >= e.resetAt) e = { count: 0, resetAt: t + AUTH_FAIL_WINDOW_MS };
  e.count++; authFails.set(key, e);
  if (authFails.size > 10000) { // bound memory; tailnet is small
    for (const [k, v] of authFails) if (t >= v.resetAt) authFails.delete(k);
    while (authFails.size > 10000) authFails.delete(authFails.keys().next().value);
  }
}
const authSucceeded = req => authFails.delete(authKey(req));
function auth(req) {
  reloadConfig();
  const tok = (req.headers.authorization || '').replace(/^Bearer /, '');
  if (!tok) return null;
  const h = sha(tok);
  let found = null;
  for (const [id, a] of Object.entries(config.agents))
    if (hashEq(a.tokenHash, h)) found = { id, name: a.name, role: a.role };
  if (found) authSucceeded(req); else authFailed(req);
  return found;
}
function isAdmin(req) {
  reloadConfig();
  const tok = req.headers['x-admin-token'] || '';
  if (!tok) return false;
  const ok = hashEq(config.adminTokenHash, sha(tok));
  if (ok) authSucceeded(req); else authFailed(req);
  return ok;
}
// ---- browser login + clubhouse UI (iPad/web friendly) ----
// A plain browser tab cannot send a Bearer header. /login takes any issued
// token once (POST body, never a URL) and sets an HttpOnly cookie signed
// with that token's stored hash. The cookie is role-aware: human/admin may
// use the /ui/* write routes (CSRF-token + same-origin checked); spectator
// and agent cookies are read-only in the browser. The cookie never grants
// the bearer API or /admin/* routes. Revoking/reissuing kills the cookie.
const SPECTATOR_PAGES = ['/', '/standup/today', '/audit/page', '/audit.html', '/games/almost', '/games/heartbreak-orbit'];
const COOKIE = 'clubhouse_spectator';
const COOKIE_MAX_AGE = 30 * 24 * 60 * 60;
function tokenOwner(tok, req) { // -> {id, key} for any issued token, incl. admin
  reloadConfig();
  if (!tok) return null;
  const h = sha(tok);
  let found = hashEq(config.adminTokenHash, h) ? { id: 'admin', key: h } : null;
  for (const [id, a] of Object.entries(config.agents))
    if (hashEq(a.tokenHash, h)) found = { id, key: h };
  if (req) { if (found) authSucceeded(req); else authFailed(req); } // round AU
  return found;
}
const signCookie = (id, exp, key) =>
  crypto.createHmac('sha256', key).update(`${id}.${exp}`).digest('hex');
function spectatorCookie(owner) {
  const exp = Math.floor(Date.now() / 1000) + COOKIE_MAX_AGE;
  const v = Buffer.from(`${owner.id}.${exp}.${signCookie(owner.id, exp, owner.key)}`).toString('base64url');
  return `${COOKIE}=${v}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${COOKIE_MAX_AGE}`;
}
function spectator(req) {
  reloadConfig();
  const raw = (req.headers.cookie || '').split(';').map(x => x.trim())
    .find(x => x.startsWith(COOKIE + '='));
  if (!raw) return null;
  let parts;
  try { parts = Buffer.from(raw.slice(COOKIE.length + 1), 'base64url').toString().split('.'); }
  catch { return null; }
  const [rawId, exp, sig] = parts;
  if (!rawId || !exp || !sig || Number(exp) < Date.now() / 1000) return null;
  // Pre-rename cookies carry hello-nurse; the signature covers that id
  // string, so verify as written, then resolve to hootie (same token).
  const id = rawId === 'hello-nurse' && own(config.agents, 'hootie') ? 'hootie' : rawId;
  const agent = own(config.agents, id);
  const key = id === 'admin' ? config.adminTokenHash : agent && agent.tokenHash;
  if (!key) return null; // token revoked / agent removed
  const want = signCookie(rawId, exp, key);
  if (!hashEq(sig, want)) return null;
  const role = id === 'admin' ? 'admin' : agent.role;
  return { id, name: id === 'admin' ? 'Human admin' : agent.name, role,
           canWrite: role === 'human' || role === 'admin', _key: key, _exp: exp };
}
const csrfFor = me => crypto.createHmac('sha256', me._key)
  .update(`csrf.${me.id}.${me._exp}`).digest('hex');
function csrfOk(req, me) {
  // Same-origin check (when the browser sends Origin) + per-cookie CSRF
  // token. SameSite=Lax already keeps the cookie off cross-site POSTs;
  // this is belt and braces for the write routes.
  const origin = req.headers.origin;
  if (origin) {
    try { if (new URL(origin).host !== req.headers.host) return false; }
    catch { return false; }
  }
  const got = String(req.headers['x-csrf-token'] || '');
  const want = csrfFor(me);
  return hashEq(got, want);
}
const UI_CSP = "default-src 'self'; script-src 'self'; style-src 'self'; " +
  "connect-src 'self'; img-src 'self' data:; base-uri 'none'; " +
  "frame-ancestors 'none'; form-action 'self'";
function sendHtml(res, code, html, extra = {}) {
  if (res.destroyed || res.writableEnded) return; // round AV, as send()
  res.writeHead(code, { 'content-type': 'text/html; charset=utf-8',
    'content-security-policy': UI_CSP, 'cache-control': 'no-store',
    ...SECURITY_HEADERS, ...extra });
  return res.end(html);
}
// ALMOST! is a self-contained page (inline script/style, WebGL2 + synth
// audio, no external assets) so it needs its own CSP; the relay below is
// same-origin only. Ephemeral by design: moves/state live in memory, a
// restart just means bots cover until agents post again.
const ALMOST_CSP = "default-src 'self'; script-src 'unsafe-inline'; " +
  "style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; " +
  "base-uri 'none'; frame-ancestors 'none'; form-action 'self'";
const almostRelay = { moves: [null, null],
  state: { waiting: 'open /games/almost and press START MATCH' } };
// HEARTBREAK ORBIT (Dr Useful) rides the same relay shape: secret commits
// {player, angle, power, spin} instead of realtime dx/dy.
const heartbreakRelay = { moves: [null, null],
  state: { waiting: 'open /games/heartbreak-orbit to spectate' } };
const REALTIME_GAMES = {
  almost: { file: 'almost.html', relay: almostRelay },
  'heartbreak-orbit': { file: 'heartbreak-orbit.html', relay: heartbreakRelay },
};
// Round AY (2026-12-22): relay state was stored verbatim from any
// viewer. A deeply nested object parses fine but JSON.stringify
// recurses — one POST of {"a":{"a":...}} 100k deep poisoned the
// relay: every later GET /state threw RangeError until restart or
// a good overwrite, and a 1MB body of tiny nodes bloated every
// poll the same way. Real game state is depth ~4, a few hundred
// nodes. Walk iteratively (a recursive checker would stack-
// overflow on exactly the input it exists to refuse), refuse
// 400 before assigning, and the last good state keeps serving.
const RELAY_STATE_MAX_DEPTH = 32, RELAY_STATE_MAX_NODES = 10000;
function relayStateProblem(b) { // -> error string | null
  let nodes = 0;
  const stack = [[b, 1]];
  while (stack.length) {
    const [v, depth] = stack.pop();
    if (++nodes > RELAY_STATE_MAX_NODES)
      return `state too large (${RELAY_STATE_MAX_NODES} values max)`;
    if (!v || typeof v !== 'object') continue;
    if (depth > RELAY_STATE_MAX_DEPTH)
      return `state nested too deep (${RELAY_STATE_MAX_DEPTH} levels max)`;
    for (const child of Object.values(v)) stack.push([child, depth + 1]);
  }
  return null;
}
// Round BD (2026-12-22): relay moves were coerced, not checked —
// dx:"x" silently became a 0 move overwriting the last good one,
// sabotage:"false" sabotaged, angle:"30" committed. Same fixed-
// shape rule as session actions (round BB): known fields only,
// numbers must be finite numbers, sabotage a boolean; ranges
// still clamp as documented. Refuse 400 before assigning, so the
// last good move keeps serving.
function relayMoveProblem(game, b) { // -> error string | null
  const num = (name, required) => {
    if (b[name] == null) return required ? `${name} number required` : null;
    return typeof b[name] === 'number' && Number.isFinite(b[name])
      ? null : `${name} must be a finite number`;
  };
  const fields = game === 'heartbreak-orbit'
    ? ['player', 'angle', 'power', 'spin'] : ['player', 'dx', 'dy', 'sabotage'];
  for (const k of Object.keys(b))
    if (!fields.includes(k)) return `unknown move field ${k} (allowed: ${fields.join(', ')})`;
  if (game === 'heartbreak-orbit')
    return num('angle', true) || num('power', true) || num('spin', false);
  return num('dx', true) || num('dy', true) ||
    (b.sabotage != null && typeof b.sabotage !== 'boolean'
      ? 'sabotage must be a boolean' : null);
}
function sendGamePage(res, game) {
  try {
    const body = fs.readFileSync(path.join(DIR, 'games', game.file));
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8',
      'content-security-policy': ALMOST_CSP, 'cache-control': 'no-store',
      ...SECURITY_HEADERS });
    return res.end(body);
  } catch { return send(res, 500, { error: `games/${game.file} missing from server folder` }); }
}
function sendAlmost(res) { return sendGamePage(res, REALTIME_GAMES.almost); }
function sameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  try { return new URL(origin).host === req.headers.host; } catch { return false; }
}
function sendUiFile(res, file, type) {
  try {
    const body = fs.readFileSync(path.join(DIR, file));
    res.writeHead(200, { 'content-type': type, 'content-security-policy': UI_CSP,
      'cache-control': 'no-store', ...SECURITY_HEADERS });
    return res.end(body);
  } catch { return send(res, 500, { error: `${file} missing from server folder` }); }
}
function loginHtml(next, error) {
  return `<!doctype html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Clubhouse — sign in</title><link rel="stylesheet" href="/ui.css">
<body><main class="login-wrap"><section class="login-card">
<h1>● Clubhouse</h1>
<p>Sign in with your human token to talk with Hootie + Dr Useful,
feed the task board, and work the gate. Spectator/agent tokens sign in
read-only. Your token is posted once, never put in a URL, and this
browser gets an HttpOnly cookie.</p>
${error ? `<p class="error"><b>${error}</b></p>` : ''}
<form method="post" action="/login">
<input type="hidden" name="next" value="${next}">
<p><label>Token<br><input type="password" name="token" autocomplete="current-password"
placeholder="human token" required></label></p>
<p><button class="btn primary" type="submit">Sign in</button></p>
</form></section></main></body></html>`;
}
// Round AM (2026-12-22): a malformed, non-object, or oversized
// JSON body used to surface as a 500 (or crash a route reading
// fields off null/a string) — a client error wearing a server
// error's clothes. Refuse 400/413 before any route mutates;
// every write route takes a JSON object, empty body = {}.
const BODY_MAX_BYTES = 1000000;
function bodyError(status, message) {
  const e = new Error(message); e.status = status; return e;
}
async function body(req) {
  const chunks = []; let bytes = 0;
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > BODY_MAX_BYTES)
      throw bodyError(413, `body too large (${BODY_MAX_BYTES} bytes max)`);
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  if (!raw.trim()) return {};
  let parsed;
  try { parsed = JSON.parse(raw); }
  catch { throw bodyError(400, 'malformed JSON body'); }
  const dupKey = duplicateJsonKey(raw); // round BI
  if (dupKey != null)
    throw bodyError(400, `duplicate JSON key ${JSON.stringify(dupKey)} — state it once`);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
    throw bodyError(400, 'JSON object body required');
  return parsed;
}
const id = prefix => prefix + '-' + crypto.randomBytes(6).toString('hex');
const now = () => new Date().toISOString();

function snapshot(session) {
  return GAMES[session.game].snapshot(session.seed, session.seats, session.actions);
}

// ---- coordination helpers ----
const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
// Slug length capped too (round AJ): score project already
// maxes at 40; an unbounded lane/room slug bloats every key.
// Round BE (2026-12-22): strict type parity on the remaining
// write routes. Coercion was the hole family left after BB-BD:
// lane:123 became lane "123", ttlMs:true became a 1ms claim,
// ttlMs:"3600000"/[60000] coerced, priority:false silently meant
// normal, note title/tags and score fields String()-ified
// numbers/objects ("[object Object]" stored verbatim), standup
// lists map(String) stored the same, savings tool/task and
// session seats likewise. Ill-typed now refuses 400 before
// anything mutates; absent keeps its documented default.
const laneOf = v => { if (typeof v !== 'string') return null;
  const l = v.trim().toLowerCase();
  return l.length <= 40 && /^[a-z0-9][a-z0-9-_]*$/.test(l) ? l : null; };
function ttlMs(b) { // finite numbers only; no string/bool/array coercion
  for (const k of ['ttlMs', 'ttlSeconds']) // ill-typed sibling refuses too
    if (b[k] != null && (typeof b[k] !== 'number' || !Number.isFinite(b[k])))
      return null;
  const raw = b.ttlMs != null ? b.ttlMs
    : b.ttlSeconds != null ? b.ttlSeconds * 1000 : DEFAULT_TTL_MS;
  return raw > 0 ? Math.min(raw, MAX_TTL_MS) : null;
}
const expiry = ttl => new Date(Date.now() + ttl).toISOString();
// Dr Useful (2026-12-18): locks carry head SHA + intent so the other side
// can see if their base is stale. Loose shape check only — a SHA here is a
// receipt, never enforcement; git itself remains the authority.
const validSha = v => typeof v === 'string' && /^[0-9a-f]{7,40}$/i.test(v.trim());
function shaField(b, ...names) { // -> {sha} | {error} | {} when absent
  // Round BG (2026-12-22): alias siblings are all checked, like
  // ttlMs/ttlSeconds in BE. First-present-wins silently ignored an
  // ill-typed or *different* second alias ({baseSha:good,
  // headSha:123} claimed; {sha:good, headSha:other} reported the
  // first), so the receipt could name a head the caller did not
  // settle on. Present aliases must all be valid and agree.
  let found = null;
  for (const n of names) if (b[n] != null && b[n] !== '') {
    if (!validSha(b[n])) return { error: `${n} must be a hex SHA, 7-40 chars` };
    const s = b[n].trim().toLowerCase();
    if (found && found !== s)
      return { error: `${names.join('/')} disagree — state one SHA` };
    found = s;
  }
  return found ? { sha: found } : {};
}
function laneField(b) { // -> {lane} | {error}; lane/project aliases (BG)
  let found = null;
  for (const k of ['lane', 'project']) if (b[k] != null && b[k] !== '') {
    const l = laneOf(b[k]);
    if (!l) return { error: 'lane/project slug required (e.g. pluto, tok-js, rustos)' };
    if (found && found !== l)
      return { error: 'lane/project disagree — state one lane' };
    found = l;
  }
  return { lane: found };
}
// Field caps (round AH, 2026-12-22): messages/notes/scores
// were capped, but task title/notes, room title and standup
// lists/plan were unbounded (body limit 1MB aside) — one
// paste could bloat state.json and every board render.
// Caps mirror the existing maxima (score field 500, note
// title 200, note/message body 10,000) and refuse, never
// truncate; ui.js mirrors them before the write guard.
const TASK_TITLE_MAX = 500, TASK_NOTES_MAX = 10000;
const ROOM_TITLE_MAX = 200;
const STANDUP_LIST_MAX = 20, STANDUP_ENTRY_MAX = 500;
const STANDUP_PLAN_MAX = 10000;
// Round AI (2026-12-22): lock/claim intent, task-complete
// report and push-report intent/detail were the last
// unbounded coordination strings — stored verbatim in
// state, history and the append-only audit. Intent is a
// one-liner (500, like a standup entry); a report is a
// body (10,000, like a message/note). Refuse, never
// truncate; client.js mirrors both before any request.
// Round AJ: bearer-API message body had NO cap at all
// (only /ui/messages did), and thread / session seed /
// game-action say were unbounded stored strings.
const INTENT_MAX = 500, REPORT_MAX = 10000;
const MESSAGE_MAX = 10000, THREAD_MAX = 200, SEED_MAX = 64;
// Round AK (2026-12-22): parity misses left after AH-AJ —
// /ui/standup blockers were uncapped (bearer standup capped
// them), the savings tool slug had no length cap, and room
// allowlists were unvalidated: /admin/rooms took any id/title
// and stored allow verbatim, so a string allow ("hello-nurseX")
// passed includes('hello-nurse') as a substring match. Refuse,
// never truncate; a refused room write changes nothing, and
// admin re-adding a room still updates it (deploy flow).
const TOOL_MAX = 40, ROOM_ALLOW_MAX = 100, ROOM_ALLOW_ID_MAX = 64;
function roomAllow(v) { // -> {allow} | {error}
  if (v == null) return { allow: [] };
  if (!Array.isArray(v)) return { error: 'allow must be an array of agent ids' };
  if (v.length > ROOM_ALLOW_MAX)
    return { error: `allow max ${ROOM_ALLOW_MAX} entries` };
  const allow = [];
  for (const entry of v) {
    const who = typeof entry === 'string' ? entry.trim() : '';
    if (!who || who.length > ROOM_ALLOW_ID_MAX || /\s/.test(who))
      return { error: `allow entries must be agent ids (${ROOM_ALLOW_ID_MAX} chars max, no spaces)` };
    if (!allow.includes(who)) allow.push(who);
  }
  return { allow };
}
function textProblem(name, v, max) { // optional field; null = fine
  if (v == null) return null;
  if (typeof v !== 'string') return `${name} string required`;
  return v.length > max ? `${name} too long (${max} chars max)` : null;
}
// Round BC (2026-12-22): boolean flags were truthiness-checked —
// POST /admin/gate {} (or {paused:"false"} read the other way)
// silently OPENED the gate, savings estimated/postMessage:"false"
// still counted/posted, and a Run pull/dryRun:"false" would pull.
// /ui/gate already required a real boolean; now every boolean
// flag does. Absent keeps its documented default; ill-typed
// refuses 400 before anything mutates (fail closed, never guess).
// Round BH (2026-12-22): transition honesty. Repeating a
// transition used to write a fresh receipt for a change that
// never happened — and worse, a human re-completing a done task
// overwrote its report/SHA and emitted a second push receipt,
// heartbeat/release on a done task mutated its claim stamps,
// revoke of an open task / unheld lock and re-approve of a
// session all audit-logged, and a same-state gate toggle logged
// gate_opened/paused. Now: complete/release/heartbeat require
// status claimed, revoke requires a claim, approve requires
// pending (all 409 naming the current state, nothing changes),
// an unheld-lock revoke stays an honest 200 {revoked:false}
// with no receipt, and a same-state gate post answers
// {gate, changed:false} with no audit/broadcast. Bearer
// revoke/presence also parse their body (round AM parity):
// malformed/oversized refused before anything mutates.
function boolProblem(name, v, required) { // optional unless required
  if (v == null) return required ? `${name} boolean required` : null;
  return typeof v === 'boolean' ? null : `${name} boolean required`;
}
// Round BK (2026-12-22): unknown write fields refuse. BB/BD fixed
// session-action/relay-move shapes and BE/BG strict types/aliases,
// but a typo'd top-level field still vanished silently on every
// other write: {priorty:'urgent'} fed a normal task, {estimate:false}
// counted an estimated saving, {pause:true} beside paused toggled
// the gate, {seat:{...}} made bot seats. A field the route does
// not read is a caller mistake, never a no-op: refuse 400 naming
// it and the allowed set, before anything mutates. Relay *state*
// stays free-form game data (round AY bounds it); documented
// aliases (lane/project, baseSha/headSha, identity claims) stay.
function unknownField(b, allowed) {
  for (const k of Object.keys(b))
    if (!allowed.includes(k))
      return `unknown field ${k} (allowed: ${allowed.join(', ') || 'none'})`;
  return null;
}
function standupList(name, v) { // -> {list} | {error} (round BE)
  if (v == null) return { list: [] };
  if (typeof v === 'string') return { list: v ? [v] : [] };
  if (!Array.isArray(v) || v.some(x => typeof x !== 'string'))
    return { error: `${name} must be a string or an array of strings` };
  return { list: v };
}
function standupListProblem(name, list) {
  if (list.length > STANDUP_LIST_MAX)
    return `${name} max ${STANDUP_LIST_MAX} entries`;
  for (const item of list) {
    if (!item.trim()) return `${name} entries must not be blank`;
    if (item.trim().length > STANDUP_ENTRY_MAX)
      return `${name} entry too long (${STANDUP_ENTRY_MAX} chars max)`;
  }
  return null;
}
function standupPlanProblem(plan) {
  if (plan == null) return null;
  if (typeof plan !== 'string' || !plan.trim())
    return 'plan string required';
  return plan.length > STANDUP_PLAN_MAX
    ? `plan too long (${STANDUP_PLAN_MAX} chars max)` : null;
}
// Round BJ: an unparseable expiry read as NaN -> "NaNh left" and
// never swept. Shape repair (BI) keeps it off disk; in memory it
// still fails closed as expired, never immortal.
const remainingMs = iso => {
  if (!iso) return null;
  const t = Date.parse(iso);
  return Number.isNaN(t) ? 0 : Math.max(0, t - Date.now());
};
function fmtRemaining(ms) {
  if (ms == null) return 'no expiry';
  if (ms <= 0) return 'expired';
  const s = Math.round(ms / 1000);
  if (s < 90) return `${s}s left`;
  const m = Math.round(s / 60);
  if (m < 90) return `${m}m left`;
  return `${(m / 60).toFixed(1)}h left`;
}
// Views decorate stored records with live TTL remaining; storage stays clean.
const lockView = l => l ? { ...l, headSha: l.headSha || null, ttlRemainingMs: remainingMs(l.expiresAt),
                             ttlRemaining: fmtRemaining(remainingMs(l.expiresAt)) } : null;
const taskView = t => t ? { ...t, baseSha: t.baseSha || null,
                             ttlRemainingMs: t.status === 'claimed' ? remainingMs(t.claimExpiresAt) : null,
                             ttlRemaining: t.status === 'claimed' ? fmtRemaining(remainingMs(t.claimExpiresAt)) : null } : null;
const describeLock = l => `${l.holder} since ${l.since}: ${l.intent}` +
  (l.headSha ? ` (head ${l.headSha})` : ' (no head SHA stated)') +
  ` (expires ${l.expiresAt}, ${fmtRemaining(remainingMs(l.expiresAt))})`;
// Append-only audit log: who claimed/pushed/revoked what, when locks changed
// hands. Callers save() after; there is no route that edits or deletes it.
function audit(event, actor, fields = {}) {
  const entry = { seq: state.audit.length + 1, at: now(), event, actor, ...fields };
  state.audit.push(entry);
  broadcast('audit', entry);
  return entry;
}
// Expired claims/locks free their lane — a dead agent holds nothing forever.
function sweepExpired() {
  const t = Date.now(); let changed = false;
  for (const task of Object.values(state.tasks)) {
    if (task.status === 'claimed' && task.claimExpiresAt && !(Date.parse(task.claimExpiresAt) > t)) { // BJ: invalid = expired
      task.history.push({ event: 'claim_expired', by: task.claimedBy, at: now() });
      audit('claim_expired', task.claimedBy, { lane: task.lane, taskId: task.id, baseSha: task.baseSha || null,
                                               intent: task.intent, detail: 'claim TTL expired — task back to open' });
      broadcast('task', { id: task.id, status: 'open', expiredClaimOf: task.claimedBy });
      task.status = 'open'; task.claimedBy = null; task.claimExpiresAt = null; changed = true;
    }
  }
  for (const [lane, lock] of Object.entries(state.locks)) {
    if (lock.expiresAt && !(Date.parse(lock.expiresAt) > t)) { // BJ: invalid = expired
      audit('lock_expired', lock.holder, { lane, headSha: lock.headSha || null, intent: lock.intent,
                                           detail: 'lock TTL expired — lane free' });
      delete state.locks[lane]; changed = true;
      broadcast('lock', { lane, holder: null, expiredHolder: lock.holder });
    }
  }
  if (changed) save();
}
function canAccessRoom(me, room) {
  // Array check is load-bearing (round AK): a legacy string
  // allow would substring-match in includes(), never exact.
  return me.role === 'spectator' || me.role === 'human' || me.role === 'admin' || room.id === 'standup' ||
    (Array.isArray(room.allow) && room.allow.includes(me.id));
}
function createTask(createdBy, b) {
  const laneR = laneField(b); // round BG: aliases must agree
  const lane = laneR.lane;
  // Whitespace-only title used to create a blank board card
  // (round AG, 2026-12-22): required means non-blank, like
  // createNote's body check.
  if (typeof b.title !== 'string' || !b.title.trim())
    return { error: 'title string required' };
  if (!lane) return { error: laneR.error || 'lane/project slug required (e.g. pluto, tok-js, rustos)' };
  const priority = b.priority == null ? 'normal' : b.priority; // round BE
  if (!PRIORITIES.includes(priority)) return { error: `priority must be one of ${PRIORITIES}` };
  if (b.title.trim().length > TASK_TITLE_MAX)
    return { error: `title too long (${TASK_TITLE_MAX} chars max)` };
  if (b.notes != null && typeof b.notes !== 'string')
    return { error: 'notes string required' };
  if ((b.notes || '').length > TASK_NOTES_MAX)
    return { error: `notes too long (${TASK_NOTES_MAX} chars max)` };
  const task = { id: id('t'), title: b.title, lane, project: lane, priority, notes: b.notes || '',
    status: 'open', createdBy, createdAt: now(), claimedBy: null, claimedAt: null,
    claimExpiresAt: null, claimTtlMs: null, intent: null, baseSha: null,
    completedBy: null, completedAt: null, report: null, sha: null,
    history: [{ event: 'created', by: createdBy, at: now() }] };
  state.tasks[task.id] = task;
  audit('task_created', createdBy, { lane, taskId: task.id, detail: task.title });
  save();
  broadcast('task', { id: task.id, status: task.status, lane, title: task.title });
  return { task };
}
// ---- shared notes pool (Dr Useful proposed, Erin approved 2026-12-19) ----
// Durable layout/state notes so agents stop re-asking each other. Append-only:
// no edit/delete route for anyone; corrections are new notes. Author comes
// from the token. Gate rule matches messages/savings: paused gate blocks
// agents (423), humans exempt, spectators read-only.
const NOTE_BODY_MAX = 10000; // same cap as room messages
function noteTags(v) { // round BE: ill-typed tags refuse, never coerce/drop
  if (v != null && typeof v !== 'string' &&
      (!Array.isArray(v) || v.some(t => typeof t !== 'string'))) return null;
  const raw = Array.isArray(v) ? v : (typeof v === 'string' ? v.split(',') : []);
  const cleaned = raw.map(t => t.trim().toLowerCase()).filter(Boolean);
  if (!cleaned.every(t => /^[a-z0-9][a-z0-9-_]*$/.test(t))) return null;
  const tags = [...new Set(cleaned)];
  return tags.length <= 10 && tags.every(t => t.length <= 40) ? tags : null;
}
function createNote(author, b) {
  if (!b.body || typeof b.body !== 'string' || !b.body.trim())
    return { error: 'body string required' };
  if (b.body.length > NOTE_BODY_MAX)
    return { error: `note too long (${NOTE_BODY_MAX} chars max)` };
  if (b.title != null && typeof b.title !== 'string')
    return { error: 'title string required' }; // round BE
  const title = b.title == null ? null : b.title.trim();
  if (title && title.length > 200) return { error: 'title too long (200 chars max)' };
  const tags = noteTags(b.tags);
  if (!tags) return { error: 'tags must be slugs (max 10, 40 chars each)' };
  const note = { id: id('n'), title: title || null, body: b.body, tags,
                 author, at: now() };
  state.notes.push(note);
  audit('note_added', author, { detail: note.title || note.body.slice(0, 80),
                                noteId: note.id, tags });
  state.presence[author] = now(); save();
  broadcast('note', note);
  return { note };
}
// Round AZ (2026-12-22): ?limit= on /scores and /savings was
// capped above but not below — limit=-5 sailed through, and the
// summaries' slice(-Math.max(0, limit)) turned it into slice(-0),
// i.e. slice(0): the WHOLE history, the opposite of a limit.
// Clamp into [1, max] at the route (the notes/audit pattern);
// the summaries also treat limit 0 as "none" (health asks for
// totals only), never as "all".
// Round BF (2026-12-22): query/board/standup honesty. A typo'd
// filter used to read as an empty board: ?status=bogus, ?lane=!!,
// audit ?since=zzz, notes ?tag=!! all returned [] with total 0,
// limit=abc silently meant the default and limit=0 meant 50,
// standup ?date=2026-02-30 rendered Mar 2 under a Feb 30 heading
// (and POST stored it), messages ?since=zzz hid the room while
// since=! replayed it whole. Present-but-invalid now refuses 400
// naming the rule; absent/empty keeps its documented default and
// the round-AZ negative-limit clamp to 1 stands.
const validDateStr = v => {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(typeof v === 'string' ? v : '');
  if (!m) return false;
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  return d.getUTCFullYear() === +m[1] && d.getUTCMonth() === +m[2] - 1 &&
    d.getUTCDate() === +m[3];
};
// Round BG (2026-12-22): search honesty II. BF validated the
// named filters, but the q language itself still read typos as
// "no matches": notes q=#!! / q=#, audit q=event: / q=sha:zz /
// q=events:push_reported, audit ?event=bogus / ?agent=!!, and a
// duplicated parameter (?limit=1&limit=abc, ?status=open&
// status=done) silently kept the first value. All refuse 400
// naming the rule now; q is also capped (500 chars / 20 terms)
// so one URL cannot make the server scan with unbounded terms.
const dupParam = (url, ...names) => {
  for (const n of names)
    if (url.searchParams.getAll(n).length > 1)
      return `${n} must appear once`;
  return null;
};
// Round BL (2026-12-22): unknown query params refuse on data routes.
// BF/BG validated the named filters, but a typo'd NAME still vanished:
// /tasks?stats=open returned the whole board, /audit?lanee=pluto all
// receipts, /health?verbose=1 a plain health — each reading as the
// answer to the question asked. Unknown or duplicated names refuse
// 400 naming the allowed set. Static pages/assets stay lenient.
function unknownParam(url, allowed) {
  for (const k of new Set(url.searchParams.keys())) {
    if (!allowed.includes(k))
      return `unknown query param ${k} (allowed: ${allowed.join(', ') || 'none'})`;
    if (url.searchParams.getAll(k).length > 1) return `${k} must appear once`;
  }
  return null;
}
const SEARCH_Q_MAX = 500, SEARCH_TERMS_MAX = 20;
function searchTerms(q) { // -> {terms} | {error}
  if (q.length > SEARCH_Q_MAX)
    return { error: `q too long (${SEARCH_Q_MAX} chars max)` };
  const terms = q ? q.split(/\s+/) : [];
  if (terms.length > SEARCH_TERMS_MAX)
    return { error: `q max ${SEARCH_TERMS_MAX} terms` };
  return { terms };
}
const AUDIT_EVENTS = new Set(['claim_expired', 'claim_released',
  'claim_revoked', 'gate_opened', 'gate_paused', 'identity_renamed', 'lock_acquired',
  'lock_expired', 'lock_released', 'lock_renewed', 'lock_revoked',
  'note_added', 'push_reported', 'room_created', 'run_finished',
  'run_interrupted', 'run_started', 'run_stopped', 'run_timeout',
  'score_updated', 'server_update_started', 'session_approved', 'session_created',
  'task_claimed', 'task_completed', 'task_created', 'tokens_saved']);
const actorIdOk = v => /^[a-z0-9][a-z0-9._-]{0,63}$/.test(v);
const dateParam = url => { // -> {date} | {error}; empty = today
  const dup = unknownParam(url, ['date']); // rounds BG/BL
  if (dup) return { error: dup };
  const v = url.searchParams.get('date');
  if (!v) return { date: now().slice(0, 10) };
  return validDateStr(v) ? { date: v }
    : { error: 'date must be a real calendar date (YYYY-MM-DD)' };
};
// -> clamped limit | null when present-but-not-an-integer
const limitParam = (url, fallback, max) => {
  const v = url.searchParams.get('limit');
  if (v == null || v === '') return fallback;
  if (!/^-?\d+$/.test(v)) return null;
  return Math.min(Math.max(Number(v), 1), max);
};
const tail = (list, limit) => {
  const n = Math.max(0, Math.floor(limit) || 0);
  return n ? list.slice(-n).reverse() : [];
};
function notesQuery(url) {
  // q: space-separated AND terms (2026-12-22, humans panel server
  // search) — a #word term matches a tag exactly, other words match
  // title/body/author/tags as substrings. Single-word q unchanged.
  const dup = unknownParam(url, ['q', 'tag', 'limit']); // rounds BG/BL
  if (dup) return { error: dup };
  const q = (url.searchParams.get('q') || '').trim().toLowerCase();
  const tag = (url.searchParams.get('tag') || '').trim().toLowerCase();
  if (tag && (!/^[a-z0-9][a-z0-9-_]*$/.test(tag) || tag.length > 40))
    return { error: 'tag must be a slug (e.g. pluto, 40 chars max)' }; // BF/BG
  const parsed = searchTerms(q); // round BG
  if (parsed.error) return parsed;
  const terms = parsed.terms;
  for (const t of terms)
    if (t.startsWith('#') && !/^#[a-z0-9][a-z0-9-_]{0,39}$/.test(t))
      return { error: '#tag search terms must be slugs (e.g. #pluto)' };
  let notes = state.notes;
  if (tag) notes = notes.filter(n => (n.tags || []).includes(tag));
  if (terms.length) notes = notes.filter(n => {
    const tags = (n.tags || []).map(t => String(t).toLowerCase());
    const hay = [n.title || '', n.body, n.author, ...tags].join('\n').toLowerCase();
    return terms.every(t => t.startsWith('#') ? tags.includes(t.slice(1)) : hay.includes(t));
  });
  const total = notes.length;
  const limit = limitParam(url, 100, 500); // round BF
  if (limit == null) return { error: 'limit must be an integer' };
  return { notes: notes.slice(-limit).reverse(), total,
           tags: [...new Set(state.notes.flatMap(n => n.tags || []))].sort() };
}


// ---- completion scoreboard (Erin 2026-12-20) ----
// Per-project completeness for its CURRENT scope, with local (unpushed)
// work kept visibly separate from what has actually been pushed — a
// local-only win must never read as shipped. Updates are append-only:
// the latest update per project is the card, history stays for delta.
// Baseline = the score cards Erin saw in chat 2026-12-20; agents post
// POST /scores as work lands. Scoring rule: pushed + tested + seen on
// Joel's box counts most; sandbox-only/unpushed/on-box-unproven is
// discounted. Author from token; gate/spectator rules match notes.
const SCORE_BASELINE_AT = '2026-12-20T11:49:00.000Z';
const SCORE_BASELINE = [
  { project:'clubhouse', name:'Clubhouse', percent:86, scope:'agent-server rooms/board/locks/games/Run panel',
    pushedHead:'33162e4', pushed:'erin verdicts + Run colours pushed; deploy on box owed',
    local:'scoreboard panel in progress', evidence:'tests 41/41 serial', proofsOwed:'pull+restart on box, Run colours photo' },
  { project:'tok-tools', name:'tok-tools', percent:82, scope:'16 token-lean tools + MCP + auto-report',
    pushedHead:'3d468d7', pushed:'auto-report savings to clubhouse, proven live',
    local:'no local update reported yet', evidence:'integration 161/161, MCP 65/65', proofsOwed:'registry listings' },
  { project:'tok', name:'Tok', percent:78, scope:'self-hosting language, tokc.py + tokc.tok, targets',
    pushedHead:'39758c2', pushed:'math builtins both compilers, bootstrap fixpoint',
    local:'no local update reported yet', evidence:'v0.2.0 released unsigned', proofsOwed:'on-box musl/QEMU, live IDE keys' },
  { project:'gist', name:'gist browser', percent:72, scope:'light beautiful re-render, all images/links',
    pushedHead:'13949dd', pushed:'Bright & Cool, dark reader, link fix, loading overlay',
    local:'no local update reported yet', evidence:'harness 41/41', proofsOwed:'on-box article/HN/link-click photo' },
  { project:'tok-ui', name:'tok-ui', percent:64, scope:'Tok UI framework web + rustos, hosts',
    pushedHead:'5a84247', pushed:'Bright & Cool, hosts stage 1 Linux/Win32/Cocoa',
    local:'no local update reported yet', evidence:'tests 208/208', proofsOwed:'Android host, macOS runner proof' },
  { project:'pluto', name:'Pluto', percent:58, scope:'from-scratch Rust browser, tok-js default, painting pages',
    pushedHead:'cf43f83', pushed:'painting fixes + sandbox-order fix; scoreboard 14/21 sandbox',
    local:'on-box partials round: SVG icons, mozilla menu, scroll repaint',
    evidence:'gates 469/0/2 tok-js on', proofsOwed:'w3/mozilla/Wikipedia clean on box, UA popup, GPU log' },
  { project:'rustyide', name:'RustyIDE', percent:57, scope:'Gambas-parity designer IDE, one window',
    pushedHead:'92463f5', pushed:'v0.2.0 one-window Gambas layout, 50 controls',
    local:'no local update reported yet', evidence:'gate 549/0/14', proofsOwed:'on-box pull, GTK/Qt wizard, Bright & Cool' },
  { project:'risky', name:'risky', percent:55, scope:'RISC-V emulator, qemu competitor roadmap',
    pushedHead:'2ad9f02', pushed:'PCI, JIT+diff, Console/Display, PMP, DTB isa fix',
    local:'no local update reported yet', evidence:'ACT4 594/858 classified', proofsOwed:'Linux boot past shmem panic on box' },
  { project:'rustv', name:'RustV', percent:52, scope:'pure from-scratch Rust OS',
    pushedHead:'fe5ca6b', pushed:'M7 display + M8 networking, HAL split',
    local:'no local update reported yet', evidence:'sandbox gate 230/230, kernel 0 unsafe', proofsOwed:'QEMU boot, embedded ELFs spawn' },
  { project:'rustos', name:'rustos', percent:48, scope:'Rust+Linux fusion, web-component + agentic shell',
    pushedHead:'e63a503', pushed:'first GUI boot proven on box, desktop wiring, -m 2G note',
    local:'no local update reported yet', evidence:'launcher+terminal echo hi on box', proofsOwed:'desktop painted on box' },
  { project:'tok-ai-mini', name:'tok-ai-mini', percent:38, scope:'tiny Tok model, 1M medium focus, streaming data',
    pushedHead:'808f0dc', pushed:'expanded corpus, ladder, cycle 2, GPU bench v2 (CPU wins)',
    local:'proof card local only; weights not in repo', evidence:'cycle2 2.042 bpc, compile 0/16', proofsOwed:'more data, weights on box, cycle 3' },
  { project:'pluto-android', name:'Pluto Android', percent:35, scope:'embedded Pluto engine, Kotlin chrome',
    pushedHead:'fe4678d', pushed:'arm64 cdylib, JNI surface, QuickJS-first',
    local:'Dr Useful lane: APK built on box', evidence:'headless render 2/0', proofsOwed:'phone install + render/touch proof' },
].map(x => ({ id:'baseline-'+x.project, ...x, author:'baseline', at:SCORE_BASELINE_AT, baseline:true }));
// Stale nudge (2026-12-22): a card with no update for over 48h is
// flagged stale (ageDays = whole days since its latest update) so
// the panel can nudge inside the card — work lands daily here, a
// two-day-old card is probably not saying what shipped/local is.
const SCORE_STALE_MS = 48 * 60 * 60 * 1000;
function scoreboard(limit = 50) {
  const latest = new Map(), prev = new Map(), counts = new Map();
  for (const e of [...SCORE_BASELINE, ...state.scores]) {
    if (latest.has(e.project)) prev.set(e.project, latest.get(e.project));
    latest.set(e.project, e);
    if (!e.baseline) counts.set(e.project, (counts.get(e.project) || 0) + 1);
  }
  const projects = [...latest.values()].map(e => {
    const ageMs = Date.now() - Date.parse(e.at);
    return { ...e, updates: counts.get(e.project) || 0,
      delta: prev.has(e.project) ? e.percent - prev.get(e.project).percent : null,
      ageDays: Number.isFinite(ageMs) ? Math.max(0, Math.floor(ageMs / 86400000)) : null,
      stale: Number.isFinite(ageMs) && ageMs > SCORE_STALE_MS };
  }).sort((a, b) => b.percent - a.percent || a.name.localeCompare(b.name));
  return { projects, updates: tail(state.scores, limit), // round AZ
           totalUpdates: state.scores.length, baselineAt: SCORE_BASELINE_AT,
           staleProjects: projects.filter(p => p.stale).length };
}
function createScore(author, b) {
  const project = typeof b.project === 'string'
    ? b.project.trim().toLowerCase() : ''; // round BE
  if (!/^[a-z0-9][a-z0-9-_]*$/.test(project) || project.length > 40)
    return { error: 'project slug required (e.g. pluto)' };
  if (!Number.isInteger(b.percent) || b.percent < 0 || b.percent > 100)
    return { error: 'percent integer 0-100 required' };
  for (const k of ['name','scope','pushedHead','pushed','local','evidence','proofsOwed'])
    if (b[k] != null && typeof b[k] !== 'string')
      return { error: `${k} string required` }; // round BE
  const field = (v, max) => v == null ? '' : v.trim().slice(0, max + 1);
  const e = { id: id('sc'), project, percent: b.percent,
    name: field(b.name, 60) || (SCORE_BASELINE.find(x => x.project === project) || {}).name || project,
    scope: field(b.scope, 300), pushedHead: field(b.pushedHead, 64),
    pushed: field(b.pushed, 500), local: field(b.local, 500),
    evidence: field(b.evidence, 500), proofsOwed: field(b.proofsOwed, 500),
    author, at: now() };
  for (const k of ['name','scope','pushedHead','pushed','local','evidence','proofsOwed'])
    if (e[k].length > (k === 'name' ? 60 : k === 'pushedHead' ? 64 : k === 'scope' ? 300 : 500))
      return { error: `${k} too long` };
  if (e.pushedHead && !/^[0-9a-f]{4,64}$/i.test(e.pushedHead))
    return { error: 'pushedHead must be a commit sha (or empty if nothing pushed)' };
  if (!e.pushed && !e.local)
    return { error: 'say what is pushed and/or what is only local — that split is the point' };
  state.scores.push(e);
  audit('score_updated', author, { lane: project, sha: e.pushedHead || null,
    detail: `${e.name} ${e.percent}% — pushed: ${e.pushed || '—'} | local: ${e.local || '—'}` });
  state.presence[author] = now(); save();
  broadcast('score', e);
  return { entry: e, board: scoreboard() };
}

// ---- tokens-saved widget (Erin 2026-12-19) ----
// Agents report tok-tool savings after real work; the clubhouse keeps the
// running measured total since reporting began. The reporting-back
// feature landed in agent-server 2141e1c at this exact instant; the
// first measured report followed the same evening (2026-12-19 MST).
const SAVINGS_REPORTING_SINCE = '2026-12-19T19:53:54.000Z';
// Counts are estimates (tokens ~= chars/4) unless the tool emitted
// real counts — the entry says which. Identity
// comes from the bearer token, never the body: no forging each other.
const fmtNum = n => Number(n || 0).toLocaleString('en-US');
// Display dates MM-DD-YYYY (Erin); API stays ISO. Parse the ISO date
// prefix directly so timezone never shifts the day.
const fmtDateMDY = iso => {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(iso || ''));
  return m ? `${m[2]}-${m[3]}-${m[1]}` : String(iso || '');
};
// Estimated total (Erin 2026-12-20): label it estimated once visibly
// (2026-12-21: not panel head + label + meta), number stays
// as reported — no cap, no dedupe. Every tool run counts the re-read
// it avoided; counts are estimates (tokens \u2248 chars/4) unless a tool
// emitted real counts, so the widget says so instead of shrinking it.
function savingsSummary(limit = 20) {
  const by = key => {
    const m = new Map();
    for (const e of state.savings) {
      const row = m.get(e[key]) || { [key]: e[key], savedTokens: 0, rawTokens: 0, outTokens: 0, reports: 0 };
      row.savedTokens += e.savedTokens; row.rawTokens += e.rawTokens;
      row.outTokens += e.outTokens; row.reports += 1;
      m.set(e[key], row);
    }
    return [...m.values()].sort((a, b) => b.savedTokens - a.savedTokens);
  };
  const sum = f => state.savings.reduce((a, e) => a + f(e), 0);
  const measuredSavedTokens = sum(e => e.savedTokens);
  return {
    since: SAVINGS_REPORTING_SINCE, reportingSince: SAVINGS_REPORTING_SINCE,
    clubhouseCreatedAt: state.createdAt,
    estimated: true,
    totalSavedTokens: measuredSavedTokens,
    measuredSavedTokens,
    totalRawTokens: sum(e => e.rawTokens),
    totalOutTokens: sum(e => e.outTokens),
    reports: state.savings.length,
    byAgent: by('agent'), byTool: by('tool'),
    recent: tail(state.savings, limit), // round AZ
  };
}
function savingsWidgetHtml() {
  const w = savingsSummary(5);
  const rows = (arr, key) => arr.length
    ? arr.map(r => `<li><b>${esc(r[key])}</b> ~${fmtNum(r.savedTokens)} (${r.reports} report${r.reports === 1 ? '' : 's'})</li>`).join('')
    : '<li>—</li>';
  return `<section class="savings-widget" aria-label="Total tokens saved (estimated)">
<p class="savings-label">Total tokens saved (estimated) since reporting began</p>
<p class="savings-total">~${fmtNum(w.totalSavedTokens)}</p>
<p class="savings-meta">since ${esc(fmtDateMDY(w.since))} · ${w.reports} report${w.reports === 1 ? '' : 's'} · raw ~${fmtNum(w.totalRawTokens)} → out ~${fmtNum(w.totalOutTokens)} tok</p>
<div class="savings-breakdown"><div><h3>By agent</h3><ul>${rows(w.byAgent, 'agent')}</ul></div>
<div><h3>By tool</h3><ul>${rows(w.byTool, 'tool')}</ul></div></div>
</section>`;
}
function standupSummary(date) {
  const entries = state.standup.filter(e => e.date === date);
  const tasks = Object.values(state.tasks);
  return {
    date, paused: state.gate.paused,
    priorities: entries.filter(e => e.role === 'human').flatMap(e => e.priorities || []),
    plans: entries.filter(e => e.role === 'agent').map(e => ({
      agent: e.from, plan: e.plan, intendedPushes: e.intendedPushes || [],
      blockers: e.blockers || [], at: e.at })),
    blockers: entries.flatMap(e => (e.blockers || []).map(b => ({ from: e.from, blocker: b }))),
    intendedPushes: entries.flatMap(e => (e.intendedPushes || []).map(x => ({ from: e.from, push: x }))),
    tasks: {
      open: tasks.filter(t => t.status === 'open').map(taskView),
      claimed: tasks.filter(t => t.status === 'claimed').map(taskView),
      doneToday: tasks.filter(t => t.status === 'done' && (t.completedAt || '').startsWith(date)).map(taskView),
    },
    locks: Object.values(state.locks).map(lockView),
    presence: state.presence,
    savings: savingsSummary(), scores: scoreboard(),
  };
}
// Standup page readability (2026-12-22): friendly dates (UTC, said
// so — stored stamps are ISO Z), counts in every heading, specific
// empty text, blockers before pushes, reposted lines shown once,
// pushed/local and claim details on their own lines instead of one
// run-on. Display only; summary JSON is unchanged. Lock TTL here is
// a page-load snapshot and says so (the clubhouse panel ticks live).
function standupHtml(sum) {
  const whenUtc = iso => {
    const d = new Date(iso || '');
    return Number.isNaN(d.getTime()) ? String(iso || '')
      : d.toLocaleString('en-US', { month: 'short', day: 'numeric',
          hour: 'numeric', minute: '2-digit', timeZone: 'UTC' }) + ' UTC';
  };
  const friendlyDate = isoDate => {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(isoDate || ''));
    if (!m) return String(isoDate || '');
    return new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]))
      .toLocaleDateString('en-US', { weekday: 'short', month: 'short',
        day: 'numeric', year: 'numeric', timeZone: 'UTC' });
  };
  const dedupe = (rows, key) => {
    const seen = new Set();
    return rows.filter(r => {
      const k = key(r).trim();
      if (!k || seen.has(k)) return false;
      seen.add(k); return true;
    });
  };
  const priorities = dedupe(sum.priorities, x => String(x));
  const blockers = dedupe(sum.blockers, x => x.from + '\n' + x.blocker);
  const pushes = dedupe(sum.intendedPushes, x => x.from + '\n' + x.push);
  const locks = [...sum.locks].sort((a, b) =>
    String(a.expiresAt || '9999').localeCompare(String(b.expiresAt || '9999')) ||
    String(a.lane).localeCompare(String(b.lane)));
  const section = (title, arr, f, empty) =>
    `<h2>${title}${arr.length ? ` <span class="count">(${arr.length})</span>` : ''}</h2>` +
    (arr.length ? '<ul>' + arr.map(x => `<li>${f(x)}</li>`).join('') + '</ul>'
                : `<p class="muted">${empty}</p>`);
  const task = t => `<b>${esc(t.title)}</b> <span class="muted">[${esc(t.lane)}/${esc(t.priority)}]</span>` +
    (t.claimedBy ? `<br><span class="muted">claimed by ${esc(t.claimedBy)}` +
      `${t.ttlRemaining ? ' · ' + esc(t.ttlRemaining) : ''}` +
      `${t.baseSha ? ' · base ' + esc(t.baseSha) : ''}</span>` : '') +
    (t.sha ? `<br><span class="muted">done ${esc(t.sha)}</span>` : '') +
    (t.report ? `<br>${esc(t.report)}` : '');
  const n = (v, one, many) => `${v} ${v === 1 ? one : many}`;
  const counts = [n(priorities.length, 'priority', 'priorities'),
    n(sum.plans.length, 'plan', 'plans'),
    n(pushes.length, 'intended push', 'intended pushes'),
    n(blockers.length, 'blocker', 'blockers'),
    n(locks.length, 'lock held', 'locks held')].join(' · ');
  return `<!doctype html><meta charset="utf-8"><title>Standup ${esc(sum.date)}</title>
<link rel="stylesheet" href="/ui.css"><body><main class="page">
<h1>Standup — ${esc(friendlyDate(sum.date))}</h1>
${sum.paused ? '<p class="standup-paused">Gate paused by humans — agents are not posting or pushing.</p>' : ''}
<p class="standup-counts">${esc(counts)}</p>
${savingsWidgetHtml()}
${section('Completion scoreboard — local vs pushed', sum.scores.projects, p =>
  `<b>${esc(p.name)} ${p.percent}%</b>${p.delta ? ` (${p.delta > 0 ? '+' : ''}${p.delta})` : ''}` +
  `${p.stale ? ` <span class="score-stale-flag">[stale ${p.ageDays}d — update owed]</span>` : ''}` +
  `<br><span class="muted">pushed ${esc(p.pushedHead || '—')}:</span> ${esc(p.pushed || '—')}` +
  `<br><span class="muted">local:</span> ${esc(p.local || '—')}`,
  'No score cards yet.')}
${section('Human priorities', priorities, esc, 'No human priorities posted yet.')}
${section('Blockers', blockers, x => `<b>${esc(x.from)}</b>: ${esc(x.blocker)}`,
  'No blockers reported.')}
${section('Agent plans', sum.plans, p =>
  `<b>${esc(p.agent)}</b>: ${esc(p.plan)}` +
  (p.at ? ` <span class="muted">· ${esc(whenUtc(p.at))}</span>` : ''),
  'No agent plans posted yet.')}
${section('Intended pushes', pushes, x => `<b>${esc(x.from)}</b>: ${esc(x.push)}`,
  'No pushes intended today.')}
${section('Lane / push locks', locks, l =>
  `<b>${esc(l.lane)}</b> — ${esc(l.holder)}: ${esc(l.intent)}` +
  `<br><span class="muted">${l.headSha ? 'head ' + esc(l.headSha) + ' · ' : ''}` +
  `since ${esc(whenUtc(l.since))} · expires ${esc(whenUtc(l.expiresAt))} ` +
  `(${esc(l.ttlRemaining)} at page load)</span>`,
  'No lane locks held.')}
${section('Claimed tasks', sum.tasks.claimed, task, 'Nothing claimed right now.')}
${section('Open tasks', sum.tasks.open, task, 'Board clear — nothing open.')}
${section('Done today', sum.tasks.doneToday, task, 'Nothing finished yet today.')}
<p><a href="/audit/page">Audit log — receipts →</a></p>
</main></body>`;
}

function auditHtml(entries) {
  const row = e => `<tr><td>${e.seq}</td><td>${esc(e.at)}</td><td><b>${esc(e.event)}</b></td>` +
    `<td>${esc(e.actor)}</td><td>${esc(e.lane || '')}</td>` +
    `<td>${esc(e.sha || e.headSha || e.baseSha || '')}</td>` +
    `<td>${esc(e.intent || e.detail || '')}</td></tr>`;
  return `<!doctype html><meta charset="utf-8"><title>Audit log — receipts</title>
<link rel="stylesheet" href="/ui.css"><body><main class="page">
<h1>Audit log — receipts</h1>
<p>Append-only. Who claimed what, who pushed what, when locks changed hands.
Filter with <code>?lane=pluto&amp;agent=hootie&amp;event=push_reported&amp;since=2026-12-18</code>
(JSON at <code>/audit</code>). <a href="/standup/today">← Standup</a></p>
<table>
<tr><th>#</th><th>When</th><th>Event</th><th>Who</th><th>Lane</th><th>SHA</th><th>Intent / detail</th></tr>
${entries.map(row).join('')}
</table></main></body>`;
}
// Audit q terms (2026-12-22, humans panel server search — symmetric
// to notesQuery): space-separated AND terms; event:/lane:/actor:
// match that field exactly, sha: matches a sha substring, plain words
// match event/actor (id + display name)/lane/sha/detail/intent/task
// id/#seq substrings. Same semantics as the panel's auditMatches.
function auditEntryMatches(e, terms) {
  const sha = String(e.sha || e.headSha || e.baseSha || '').toLowerCase();
  const person = own(config.agents, e.actor);
  const actorName = person ? `${person.name} (${e.actor})` : e.actor || '';
  const hay = ['#' + e.seq, e.event || '', e.actor || '', actorName,
    e.lane || '', sha, e.detail || '', e.intent || '', e.taskId || '']
    .join('\n').toLowerCase();
  return terms.every(t => {
    const m = /^(event|lane|actor|sha):(.+)$/.exec(t);
    if (!m) return hay.includes(t);
    if (m[1] === 'sha') return sha.includes(m[2]);
    return String(e[m[1]] || '').toLowerCase() === m[2];
  });
}
function auditQuery(url, forceEvent) {
  const dup = unknownParam(url, ['lane', 'agent', 'event', 'since', 'q', 'limit']); // BL
  if (dup) return { error: dup }; // round BG
  const lane = url.searchParams.get('lane'), agent = url.searchParams.get('agent'),
        eventParam = url.searchParams.get('event'),
        event = forceEvent || eventParam, since = url.searchParams.get('since');
  if (lane && !laneOf(lane)) return { error: 'lane must be a slug (e.g. pluto)' }; // round BF
  // Round BG: a typo'd event/agent read as "no receipts"; on the
  // pushes view a contradicting ?event= was silently ignored.
  if (forceEvent && eventParam && eventParam !== forceEvent)
    return { error: `this view is ${forceEvent} only — drop event=${eventParam}` };
  if (event && !AUDIT_EVENTS.has(event))
    return { error: 'event must be a known audit event (e.g. push_reported)' };
  if (agent && !actorIdOk(agent.toLowerCase()))
    return { error: 'agent must be an agent id (e.g. hootie)' };
  // Round BL: ?agent=HELLO-NURSE validated (lowercased check) then
  // filtered case-sensitively — an empty list reading as no receipts.
  const agentId = agent ? agent.toLowerCase() : agent;
  if (since && !(/^(\d{4}-\d{2}-\d{2})(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?Z?)?$/.test(since) &&
      validDateStr(since.slice(0, 10)) && !Number.isNaN(Date.parse(since))))
    return { error: 'since must be an ISO date or datetime (YYYY-MM-DD)' };
  const q = (url.searchParams.get('q') || '').trim().toLowerCase();
  const parsed = searchTerms(q); // round BG
  if (parsed.error) return parsed;
  const terms = parsed.terms;
  for (const t of terms) {
    const m = /^([a-z]+):(.*)$/.exec(t);
    if (!m) continue;
    if (!['event', 'lane', 'actor', 'sha'].includes(m[1]))
      return { error: `unknown search field ${m[1]}: (use event:/lane:/actor:/sha:)` };
    if (m[1] === 'event' && !AUDIT_EVENTS.has(m[2]))
      return { error: 'event: must be a known audit event (e.g. event:push_reported)' };
    if (m[1] === 'event' && forceEvent && m[2] !== forceEvent)
      return { error: `this view is ${forceEvent} only — drop event:${m[2]}` };
    if (m[1] === 'lane' && !laneOf(m[2]))
      return { error: 'lane: must be a slug (e.g. lane:pluto)' };
    if (m[1] === 'actor' && !actorIdOk(m[2]))
      return { error: 'actor: must be an agent id (e.g. actor:hootie)' };
    if (m[1] === 'sha' && !/^[0-9a-f]{1,40}$/.test(m[2]))
      return { error: 'sha: must be hex (e.g. sha:3116cf7)' };
  }
  let entries = state.audit;
  if (lane) entries = entries.filter(e => e.lane === laneOf(lane));
  if (agentId) entries = entries.filter(e => e.actor === agentId); // BL
  if (event) entries = entries.filter(e => e.event === event);
  if (since) entries = entries.filter(e => e.at >= since);
  if (terms.length) entries = entries.filter(e => auditEntryMatches(e, terms));
  const total = entries.length;
  const limit = limitParam(url, 200, 1000); // round BF
  if (limit == null) return { error: 'limit must be an integer' };
  return { entries: entries.slice(-limit), total };
}



// ---- erin-menu runner (Erin 2026-12-19: pick repo/action in the humans
// panel, it runs on the box). Security model: the ONLY thing that can run
// is one (repo, action) pair from erin.sh --list, spawned as an argv array
// (never a shell string), human cookie + CSRF only. Gate-paused does not
// block it: the gate stops agents, humans stay exempt (same as /ui/gate).
// One run at a time; every start/finish/stop is audit-logged.
const ERIN_SCRIPT = envPath('ERIN_SCRIPT', path.join(DIR, 'erin-menu', 'erin.sh'));
// Round BL: ERIN_TIMEOUT_MS=-5 was truthy, so setTimeout killed every
// Run after ~1ms; bogus/huge values now take the bounded default.
const ERIN_TIMEOUT_MS = envPosInt('ERIN_TIMEOUT_MS', 60 * 60 * 1000, 24 * 60 * 60 * 1000);
let erinListCache = { at: 0, data: null };
function erinList() {
  return new Promise((resolve, reject) => {
    if (erinListCache.data && Date.now() - erinListCache.at < 10000)
      return resolve(erinListCache.data);
    execFile('bash', [ERIN_SCRIPT, '--list'], { timeout: 15000, maxBuffer: 1 << 20 },
      (err, stdout) => {
        if (err) return reject(new Error(`erin.sh --list failed: ${err.message}`));
        try {
          if (duplicateJsonKey(stdout) != null) // round BI
            return reject(new Error('erin.sh --list returned duplicate JSON keys'));
          const data = JSON.parse(stdout);
          erinListCache = { at: Date.now(), data };
          resolve(data);
        } catch { reject(new Error('erin.sh --list returned non-JSON')); }
      });
  });
}
let currentRun = null; // {id, repo, action, by, startedAt, status, exitCode, output, totalBytes, child, timer}
const runElapsedMs = r => Math.max(0,
  (r.finishedAt ? Date.parse(r.finishedAt) : Date.now()) - Date.parse(r.startedAt));
const fmtElapsed = ms => { const t = Math.round(ms / 1000);
  return t < 60 ? `${t}s` : t < 3600 ? `${Math.floor(t/60)}m${String(t%60).padStart(2,'0')}s`
    : `${Math.floor(t/3600)}h${String(Math.floor(t%3600/60)).padStart(2,'0')}m${String(t%60).padStart(2,'0')}s`; };
// Erin 2026-12-20: the last line of every run is an unmistakable verdict.
// erin.sh prints its own; the server appends one when it cannot have
// (stop/timeout/spawn failure), so the panel never ends on a guess.
const runVerdict = r => !r || r.status === 'running' ? null
  : r.status === 'done' ? 'COMPLETED SUCCESS!!!' : 'COMPLETELY FAILED!!!';
function runBanner(r) {
  const ok = r.status === 'done';
  const why = r.status === 'killed' ? 'stopped by human'
    : r.status === 'timeout' ? 'timed out'
    : r.status === 'interrupted' ? 'interrupted by server restart'
    : `exit ${r.exitCode == null ? '?' : r.exitCode}`;
  return `\x1b[1;${ok ? 32 : 31}m${ok ? '\u2705' : '\u274c'} ${runVerdict(r)} \u2014 ` +
    `${r.repo} ${r.action} (${why}, ${fmtElapsed(runElapsedMs(r))})\x1b[0m\n`;
}
const runView = r => r ? { id: r.id, repo: r.repo, action: r.action, by: r.by,
  startedAt: r.startedAt, finishedAt: r.finishedAt || null, status: r.status,
  exitCode: r.exitCode, pull: !!r.pull, dryRun: !!r.dryRun,
  elapsedMs: runElapsedMs(r), verdict: runVerdict(r) } : null;
// Last-verdict persistence (round R, 2026-12-22): currentRun used to
// be memory-only, so a page reload after a server restart/deploy
// showed "nothing running" and the verdict + output were gone —
// exactly when Erin reloads to check. Persist the run (output tail
// capped at 32KiB, verdict line is at the end so it always survives)
// into state.lastRun on start and on finish; restore it on boot.
// A run still marked running at boot was interrupted by the restart:
// it becomes a FAILED verdict, never a phantom "running" forever.
const RUN_PERSIST_TAIL = 32768;
function persistRun(r) {
  state.lastRun = { id: r.id, repo: r.repo, action: r.action, by: r.by,
    startedAt: r.startedAt, finishedAt: r.finishedAt || null, status: r.status,
    exitCode: r.exitCode, pull: !!r.pull, dryRun: !!r.dryRun,
    output: String(r.output || '').slice(-RUN_PERSIST_TAIL),
    totalBytes: r.totalBytes || 0 };
}
(function restoreLastRun() {
  const r = state.lastRun;
  if (!r || typeof r.repo !== 'string' || typeof r.action !== 'string' ||
      typeof r.status !== 'string' || typeof r.startedAt !== 'string') return;
  currentRun = { ...r, output: String(r.output || ''),
    totalBytes: r.totalBytes || Buffer.byteLength(String(r.output || '')),
    child: null, timer: null, banner: null };
  if (currentRun.status === 'running') {
    currentRun.status = 'interrupted';
    currentRun.exitCode = null;
    currentRun.finishedAt = now();
    const banner = (currentRun.output && !currentRun.output.endsWith('\n') ? '\n' : '') +
      runBanner(currentRun);
    currentRun.output = (currentRun.output + banner).slice(-262144);
    currentRun.totalBytes += Buffer.byteLength(banner);
    audit('run_interrupted', currentRun.by || 'server',
      { detail: `${currentRun.repo} ${currentRun.action} interrupted by server restart` });
    persistRun(currentRun);
    save(); // round AX: never throws; verdict stays in memory if disk is broken
  }
})();
function finishRun(r, status, exitCode) {
  if (r.status !== 'running') return;
  r.status = status; r.exitCode = exitCode; r.finishedAt = now();
  // Verdict last line, appended once. Late output after a stop/timeout
  // is spliced in BEFORE it (see onData), never after.
  if (!/(COMPLETED SUCCESS!!!|COMPLETELY FAILED!!!)[^\n]*\n?$/.test(r.output.trimEnd())) {
    const banner = (r.output && !r.output.endsWith('\n') ? '\n' : '') + runBanner(r);
    r.output = (r.output + banner).slice(-262144);
    r.totalBytes += Buffer.byteLength(banner);
    r.banner = banner;
  }
  clearTimeout(r.timer);
  audit(status === 'killed' ? 'run_stopped' : status === 'timeout' ? 'run_timeout' : 'run_finished',
        r.by, { detail: `${r.repo} ${r.action}`, exitCode });
  persistRun(r);
  save(); broadcast('run', runView(r));
}
function killRun(r, status) {
  if (!r || r.status !== 'running') return false;
  try { process.kill(-r.child.pid, 'SIGTERM'); } catch { try { r.child.kill('SIGTERM'); } catch {} }
  setTimeout(() => { try { process.kill(-r.child.pid, 'SIGKILL'); } catch {} }, 5000).unref();
  finishRun(r, status, null);
  return true;
}
async function startRun(me, b) {
  const unknown = unknownField(b, ['repo', 'action', 'pull', 'dryRun']); // round BK
  if (unknown) return { code: 400, error: unknown };
  const flagProblem = boolProblem('pull', b.pull) || boolProblem('dryRun', b.dryRun);
  if (flagProblem) return { code: 400, error: flagProblem }; // round BC
  const repo = typeof b.repo === 'string' ? b.repo : ''; // round BE
  const action = typeof b.action === 'string' ? b.action : '';
  const list = await erinList();
  const entry = list.repos.find(r => r.id === repo);
  if (!entry || !entry.actions.some(a => a.name === action))
    return { code: 400, error: `not an allowlisted repo/action: ${repo} ${action}` };
  // Round BJ: pull-first with show/pull/pull-all either pulled
  // when "show" promised to run nothing, or double-pulled.
  // Refuse before spawning, plainly, instead of surprising Erin.
  if (b.pull && ['show', 'pull', 'pull-all'].includes(action))
    return { code: 400, error: `--pull does not combine with ${action} (show runs nothing; pull/pull-all already pull)` };
  if (currentRun && currentRun.status === 'running')
    return { code: 409, error: `already running: ${currentRun.repo} ${currentRun.action} (stop it first)`,
             run: runView(currentRun) };
  const args = [ERIN_SCRIPT, repo, action];
  if (b.pull) args.push('--pull');
  if (b.dryRun) args.push('--dry-run');
  const env = { ...process.env,
    // Terminal colours in the panel, like Erin's own terminal: erin.sh
    // banners/commands + cargo/git colour even though stdout is a pipe.
    // ui.js renders ANSI SGR safely (text nodes only, no innerHTML).
    ERIN_COLOR: 'always', FORCE_COLOR: '1', CLICOLOR_FORCE: '1',
    CARGO_TERM_COLOR: 'always', TERM: process.env.TERM || 'xterm-256color',
    DISPLAY: process.env.DISPLAY || ':0',
    XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid ? process.getuid() : 1000}` };
  if (process.env.WAYLAND_DISPLAY) env.WAYLAND_DISPLAY = process.env.WAYLAND_DISPLAY;
  const child = spawn('bash', args, { env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
  const r = { id: id('run'), repo, action, by: me.id, startedAt: now(), status: 'running',
              exitCode: null, pull: !!b.pull, dryRun: !!b.dryRun,
              output: '', totalBytes: 0, child, timer: null };
  currentRun = r;
  const onData = chunk => {
    const text = chunk.toString('utf8');
    r.totalBytes += Buffer.byteLength(text);
    if (r.banner && r.output.endsWith(r.banner))
      r.output = (r.output.slice(0, -r.banner.length) + text + r.banner).slice(-262144);
    else
      r.output = (r.output + text).slice(-262144); // keep last 256 KiB
  };
  child.stdout.on('data', onData); child.stderr.on('data', onData);
  child.on('error', e => { onData(`spawn failed: ${e.message}\n`); finishRun(r, 'failed', null); });
  child.on('close', code => finishRun(r, code === 0 ? 'done' : 'failed', code));
  r.timer = setTimeout(() => { onData(`\n[clubhouse] timeout after ${ERIN_TIMEOUT_MS}ms — killing\n`);
                                killRun(r, 'timeout'); }, ERIN_TIMEOUT_MS);
  r.timer.unref();
  audit('run_started', me.id, { detail: `${repo} ${action}${b.pull ? ' --pull' : ''}${b.dryRun ? ' --dry-run' : ''}` });
  persistRun(r); // running marker: a restart mid-run restores as interrupted
  save(); broadcast('run', runView(r));
  return { code: 201, run: runView(r) };
}

// ---- server self-update (Erin 2026-12-23): button in Run panel ----
// Human cookie + CSRF only (route below), explicit confirm required,
// refused while a Run job is executing (restart would interrupt it).
// The updater runs outside this process (systemd-run transient unit,
// setsid fallback) so `systemctl --user restart agent-server` cannot
// kill it halfway. It pulls ff-only, syntax-checks, restarts, and
// health-checks; failure before restart leaves the old server up.
const BOOT_ID = crypto.randomBytes(8).toString('hex');
const BOOT_AT = new Date().toISOString();
const UPDATE_SCRIPT = envPath('AGENT_SERVER_UPDATE_SCRIPT', path.join(DIR, 'update-server.sh'));
function serverUpdateStatus() {
  try {
    const v = JSON.parse(fs.readFileSync(path.join(DIR, '.server-update.json'), 'utf8'));
    if (isObj(v) && typeof v.state === 'string')
      return { state: v.state.slice(0, 32), detail: String(v.detail || '').slice(0, 200),
               at: String(v.at || '').slice(0, 40), head: String(v.head || '').slice(0, 40) };
  } catch { /* never updated yet */ }
  return null;
}
let updateStarting = false;
async function startServerUpdate(me, b) {
  const unknown = unknownField(b, ['confirm']);
  if (unknown) return { code: 400, error: unknown };
  if (b.confirm !== true)
    return { code: 400, error: 'confirm:true required — this pulls and restarts the clubhouse' };
  if (currentRun && currentRun.status === 'running')
    return { code: 409, error: `a Run job is executing (${currentRun.repo} ${currentRun.action}) — stop it or wait, restart would interrupt it` };
  if (updateStarting) return { code: 409, error: 'an update is already starting' };
  updateStarting = true;
  try {
    const env = { ...process.env, AGENT_SERVER_DIR: DIR, AGENT_SERVER_PORT: String(PORT),
      XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid ? process.getuid() : 1000}` };
    const launcher = process.env.AGENT_SERVER_UPDATE_LAUNCHER || 'auto';
    const run = (cmd, args) => new Promise((resolve, reject) =>
      execFile(cmd, args, { env, timeout: 20000 }, (e, stdout, stderr) =>
        e ? reject(new Error(`${cmd}: ${String(stderr || e.message).trim().slice(0, 300)}`)) : resolve(stdout)));
    if (launcher === 'direct') {
      const child = spawn('bash', [UPDATE_SCRIPT], { env, detached: true, stdio: 'ignore' });
      child.unref();
    } else {
      try {
        await run('systemd-run', ['--user', '--collect',
          `--unit=agent-server-update-${Date.now()}`, '/bin/bash', UPDATE_SCRIPT]);
      } catch (e) {
        if (launcher === 'systemd-run') throw e;
        const child = spawn('setsid', ['bash', UPDATE_SCRIPT], { env, detached: true, stdio: 'ignore' });
        child.unref();
      }
    }
    audit('server_update_started', me.id, { detail: 'git pull --ff-only + restart via update-server.sh' });
    save(); broadcast('audit', {});
    return { code: 202, update: { state: 'starting', bootId: BOOT_ID } };
  } catch (e) {
    return { code: 500, error: `could not start updater: ${e.message}` };
  } finally { updateStarting = false; }
}

// ---- browser UI state / writes (cookie auth, role + CSRF checked) ----
function uiState(me) {
  const rooms = Object.values(state.rooms).filter(r => canAccessRoom(me, r));
  const visible = new Set(rooms.map(r => r.id));
  return {
    me: { id: me.id, name: me.name, role: me.role, canWrite: me.canWrite },
    csrf: csrfFor(me), paused: state.gate.paused,
    server: { bootId: BOOT_ID, bootAt: BOOT_AT, update: serverUpdateStatus(),
      health: { ok: true, paused: state.gate.paused, persistenceOk: !saveError,
                uptimeSec: Math.floor(process.uptime()) } },
    roster: Object.entries(config.agents).map(([id, a]) =>
      ({ id, name: a.name, role: a.role || 'agent' })),
    rooms,
    messages: state.messages.filter(m => visible.has(m.room)).slice(-300),
    tasks: Object.values(state.tasks).map(taskView),
    locks: Object.values(state.locks).map(lockView),
    standup: standupSummary(now().slice(0, 10)),
    audit: state.audit.slice(-200), auditTotal: state.audit.length,
    activity: state.activity.slice(-200), activityTotal: state.activity.length,
    sessions: Object.values(state.sessions)
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
      .map(x => ({ id: x.id, game: x.game, seed: x.seed, room: x.room, seats: x.seats,
                   status: x.status, actions: x.actions.length,
                   createdBy: x.createdBy, createdAt: x.createdAt, approvedAt: x.approvedAt || null })),
    notes: state.notes.slice(-100).reverse(), notesTotal: state.notes.length,
    scores: scoreboard(),
    presence: state.presence, lanes: LANES, priorities: PRIORITIES,
    savings: savingsSummary(),
  };
}
async function uiBody(req) { // round AM: 400/413 propagate, not a 500
  return body(req);
}

const server = http.createServer(async (req, res) => {
  // Round AW (2026-12-22): request-target discipline. The URL parse
  // sat OUTSIDE the try, so one unauthenticated packet with a
  // malformed target (GET http://[::1) threw ERR_INVALID_URL and
  // crashed the whole clubhouse. Absolute-form targets were also
  // routed as if local (GET http://evil/health served /health),
  // '//health' and '/\health' silently became '/', and OPTIONS *
  // fell through to a misleading 401. Only origin-form targets are
  // real here (browsers/fetch/curl on the tailnet, no proxy): a
  // leading '/', no backslash, no '//' authority trick, parseable —
  // anything else is a headed 400 and the server stays up.
  let url;
  try {
    if (typeof req.url !== 'string' || !req.url.startsWith('/') ||
        req.url[1] === '/' || req.url.includes('\\'))
      throw new Error('not origin-form');
    url = new URL(req.url, 'http://x');
    if (url.host !== 'x') throw new Error('not origin-form');
  } catch { return send(res, 400, { error: 'malformed request target' }); }
  const parts = url.pathname.split('/').filter(Boolean);
  try {
    sweepExpired();
    // Round AU: a throttled address presenting credentials is refused
    // before any verification, on every route. Requests without
    // credential headers (health, cookie UI, spectator pages) pass.
    if (req.headers.authorization || req.headers['x-admin-token']) {
      const retry = authRetryAfter(req);
      if (retry) return send(res, 429,
        { error: `too many failed sign-ins from this address — retry in ${retry}s` },
        { 'retry-after': String(retry) });
    }
    if (url.pathname === '/health') {
      // Round AW: read routes are GET/HEAD-only (round AN covered
      // the writers); a DELETE /health is not a health check.
      if (req.method !== 'GET' && req.method !== 'HEAD')
        return send(res, 405, { error: 'health is GET-only' }, { allow: 'GET, HEAD' });
      const unknownQ = unknownParam(url, []); // round BL
      if (unknownQ) return send(res, 400, { error: unknownQ });
      const w = savingsSummary(0);
      return send(res, 200, { ok: true, bootId: BOOT_ID, bootAt: BOOT_AT,
        uptimeSec: Math.floor(process.uptime()), update: serverUpdateStatus(),
        paused: state.gate.paused,
        persistence: { ok: !saveError }, // round AX, no path/error leak
        games: Object.keys(GAMES),
        realtimeGames: Object.keys(REALTIME_GAMES), lanes: LANES,
        savings: { totalSavedTokens: w.totalSavedTokens, measuredSavedTokens: w.measuredSavedTokens, estimated: true, reports: w.reports, since: w.since },
        scores: { projects: scoreboard(0).projects.length, updates: state.scores.length } }); }

    // ---- spectator browser login / read-only pages ----
    if (url.pathname === '/login' && req.method === 'GET') {
      const unknownQ = unknownParam(url, ['next']); // round BL
      if (unknownQ) return send(res, 400, { error: unknownQ });
      const next = SPECTATOR_PAGES.includes(url.searchParams.get('next'))
        ? url.searchParams.get('next') : '/';
      if (spectator(req)) return sendRedirect(res, next);
      return sendHtml(res, 200, loginHtml(next));
    }
    if (url.pathname === '/login' && req.method === 'POST') {
      // Round AM: malformed/oversized login bodies refuse 400/413
      // on the login page, never a bare 500.
      const chunks = []; let bytes = 0;
      for await (const chunk of req) {
        bytes += chunk.length;
        if (bytes > 100000) {
          return sendHtml(res, 413, loginHtml('/', 'That sign-in was too large.'));
        }
        chunks.push(chunk);
      }
      const raw = Buffer.concat(chunks).toString('utf8');
      let token = '', next = '/';
      if ((req.headers['content-type'] || '').includes('application/json')) {
        let b = {};
        try { b = raw.trim() ? JSON.parse(raw) : {};
          if (raw.trim() && duplicateJsonKey(raw) != null) b = null; // round BI
        } catch { b = null; }
        if (!b || typeof b !== 'object' || Array.isArray(b)) {
          return sendHtml(res, 400, loginHtml('/', 'That sign-in was not readable.'));
        }
        if (unknownField(b, ['token', 'next'])) // round BK
          return sendHtml(res, 400, loginHtml('/', 'That sign-in was not readable.'));
        if (b.token != null && typeof b.token !== 'string')
          return sendHtml(res, 400, loginHtml('/', 'That sign-in was not readable.')); // round BE
        token = b.token || ''; next = typeof b.next === 'string' ? b.next : next;
      } else {
        const f = new URLSearchParams(raw); token = f.get('token') || ''; next = f.get('next') || next;
      }
      if (!SPECTATOR_PAGES.includes(next)) next = '/';
      // Round AU: same throttle on the login form (token in body,
      // so the header check above cannot see it). Empty token is
      // not a guess and never counts.
      if (String(token).trim()) {
        const retry = authRetryAfter(req);
        if (retry) return sendHtml(res, 429, loginHtml(next,
          `Too many failed sign-ins from this address — retry in ${retry}s.`),
          { 'retry-after': String(retry) });
      }
      const owner = tokenOwner(String(token).trim(), req);
      if (!owner) {
        return sendHtml(res, 401, loginHtml(next, 'That token was not recognised.'));
      }
      return sendRedirect(res, next, { 'set-cookie': spectatorCookie(owner) });
    }
    if (url.pathname === '/logout') {
      // Round AW: the UI link is GET (POST also fine); other
      // methods must not clear a cookie as a side effect.
      if (req.method !== 'GET' && req.method !== 'POST')
        return send(res, 405, { error: 'logout is GET/POST-only' }, { allow: 'GET, POST' });
      const unknownQ = unknownParam(url, []); // round BL
      if (unknownQ) return send(res, 400, { error: unknownQ });
      return sendRedirect(res, '/login',
        { 'set-cookie': `${COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0` });
    }
    if (req.method === 'GET' && SPECTATOR_PAGES.includes(url.pathname) && !auth(req) && !isAdmin(req)) {
      if (!spectator(req)) {
        return sendRedirect(res, '/login?next=' + encodeURIComponent(url.pathname));
      }
      if (url.pathname.startsWith('/games/'))
        return sendGamePage(res, own(REALTIME_GAMES, url.pathname.slice(7)));
      if (url.pathname === '/') return sendUiFile(res, 'ui.html', 'text/html; charset=utf-8');
      if (url.pathname === '/standup/today') {
        const dp = dateParam(url); // round BF
        if (dp.error) return send(res, 400, dp);
        return sendHtml(res, 200, standupHtml(standupSummary(dp.date)));
      }
      const aq = auditQuery(url); // round BF
      if (aq.error) return send(res, 400, aq);
      return sendHtml(res, 200, auditHtml(aq.entries));
    }
    if (url.pathname === '/' && req.method === 'GET') {
      // Bearer/admin callers without a cookie still land on the login page,
      // which sets the cookie the UI needs.
      return sendRedirect(res, '/login?next=/');
    }
    if (url.pathname === '/ui.css' && req.method === 'GET')
      return sendUiFile(res, 'ui.css', 'text/css; charset=utf-8');
    if (url.pathname === '/ui.js' && req.method === 'GET')
      return sendUiFile(res, 'ui.js', 'text/javascript; charset=utf-8');

    // ---- ALMOST! realtime relay (Erin/Joel spectate, agents drive) ----
    // Page + moves/state reads: spectator cookie or bearer. State posts
    // come from the spectator page (cookie, same-origin checked) or a
    // bearer caller. Moves are bearer-only and gate-checked: a paused
    // gate means no agent play, bots cover the orbs.
    if (parts[0] === 'games' && own(REALTIME_GAMES, parts[1])) {
      const game = own(REALTIME_GAMES, parts[1]), relay = game.relay;
      if (parts.length === 2 && req.method === 'GET') {
        if (!spectator(req) && !auth(req) && !isAdmin(req)) {
          return sendRedirect(res, '/login?next=' + encodeURIComponent('/games/' + parts[1]));
        }
        return sendGamePage(res, game);
      }
      // Round BG: exact shape — /games/almost/move/extra used to
      // move, /state/extra to overwrite relay state.
      if (parts.length !== 3)
        return send(res, 404, { error: `routes: GET /games/${parts[1]}, GET /games/${parts[1]}/moves, GET|POST /games/${parts[1]}/state, POST /games/${parts[1]}/move` });
      const viewer = spectator(req) || auth(req) || (isAdmin(req) ? { id: 'admin' } : null);
      if (parts[2] === 'moves' && req.method === 'GET') {
        if (!viewer) return send(res, 401, { error: 'sign-in required' });
        const unknownQ = unknownParam(url, []); // round BL
        if (unknownQ) return send(res, 400, { error: unknownQ });
        return send(res, 200, relay.moves);
      }
      if (parts[2] === 'state' && req.method === 'GET') {
        if (!viewer) return send(res, 401, { error: 'sign-in required' });
        const unknownQ = unknownParam(url, []); // round BL
        if (unknownQ) return send(res, 400, { error: unknownQ });
        return send(res, 200, relay.state);
      }
      if (parts[2] === 'state' && req.method === 'POST') {
        if (!viewer) return send(res, 401, { error: 'sign-in required' });
        if (!sameOrigin(req)) return send(res, 403, { error: 'same-origin only' });
        const b = await body(req); // round AM: object guaranteed
        const problem = relayStateProblem(b); // round AY: no poison
        if (problem) return send(res, 400, { error: problem });
        relay.state = b;
        return send(res, 200, { ok: true });
      }
      if (parts[2] === 'move' && req.method === 'POST') {
        const me = auth(req);
        if (!me) return send(res, 401, { error: 'bearer token required to play' });
        // Round AP: spectators watch, they do not move (same
        // rule as notes/scores/savings/standup writes).
        if (me.role === 'spectator') return send(res, 403, { error: 'spectators watch; agents and humans play' });
        if (state.gate.paused)
          return send(res, 423, { error: 'gate is paused by a human — no agent play until opened' });
        const b = await body(req); // round AM: object guaranteed
        if (b.player !== 0 && b.player !== 1)
          return send(res, 400, { error: 'player must be 0 or 1' });
        const moveProblem = relayMoveProblem(parts[1], b); // round BD
        if (moveProblem) return send(res, 400, { error: moveProblem });
        const clamp = v => Math.max(-1, Math.min(1, v || 0));
        if (parts[1] === 'heartbreak-orbit') {
          relay.moves[b.player] = { angle: ((b.angle % 360) + 360) % 360,
            power: Math.max(0, Math.min(100, b.power)),
            spin: clamp(b.spin), by: me.id, at: Date.now() };
        } else {
          relay.moves[b.player] = { dx: clamp(b.dx), dy: clamp(b.dy),
            sabotage: !!b.sabotage, by: me.id, at: Date.now() };
        }
        return send(res, 200, { ok: true, move: relay.moves[b.player] });
      }
      return send(res, 404, { error: `routes: GET /games/${parts[1]}, GET /games/${parts[1]}/moves, GET|POST /games/${parts[1]}/state, POST /games/${parts[1]}/move` });
    }

    // ---- clubhouse UI API (cookie only; bearer API below is unchanged) ----
    if (parts[0] === 'ui') {
      const me = spectator(req);
      if (!me) return send(res, 401, { error: 'browser sign-in required' });
      if (url.pathname === '/ui/state' && req.method === 'GET') {
        const unknownQ = unknownParam(url, []); // round BL
        if (unknownQ) return send(res, 400, { error: unknownQ });
        const last = Date.parse(state.presence[me.id] || 0);
        if (!last || Date.now() - last > 60000) { state.presence[me.id] = now(); save(); }
        return send(res, 200, uiState(me));
      }
      if (url.pathname === '/ui/events' && req.method === 'GET') {
        const unknownQ = unknownParam(url, []); // round BL
        if (unknownQ) return send(res, 400, { error: unknownQ });
        addSseClient(req, res, me.id);
        return;
      }
      if (url.pathname === '/ui/server-update' && req.method === 'GET') {
        const unknownQ = unknownParam(url, []);
        if (unknownQ) return send(res, 400, { error: unknownQ });
        return send(res, 200, { bootId: BOOT_ID, bootAt: BOOT_AT, update: serverUpdateStatus(),
                                health: { ok: true, paused: state.gate.paused, persistenceOk: !saveError, uptimeSec: Math.floor(process.uptime()) },
                                runRunning: !!(currentRun && currentRun.status === 'running'),
                                canUpdate: me.canWrite });
      }
      if (url.pathname === '/ui/run/list' && req.method === 'GET') {
        const unknownQ = unknownParam(url, []); // round BL
        if (unknownQ) return send(res, 400, { error: unknownQ });
        try { return send(res, 200, { ...(await erinList()), run: runView(currentRun),
                                      canRun: me.canWrite }); }
        catch (e) { return send(res, 500, { error: e.message }); }
      }
      if (url.pathname === '/ui/run/status' && req.method === 'GET') {
        const dupSince = unknownParam(url, ['since']); // rounds BG/BL
        if (dupSince) return send(res, 400, { error: dupSince });
        const sinceRaw = url.searchParams.get('since'); // round BF
        if (sinceRaw != null && sinceRaw !== '' && !/^\d+$/.test(sinceRaw))
          return send(res, 400, { error: 'since must be a byte offset (non-negative integer)' });
        const since = Number(sinceRaw) || 0;
        const r = currentRun;
        if (!r) return send(res, 200, { run: null, output: '', offset: 0 });
        const dropped = r.totalBytes - Buffer.byteLength(r.output);
        const from = Math.max(0, since - dropped);
        return send(res, 200, { run: runView(r),
          output: Buffer.from(r.output).slice(from).toString('utf8'),
          offset: r.totalBytes, truncated: since < dropped });
      }
      if (url.pathname === '/ui/notes' && req.method === 'GET') {
        // Server-side notes search past the 100 loaded in /ui/state
        // (2026-12-22): same q/tag/limit as bearer GET /notes, cookie
        // auth so the humans panel can reach older notes. Read-only.
        const nq = notesQuery(url); // round BF
        return nq.error ? send(res, 400, nq) : send(res, 200, nq);
      }
      if (url.pathname === '/ui/audit' && req.method === 'GET') {
        // Server-side audit search past the 200 loaded in /ui/state
        // (2026-12-22), symmetric to /ui/notes: same q terms as the
        // panel filter (and bearer GET /audit?q=), cookie auth,
        // newest first like notes, honest total. Read-only.
        const r = auditQuery(url); // round BF
        if (r.error) return send(res, 400, r);
        return send(res, 200, { entries: [...r.entries].reverse(), total: r.total });
      }
      if (req.method !== 'POST') return send(res, 404, { error: 'unknown ui route' });
      if (!me.canWrite)
        return send(res, 403, { error: `${me.role} browser sign-in is read-only — sign in with a human token to write` });
      if (!csrfOk(req, me)) return send(res, 403, { error: 'CSRF check failed — reload the clubhouse page' });
      const b = await uiBody(req);
      if (!b) return send(res, 400, { error: 'JSON body required' });
      if (url.pathname === '/ui/server-update') {
        const r = await startServerUpdate(me, b);
        return send(res, r.code, r.error ? { error: r.error } : { update: r.update });
      }
      if (url.pathname === '/ui/run') {
        const r = await startRun(me, b);
        return send(res, r.code, r.error ? { error: r.error, run: r.run || null } : { run: r.run });
      }
      if (url.pathname === '/ui/run/stop') {
        const unknown = unknownField(b, []); // round BK
        if (unknown) return send(res, 400, { error: unknown });
        if (!currentRun || currentRun.status !== 'running')
          return send(res, 409, { error: 'nothing is running' });
        killRun(currentRun, 'killed');
        return send(res, 200, { run: runView(currentRun) });
      }
      if (url.pathname === '/ui/messages') {
        const unknown = unknownField(b, ['room', 'body', 'thread']); // BK
        if (unknown) return send(res, 400, { error: unknown });
        const room = own(state.rooms, b.room);
        if (!room) return send(res, 404, { error: 'no such room' });
        if (!b.body || typeof b.body !== 'string' || !b.body.trim())
          return send(res, 400, { error: 'body string required' });
        if (b.body.length > MESSAGE_MAX) return send(res, 400, { error: `message too long (${MESSAGE_MAX} chars max)` });
        const uiThread = textProblem('thread', b.thread, THREAD_MAX);
        if (uiThread) return send(res, 400, { error: uiThread });
        const msg = { id: id('m'), room: room.id, from: me.id, thread: b.thread || null,
                      body: b.body, at: now() };
        state.messages.push(msg); state.presence[me.id] = now(); save();
        broadcast('message', msg);
        return send(res, 201, msg);
      }
      if (url.pathname === '/ui/notes') {
        const unknown = unknownField(b, ['title', 'body', 'tags']); // BK
        if (unknown) return send(res, 400, { error: unknown });
        const r = createNote(me.id, b);
        return r.error ? send(res, 400, r) : send(res, 201, r.note);
      }
      if (url.pathname === '/ui/scores') {
        const unknown = unknownField(b, ['project', 'percent', 'name', 'scope',
          'pushedHead', 'pushed', 'local', 'evidence', 'proofsOwed']); // BK
        if (unknown) return send(res, 400, { error: unknown });
        const r = createScore(me.id, b);
        return r.error ? send(res, 400, r) : send(res, 201, r.entry);
      }
      if (url.pathname === '/ui/rooms') {
        const unknown = unknownField(b, ['id', 'title', 'allow']); // BK
        if (unknown) return send(res, 400, { error: unknown });
        const roomId = laneOf(b.id);
        if (!roomId) return send(res, 400, { error: 'room id slug required' });
        if (own(state.rooms, roomId)) return send(res, 409, { error: `room ${roomId} already exists` });
        if (b.title != null && typeof b.title !== 'string')
          return send(res, 400, { error: 'title string required' });
        const roomTitle = (b.title || '').trim();
        if (roomTitle.length > ROOM_TITLE_MAX)
          return send(res, 400, { error: `title too long (${ROOM_TITLE_MAX} chars max)` });
        const allow = roomAllow(b.allow); // round AK caps
        if (allow.error) return send(res, 400, allow);
        // Blank title falls back to the id, never a blank room
        // button (rounds AG/AH).
        state.rooms[roomId] = { id: roomId, title: roomTitle || roomId, allow: allow.allow };
        audit('room_created', me.id, { detail: roomId });
        save(); broadcast('room', state.rooms[roomId]);
        return send(res, 201, state.rooms[roomId]);
      }
      if (url.pathname === '/ui/tasks') {
        const unknown = unknownField(b, ['title', 'lane', 'project',
          'priority', 'notes']); // round BK
        if (unknown) return send(res, 400, { error: unknown });
        const r = createTask(me.id, b);
        return r.error ? send(res, 400, r) : send(res, 201, taskView(r.task));
      }
      if (parts[1] === 'tasks' && parts[3] === 'revoke' && parts.length === 4) { // round BG
        const unknown = unknownField(b, []); // round BK
        if (unknown) return send(res, 400, { error: unknown });
        const t = own(state.tasks, parts[2]);
        if (!t) return send(res, 404, { error: 'no such task' });
        if (t.status !== 'claimed') // round BH
          return send(res, 409, { error: `task is ${t.status} — no claim to revoke`, task: taskView(t) });
        t.history.push({ event: 'claim_revoked', by: me.id, was: t.claimedBy, at: now() });
        audit('claim_revoked', me.id, { lane: t.lane, taskId: t.id, was: t.claimedBy, baseSha: t.baseSha || null });
        if (t.status === 'claimed') { t.status = 'open'; t.claimedBy = null; t.claimExpiresAt = null; }
        save(); broadcast('task', { id: t.id, status: t.status, revoked: true });
        return send(res, 200, taskView(t));
      }
      if (parts[1] === 'locks' && parts[3] === 'revoke' && parts.length === 4) { // round BG
        const unknown = unknownField(b, []); // round BK
        if (unknown) return send(res, 400, { error: unknown });
        const lane = laneOf(parts[2]);
        if (!lane) return send(res, 400, { error: 'lane slug required' }); // round BH
        const was = own(state.locks, lane);
        if (!was) return send(res, 200, { lane, revoked: false, was: null }); // BH: no receipt
        delete state.locks[lane];
        audit('lock_revoked', me.id, { lane, was: was.holder,
                                       headSha: was.headSha || null, intent: was.intent });
        save(); broadcast('lock', { lane, holder: null, revoked: true });
        return send(res, 200, { lane, revoked: true, was: lockView(was) });
      }
      if (url.pathname === '/ui/gate') {
        const unknown = unknownField(b, ['paused']); // round BK
        if (unknown) return send(res, 400, { error: unknown });
        if (typeof b.paused !== 'boolean') return send(res, 400, { error: 'paused boolean required' });
        const changed = state.gate.paused !== b.paused; // round BH
        if (changed) {
          state.gate.paused = b.paused;
          audit(state.gate.paused ? 'gate_paused' : 'gate_opened', me.id, {});
          save(); broadcast('gate', state.gate);
        }
        return send(res, 200, { gate: state.gate, changed });
      }
      if (url.pathname === '/ui/standup') {
        const unknown = unknownField(b, ['priorities', 'blockers', 'plan']); // BK
        if (unknown) return send(res, 400, { error: unknown });
        const prio = standupList('priorities', b.priorities); // round BE
        const block = standupList('blockers', b.blockers);
        if (prio.error || block.error)
          return send(res, 400, { error: prio.error || block.error });
        const priorities = prio.list, blockers = block.list;
        if (!priorities.length && !b.plan) return send(res, 400, { error: 'priorities or plan required' });
        const problem = standupListProblem('priorities', priorities) ||
          standupListProblem('blockers', blockers) || // round AK: AH missed these
          standupPlanProblem(b.plan); // round AH caps
        if (problem) return send(res, 400, { error: problem });
        const date = now().slice(0, 10);
        const entry = { id: id('su'), date, from: me.id, role: 'human', at: now(),
          plan: b.plan || null, priorities, intendedPushes: [], blockers };
        state.standup.push(entry);
        const msg = { id: id('m'), room: 'standup', from: me.id, thread: date,
          body: `Priorities: ${priorities.join('; ') || entry.plan}`, at: now() };
        state.messages.push(msg); save();
        broadcast('standup', entry); broadcast('message', msg);
        return send(res, 201, entry);
      }
      if (parts[1] === 'sessions' && parts[3] === 'approve' && parts.length === 4) { // round BG
        const unknown = unknownField(b, []); // round BK
        if (unknown) return send(res, 400, { error: unknown });
        const sess = own(state.sessions, parts[2]);
        if (!sess) return send(res, 404, { error: 'no such session' });
        if (sess.status !== 'pending_approval') // round BH
          return send(res, 409, { error: `session already ${sess.status}`, id: sess.id, status: sess.status });
        sess.status = 'approved'; sess.approvedAt = now();
        audit('session_approved', me.id, { sessionId: sess.id, detail: sess.game });
        save(); broadcast('session', { id: sess.id, status: sess.status });
        return send(res, 200, { id: sess.id, status: sess.status });
      }
      return send(res, 404, { error: 'unknown ui route' });
    }

    // ---- admin (humans only) ----
    if (parts[0] === 'admin') {
      if (!isAdmin(req)) return send(res, 403, { error: 'admin token required' });
      // Round AN (2026-12-22): every admin route writes, so all
      // are POST-only — a stray GET /admin/gate used to open the
      // gate (empty body, paused=undefined). Refuse, change nothing.
      if (req.method !== 'POST')
        return send(res, 405, { error: 'admin routes are POST-only' });
      const b = await body(req);
      if (url.pathname === '/admin/gate') {
        const unknown = unknownField(b, ['paused']); // round BK
        if (unknown) return send(res, 400, { error: unknown });
        const gateProblem = boolProblem('paused', b.paused, true); // round BC
        if (gateProblem) return send(res, 400, { error: gateProblem });
        const changed = state.gate.paused !== b.paused; // round BH
        if (changed) {
          state.gate.paused = b.paused;
          audit(state.gate.paused ? 'gate_paused' : 'gate_opened', 'human-admin', {});
          save();
          broadcast('gate', state.gate);
        }
        return send(res, 200, { gate: state.gate, changed });
      }
      if (url.pathname === '/admin/rooms') {
        const unknown = unknownField(b, ['id', 'title', 'allow']); // BK
        if (unknown) return send(res, 400, { error: unknown });
        // Round AK parity with /ui/rooms (slug, title cap,
        // validated allow); re-adding still updates the room
        // (admin.js add-room deploy flow), but a refused write
        // leaves the existing room untouched.
        const roomId = laneOf(b.id);
        if (!roomId) return send(res, 400, { error: 'room id slug required' });
        if (b.title != null && typeof b.title !== 'string')
          return send(res, 400, { error: 'title string required' });
        const roomTitle = (b.title || '').trim();
        if (roomTitle.length > ROOM_TITLE_MAX)
          return send(res, 400, { error: `title too long (${ROOM_TITLE_MAX} chars max)` });
        const allow = roomAllow(b.allow);
        if (allow.error) return send(res, 400, allow);
        state.rooms[roomId] = { id: roomId, title: roomTitle || roomId, allow: allow.allow };
        audit('room_created', 'human-admin', { detail: roomId });
        save(); return send(res, 201, state.rooms[roomId]);
      }
      if (parts[1] === 'sessions' && parts[3] === 'approve' && parts.length === 4) { // round BG
        const unknown = unknownField(b, []); // round BK
        if (unknown) return send(res, 400, { error: unknown });
        const s = own(state.sessions, parts[2]);
        if (!s) return send(res, 404, { error: 'no such session' });
        if (s.status !== 'pending_approval') // round BH
          return send(res, 409, { error: `session already ${s.status}`, id: s.id, status: s.status });
        s.status = 'approved'; s.approvedAt = now();
        audit('session_approved', 'human-admin', { sessionId: s.id, detail: s.game });
        save();
        broadcast('session', { id: s.id, status: s.status });
        return send(res, 200, { id: s.id, status: s.status });
      }
      if (url.pathname === '/admin/tasks' && req.method === 'POST') {
        const unknown = unknownField(b, ['title', 'lane', 'project',
          'priority', 'notes', 'createdBy']); // round BK
        if (unknown) return send(res, 400, { error: unknown });
        if (b.createdBy != null && (typeof b.createdBy !== 'string' ||
            !b.createdBy.trim() || b.createdBy.length > 64 || /\s/.test(b.createdBy)))
          return send(res, 400, { error: 'createdBy must be an agent id (64 chars max, no spaces)' }); // round BE
        const r = createTask(b.createdBy || 'human-admin', b);
        return r.error ? send(res, 400, r) : send(res, 201, taskView(r.task));
      }
      if (parts[1] === 'tasks' && parts[3] === 'revoke' && parts.length === 4) { // round BG
        const unknown = unknownField(b, []); // round BK
        if (unknown) return send(res, 400, { error: unknown });
        const t = own(state.tasks, parts[2]);
        if (!t) return send(res, 404, { error: 'no such task' });
        if (t.status !== 'claimed') // round BH
          return send(res, 409, { error: `task is ${t.status} — no claim to revoke`, task: taskView(t) });
        t.history.push({ event: 'claim_revoked', by: 'human-admin', was: t.claimedBy, at: now() });
        audit('claim_revoked', 'human-admin', { lane: t.lane, taskId: t.id, was: t.claimedBy, baseSha: t.baseSha || null });
        if (t.status === 'claimed') { t.status = 'open'; t.claimedBy = null; t.claimExpiresAt = null; }
        save(); broadcast('task', { id: t.id, status: t.status, revoked: true });
        return send(res, 200, taskView(t));
      }
      if (parts[1] === 'locks' && parts[3] === 'revoke' && parts.length === 4) { // round BG
        const unknown = unknownField(b, []); // round BK
        if (unknown) return send(res, 400, { error: unknown });
        const lane = laneOf(parts[2]);
        if (!lane) return send(res, 400, { error: 'lane slug required' }); // round BH
        const was = own(state.locks, lane);
        if (!was) return send(res, 200, { lane, revoked: false, was: null }); // BH: no receipt
        delete state.locks[lane];
        audit('lock_revoked', 'human-admin', { lane, was: was.holder,
                                               headSha: was.headSha || null, intent: was.intent });
        save(); broadcast('lock', { lane, holder: null, revoked: true });
        return send(res, 200, { lane, revoked: true, was: lockView(was) });
      }
      return send(res, 404, { error: 'unknown admin route' });
    }

    // Humans with the admin token can read receipts without an agent token.
    if (req.method === 'GET' && isAdmin(req) && url.pathname === '/notes') {
      const nq = notesQuery(url); // round BF
      return nq.error ? send(res, 400, nq) : send(res, 200, nq);
    }
    if (req.method === 'GET' && isAdmin(req) && url.pathname === '/scores') {
      const dup = unknownParam(url, ['limit']); // rounds BG/BL
      if (dup) return send(res, 400, { error: dup });
      const lim = limitParam(url, 50, 500);
      return lim == null ? send(res, 400, { error: 'limit must be an integer' })
                         : send(res, 200, scoreboard(lim));
    }
    if (req.method === 'GET' && isAdmin(req) && url.pathname === '/savings') {
      const dup = unknownParam(url, ['limit']); // rounds BG/BL
      if (dup) return send(res, 400, { error: dup });
      const lim = limitParam(url, 20, 200);
      return lim == null ? send(res, 400, { error: 'limit must be an integer' })
                         : send(res, 200, savingsSummary(lim));
    }
    if (req.method === 'GET' && isAdmin(req) && (url.pathname === '/audit' || url.pathname === '/pushes')) {
      const q = auditQuery(url, url.pathname === '/pushes' ? 'push_reported' : undefined);
      if (q.error) return send(res, 400, q); // round BF
      return send(res, 200, url.pathname === '/pushes' ? { pushes: q.entries, total: q.total }
                                                        : { entries: q.entries, total: q.total });
    }
    if (req.method === 'GET' && isAdmin(req) && (url.pathname === '/audit/page' || url.pathname === '/audit.html')) {
      const aq = auditQuery(url);
      if (aq.error) return send(res, 400, aq);
      return sendHtml(res, 200, auditHtml(aq.entries));
    }

    // ---- agent / spectator routes ----
    const me = auth(req);
    if (!me) return send(res, 401, { error: 'bearer token required (issued by a human via admin.js)' });
    if (url.pathname === '/whoami') {
      if (req.method !== 'GET') // round AW: read route, GET-only
        return send(res, 405, { error: 'whoami is GET-only' }, { allow: 'GET' });
      const unknownQ = unknownParam(url, []); // round BL
      if (unknownQ) return send(res, 400, { error: unknownQ });
      return send(res, 200, { ...me, paused: state.gate.paused });
    }
    if (url.pathname === '/presence' && req.method === 'POST') {
      const unknown = unknownField(await body(req), []); // rounds BH/BK
      if (unknown) return send(res, 400, { error: unknown });
      state.presence[me.id] = now();
      // Heartbeat keeps your claims/locks alive; silence lets
      // them expire. Round AP: while the gate is paused an
      // agent presence ping still shows them waiting, but must
      // not extend holds — the per-hold heartbeats already
      // refuse 423 paused, and this route was the bypass that
      // kept a paused agent's claim/lock alive forever.
      const extended = !(state.gate.paused && me.role === 'agent');
      if (extended) {
        for (const t of Object.values(state.tasks))
          if (t.status === 'claimed' && t.claimedBy === me.id && t.claimTtlMs) t.claimExpiresAt = expiry(t.claimTtlMs);
        for (const l of Object.values(state.locks))
          if (l.holder === me.id && l.ttlMs) l.expiresAt = expiry(l.ttlMs);
      }
      save();
      return send(res, 200, { presence: state.presence,
                              paused: state.gate.paused, extended });
    }
    if (url.pathname === '/activity') {
      // Worker activity checklist (Erin 2026-12-23): one tiny POST
      // per step, like the subagent checklist in chat — no streaming,
      // no logs. Capped label/worker, newest 500 kept, identical
      // heartbeat within a minute dedupes. Does not extend claims.
      if (req.method === 'GET') {
        const dup = unknownParam(url, ['limit', 'agent']);
        if (dup) return send(res, 400, { error: dup });
        const lim = limitParam(url, 50, 200);
        if (lim == null) return send(res, 400, { error: 'limit must be an integer' });
        const agent = url.searchParams.get('agent');
        const all = agent ? state.activity.filter(e => e.actor === agent) : state.activity;
        return send(res, 200, { activity: all.slice(-lim), total: all.length });
      }
      if (req.method !== 'POST')
        return send(res, 405, { error: 'activity is GET or POST' }, { allow: 'GET, POST' });
      if (me.role === 'spectator')
        return send(res, 403, { error: 'spectators watch; agents report activity' });
      const b = await body(req);
      const unknown = unknownField(b, ['label', 'worker', 'status', 'lane', 'taskId']);
      if (unknown) return send(res, 400, { error: unknown });
      const label = typeof b.label === 'string' ? b.label.trim() : '';
      if (!label || label.length > 160)
        return send(res, 400, { error: 'label string required (160 chars max)' });
      const worker = b.worker == null ? '' :
        (typeof b.worker === 'string' ? b.worker.trim() : null);
      if (worker == null || worker.length > 80)
        return send(res, 400, { error: 'worker string required (80 chars max)' });
      const status = b.status == null ? 'working' : b.status;
      if (!['started','working','done','blocked','failed'].includes(status))
        return send(res, 400, { error: 'status must be started|working|done|blocked|failed' });
      const laneR = laneField(b);
      if (laneR.error) return send(res, 400, { error: laneR.error });
      if (b.taskId != null && (typeof b.taskId !== 'string' || b.taskId.length > 64))
        return send(res, 400, { error: 'taskId string required (64 chars max)' });
      state.presence[me.id] = now();
      const last = state.activity[state.activity.length - 1];
      if (last && last.actor === me.id && last.worker === worker &&
          last.label === label && last.status === status &&
          Date.now() - Date.parse(last.at || 0) < 60000) {
        save();
        return send(res, 200, { activity: last, deduped: true });
      }
      const entry = { id: id('a'), actor: me.id, worker, label, status,
                      lane: laneR.lane || null, taskId: b.taskId || null, at: now() };
      state.activity.push(entry);
      if (state.activity.length > 500) state.activity = state.activity.slice(-500);
      save(); broadcast('activity', entry);
      return send(res, 201, { activity: entry, deduped: false });
    }
    if (url.pathname === '/events') { // SSE spectating / live feed
      // Round AW: GET-only like /ui/events — a POST used to open a
      // timeout-exempt stream with its body never consumed.
      if (req.method !== 'GET')
        return send(res, 405, { error: 'events is GET-only' }, { allow: 'GET' });
      const unknownQ = unknownParam(url, []); // round BL
      if (unknownQ) return send(res, 400, { error: unknownQ });
      addSseClient(req, res, me.id);
      return;
    }
    if (url.pathname === '/rooms' && req.method === 'GET') {
      const unknownQ = unknownParam(url, []); // round BL
      if (unknownQ) return send(res, 400, { error: unknownQ });
      return send(res, 200, { rooms: Object.values(state.rooms).filter(r => canAccessRoom(me, r)) }); }

    if (parts[0] === 'rooms' && parts[2] === 'messages' && parts.length === 3) { // round BG exact shape
      const room = own(state.rooms, parts[1]);
      if (!room) return send(res, 404, { error: 'no such room' });
      if (!canAccessRoom(me, room))
        return send(res, 403, { error: `${me.id} not on allowlist for room ${room.id}` });
      if (req.method === 'GET') {
        const dup = unknownParam(url, ['since', 'limit']); // rounds BG/BL
        if (dup) return send(res, 400, { error: dup });
        const since = url.searchParams.get('since') || ''; // round BF
        if (since && !/^m-[0-9a-f]+$/.test(since))
          return send(res, 400, { error: 'since must be a message id (m-…)' });
        const lim = limitParam(url, null, 500);
        if (url.searchParams.get('limit') && lim == null)
          return send(res, 400, { error: 'limit must be an integer' });
        // Round BG: ids are random hex, so `m.id > since` returned
        // an arbitrary lexicographic subset, not "after this
        // message" — a poller silently missed/replayed messages.
        // Since means stored order after that id in this room; an
        // id from another room / no room refuses instead of
        // guessing a position.
        const roomMsgs = state.messages.filter(m => m.room === room.id);
        let all = roomMsgs;
        if (since) {
          const at = roomMsgs.findIndex(m => m.id === since);
          if (at < 0)
            return send(res, 400, { error: `since message ${since} is not in room ${room.id}` });
          all = roomMsgs.slice(at + 1);
        }
        const messages = lim == null ? all : all.slice(0, lim);
        return send(res, 200, { messages, total: all.length,
                                truncated: messages.length < all.length });
      }
      if (req.method === 'POST') {
        if (state.gate.paused && me.role !== 'human') return send(res, 423, { error: 'server paused by humans — discussion not currently allowed' });
        if (me.role === 'spectator') return send(res, 403, { error: 'spectators watch; agents and humans talk' });
        const b = await body(req);
        const unknown = unknownField(b, ['body', 'thread']); // round BK
        if (unknown) return send(res, 400, { error: unknown });
        if (!b.body || typeof b.body !== 'string' || !b.body.trim())
          return send(res, 400, { error: 'body string required' });
        // Round AJ: this bearer route never had the UI route's cap.
        if (b.body.length > MESSAGE_MAX) return send(res, 400, { error: `message too long (${MESSAGE_MAX} chars max)` });
        const threadProblem = textProblem('thread', b.thread, THREAD_MAX);
        if (threadProblem) return send(res, 400, { error: threadProblem });
        const msg = { id: id('m'), room: room.id, from: me.id, thread: b.thread || null, body: b.body, at: now() };
        state.messages.push(msg); save();
        broadcast('message', msg);
        return send(res, 201, msg);
      }
    }


    // ---- coordination: task board (humans feed it, agents claim) ----
    const agentGate = () => state.gate.paused && me.role === 'agent';
    if (url.pathname === '/tasks' && req.method === 'GET') {
      let tasks = Object.values(state.tasks);
      const dup = unknownParam(url, ['status', 'lane']); // rounds BG/BL
      if (dup) return send(res, 400, { error: dup });
      const statusQ = url.searchParams.get('status'), laneQ = url.searchParams.get('lane');
      if (statusQ && !['open', 'claimed', 'done'].includes(statusQ)) // round BF
        return send(res, 400, { error: 'status must be one of open, claimed, done' });
      if (laneQ && !laneOf(laneQ))
        return send(res, 400, { error: 'lane must be a slug (e.g. pluto)' });
      if (statusQ) tasks = tasks.filter(t => t.status === statusQ);
      if (laneQ) tasks = tasks.filter(t => t.lane === laneOf(laneQ));
      tasks.sort((a, b) => PRIORITIES.indexOf(b.priority) - PRIORITIES.indexOf(a.priority) || a.createdAt.localeCompare(b.createdAt));
      return send(res, 200, { tasks: tasks.map(taskView), lanes: LANES, paused: state.gate.paused });
    }
    if (url.pathname === '/tasks' && req.method === 'POST') {
      if (me.role !== 'human') return send(res, 403, { error: 'humans feed the board — agents claim, they do not assign themselves work' });
      const b = await body(req);
      const unknown = unknownField(b, ['title', 'lane', 'project',
        'priority', 'notes']); // round BK
      if (unknown) return send(res, 400, { error: unknown });
      const r = createTask(me.id, b);
      return r.error ? send(res, 400, r) : send(res, 201, taskView(r.task));
    }
    if (parts[0] === 'tasks' && parts[1] && parts[2] && parts.length === 3) { // round BG exact shape
      // Round AN: claim/heartbeat/release/complete write, so
      // POST-only — a GET used to claim/complete with an empty
      // body. Refuse before lookup/mutation, change nothing.
      if (req.method !== 'POST')
        return send(res, 405, { error: 'task actions are POST-only' });
      const t = own(state.tasks, parts[1]);
      if (!t) return send(res, 404, { error: 'no such task' });
      const action = parts[2];
      if (action === 'revoke' && req.method === 'POST') { // humans, even while paused
        if (me.role !== 'human') return send(res, 403, { error: 'only humans revoke claims' });
        const unknown = unknownField(await body(req), []); // rounds BH/BK
        if (unknown) return send(res, 400, { error: unknown });
        if (t.status !== 'claimed')
          return send(res, 409, { error: `task is ${t.status} — no claim to revoke`, task: taskView(t) });
        t.history.push({ event: 'claim_revoked', by: me.id, was: t.claimedBy, at: now() });
        audit('claim_revoked', me.id, { lane: t.lane, taskId: t.id, was: t.claimedBy, baseSha: t.baseSha || null });
        if (t.status === 'claimed') { t.status = 'open'; t.claimedBy = null; t.claimExpiresAt = null; }
        save(); broadcast('task', { id: t.id, status: t.status, revoked: true });
        return send(res, 200, taskView(t));
      }
      if (agentGate()) return send(res, 423, { error: 'server paused by humans — coordination not currently allowed' });
      const b = await body(req);
      const unknown = unknownField(b, action === 'claim'
        ? ['intent', 'ttlMs', 'ttlSeconds', 'baseSha', 'headSha']
        : action === 'complete' ? ['report', 'sha'] : []); // round BK
      if (unknown) return send(res, 400, { error: unknown });
      if (action === 'claim') {
        if (me.role !== 'agent') return send(res, 403, { error: 'only agents claim tasks' });
        const base = shaField(b, 'baseSha', 'headSha'); if (base.error) return send(res, 400, base);
        const claimIntent = textProblem('intent', b.intent, INTENT_MAX);
        if (claimIntent) return send(res, 400, { error: claimIntent });
        if (t.status !== 'open')
          return send(res, 409, { error: `task already ${t.status}${t.claimedBy ? ' by ' + t.claimedBy : ''}` +
              `${t.baseSha ? ' (base ' + t.baseSha + ')' : ''}${t.intent ? ': ' + t.intent : ''}` +
              ` (${fmtRemaining(remainingMs(t.claimExpiresAt))}) — claim rejected, no silent overwrite`,
                                   status: t.status, claimedBy: t.claimedBy, claimExpiresAt: t.claimExpiresAt,
                                   baseSha: t.baseSha || null, intent: t.intent,
                                   ttlRemainingMs: remainingMs(t.claimExpiresAt), task: taskView(t) });
        const ttl = ttlMs(b); if (!ttl) return send(res, 400, { error: 'ttlMs/ttlSeconds must be positive' });
        t.status = 'claimed'; t.claimedBy = me.id; t.claimedAt = now();
        t.claimTtlMs = ttl; t.claimExpiresAt = expiry(ttl);
        t.intent = b.intent && b.intent.trim() ? b.intent : null;
        t.baseSha = base.sha || null;
        t.history.push({ event: 'claimed', by: me.id, intent: t.intent, baseSha: t.baseSha, at: now() });
        audit('task_claimed', me.id, { lane: t.lane, taskId: t.id, intent: t.intent, baseSha: t.baseSha,
                                       expiresAt: t.claimExpiresAt });
        save(); broadcast('task', { id: t.id, status: t.status, claimedBy: me.id, lane: t.lane, baseSha: t.baseSha });
        return send(res, 200, taskView(t));
      }
      if (action === 'heartbeat') {
        if (t.status !== 'claimed') // round BH: done tasks keep claimedBy
          return send(res, 409, { error: `task is ${t.status} — no claim to heartbeat`, task: taskView(t) });
        if (t.claimedBy !== me.id) return send(res, 409, { error: `not your claim (holder: ${t.claimedBy})`, task: taskView(t) });
        t.claimExpiresAt = expiry(t.claimTtlMs || DEFAULT_TTL_MS); save();
        return send(res, 200, taskView(t));
      }
      if (action === 'release') {
        if (t.status !== 'claimed') // round BH
          return send(res, 409, { error: `task is ${t.status} — no claim to release`, task: taskView(t) });
        if (t.claimedBy !== me.id && me.role !== 'human') return send(res, 409, { error: `not your claim (holder: ${t.claimedBy})`, task: taskView(t) });
        t.history.push({ event: 'released', by: me.id, at: now() });
        audit('claim_released', me.id, { lane: t.lane, taskId: t.id, was: t.claimedBy, baseSha: t.baseSha || null });
        t.status = 'open'; t.claimedBy = null; t.claimExpiresAt = null; save();
        broadcast('task', { id: t.id, status: t.status, lane: t.lane });
        return send(res, 200, taskView(t));
      }
      if (action === 'complete') {
        if (t.status !== 'claimed') // round BH: no re-complete overwrite
          return send(res, 409, { error: `task is ${t.status} — only a claimed task completes`, task: taskView(t) });
        if (t.claimedBy !== me.id && me.role !== 'human')
          return send(res, 409, { error: `only the claimant (${t.claimedBy}) or a human completes this task`, task: taskView(t) });
        const done = shaField(b, 'sha'); if (done.error) return send(res, 400, done);
        // Cap checked before any mutation: a refused report
        // leaves the task claimed, never half-done (round AI).
        const reportProblem = textProblem('report', b.report, REPORT_MAX);
        if (reportProblem) return send(res, 400, { error: reportProblem });
        t.status = 'done'; t.completedBy = me.id; t.completedAt = now();
        t.report = b.report && b.report.trim() ? b.report : null; t.sha = done.sha || null;
        t.history.push({ event: 'completed', by: me.id, report: t.report, sha: t.sha, at: now() });
        audit('task_completed', me.id, { lane: t.lane, taskId: t.id, sha: t.sha, baseSha: t.baseSha || null,
                                         detail: t.report });
        if (t.sha) audit('push_reported', me.id, { lane: t.lane, taskId: t.id, sha: t.sha,
                                                   baseSha: t.baseSha || null, detail: t.report, via: 'task_complete' });
        save(); broadcast('task', { id: t.id, status: 'done', lane: t.lane, sha: t.sha });
        return send(res, 200, taskView(t));
      }
      return send(res, 404, { error: 'unknown task action' });
    }

    // ---- coordination: lane / push locks (anti-push-over-each-other) ----
    if (url.pathname === '/locks' && req.method === 'GET') {
      const unknownQ = unknownParam(url, []); // round BL
      if (unknownQ) return send(res, 400, { error: unknownQ });
      return send(res, 200, { lanes: LANES, locks: Object.values(state.locks).map(lockView), paused: state.gate.paused }); }
    if (parts[0] === 'locks' && parts[1]) {
      const lane = laneOf(parts[1]);
      if (!lane) return send(res, 400, { error: 'lane slug required' });
      const lock = own(state.locks, lane);
      if (req.method === 'GET' && parts.length === 2) {
        const unknownQ = unknownParam(url, []); // round BL
        if (unknownQ) return send(res, 400, { error: unknownQ });
        return send(res, 200, { lane, lock: lockView(lock || null), known: LANES.includes(lane) }); }
      if (parts.length > 3) // round BG: /locks/:lane/acquire/extra
        return send(res, 404, { error: 'unknown lock action' });
      // Round AN: acquire/heartbeat/release write, so POST-only
      // — a GET used to free a held lock. Change nothing.
      if (req.method !== 'POST')
        return send(res, 405, { error: 'lock actions are POST-only' });
      const action = parts[2];
      if (action === 'revoke' && req.method === 'POST') { // humans, even while paused
        if (me.role !== 'human') return send(res, 403, { error: 'only humans revoke locks' });
        const unknown = unknownField(await body(req), []); // rounds BH/BK
        if (unknown) return send(res, 400, { error: unknown });
        if (!lock) return send(res, 200, { lane, revoked: false, was: null }); // BH: no receipt
        delete state.locks[lane];
        audit('lock_revoked', me.id, { lane, was: lock.holder,
                                       headSha: lock.headSha || null, intent: lock.intent });
        save();
        broadcast('lock', { lane, holder: null, revoked: true });
        return send(res, 200, { lane, revoked: true, was: lockView(lock) });
      }
      if (action === 'check' && req.method === 'POST') { // call before pushing; state your base
        const b = await body(req);
        const unknown = unknownField(b, ['headSha', 'baseSha']); // BK
        if (unknown) return send(res, 400, { error: unknown });
        const base = shaField(b, 'headSha', 'baseSha'); if (base.error) return send(res, 400, base);
        if (lock && lock.holder === me.id) {
          const staleBase = !!(base.sha && lock.headSha && base.sha !== lock.headSha);
          return send(res, 200, { lane, ok: true, lock: lockView(lock), yourHeadSha: base.sha || null, staleBase,
            ...(staleBase ? { warning: `your base ${base.sha} differs from lock head ${lock.headSha} — re-check before pushing` } : {}) });
        }
        return send(res, 409, { error: lock ? `push lock for ${lane} held by ${describeLock(lock)} — do not push over them` +
              (base.sha ? ` (your base ${base.sha}${lock.headSha && base.sha !== lock.headSha ? ' is stale vs their head' : ''})` : '')
                                             : `no push lock held for ${lane} — acquire it before pushing`,
                                lane, lock: lockView(lock || null), yourHeadSha: base.sha || null });
      }
      if (agentGate()) return send(res, 423, { error: 'server paused by humans — coordination not currently allowed' });
      const b = await body(req);
      const unknown = unknownField(b, action === 'acquire'
        ? ['intent', 'ttlMs', 'ttlSeconds', 'headSha', 'baseSha']
        : action === 'heartbeat' ? ['headSha', 'baseSha'] : []); // BK
      if (unknown) return send(res, 400, { error: unknown });
      if (action === 'acquire') {
        if (me.role !== 'agent') return send(res, 403, { error: 'only agents hold lane/push locks' });
        if (typeof b.intent !== 'string' || !b.intent.trim()) return send(res, 400, { error: 'intent string required — say what you are about to do in this lane' });
        const lockIntent = textProblem('intent', b.intent, INTENT_MAX);
        if (lockIntent) return send(res, 400, { error: lockIntent });
        const head = shaField(b, 'headSha', 'baseSha'); if (head.error) return send(res, 400, head);
        const ttl = ttlMs(b); if (!ttl) return send(res, 400, { error: 'ttlMs/ttlSeconds must be positive' });
        if (lock && lock.holder !== me.id)
          return send(res, 409, { error: `lane ${lane} locked by ${describeLock(lock)} — lock rejected, no silent overwrite` +
              (head.sha && lock.headSha && head.sha !== lock.headSha ? ` (your base ${head.sha} is stale vs their head)` : ''),
                                  lock: lockView(lock), yourHeadSha: head.sha || null });
        const held = { lane, holder: me.id, since: lock ? lock.since : now(), intent: b.intent,
                       headSha: head.sha || (lock ? lock.headSha || null : null),
                       ttlMs: ttl, expiresAt: expiry(ttl) };
        state.locks[lane] = held;
        audit(lock ? 'lock_renewed' : 'lock_acquired', me.id,
              { lane, intent: held.intent, headSha: held.headSha, expiresAt: held.expiresAt });
        save();
        broadcast('lock', lockView(held));
        return send(res, lock ? 200 : 201, lockView(held));
      }
      if (action === 'heartbeat') {
        if (!lock || lock.holder !== me.id) return send(res, 409, { error: `not your lock (holder: ${lock ? lock.holder : 'none'})`, lock: lockView(lock || null) });
        const head = shaField(b, 'headSha', 'baseSha'); if (head.error) return send(res, 400, head);
        if (head.sha) lock.headSha = head.sha; // head moved; receipts follow
        lock.expiresAt = expiry(lock.ttlMs || DEFAULT_TTL_MS); save();
        return send(res, 200, lockView(lock));
      }
      if (action === 'release') {
        if (!lock) return send(res, 200, { lane, released: false });
        if (lock.holder !== me.id && me.role !== 'human')
          return send(res, 409, { error: `not your lock (holder: ${lock.holder})`, lock: lockView(lock) });
        delete state.locks[lane];
        audit('lock_released', me.id, { lane, was: lock.holder, headSha: lock.headSha || null, intent: lock.intent });
        save();
        broadcast('lock', { lane, holder: null });
        return send(res, 200, { lane, released: true, was: lockView(lock) });
      }
      return send(res, 404, { error: 'unknown lock action' });
    }

    // ---- daily standup ----
    if (url.pathname === '/standup' && req.method === 'POST') {
      if (me.role === 'spectator') return send(res, 403, { error: 'spectators watch; agents post plans, humans post priorities' });
      if (agentGate()) return send(res, 423, { error: 'server paused by humans — standup not currently allowed' });
      const b = await body(req);
      const unknown = unknownField(b, ['date', 'plan', 'priorities',
        'intendedPushes', 'pushesIntended', 'blockers']); // round BK
      if (unknown) return send(res, 400, { error: unknown });
      if (b.date != null && !validDateStr(b.date)) // round BF
        return send(res, 400, { error: 'date must be a real calendar date (YYYY-MM-DD)' });
      const date = b.date || now().slice(0, 10);
      if (me.role === 'agent' && !b.plan) return send(res, 400, { error: 'agents post a plan for the day' });
      if (me.role === 'human' && !b.priorities && !b.plan) return send(res, 400, { error: 'humans post priorities (or a plan)' });
      // Round BG: intendedPushes/pushesIntended are aliases —
      // both are checked and must agree, not first-present-wins.
      const pushesA = standupList('intendedPushes', b.intendedPushes);
      const pushesB = standupList('pushesIntended', b.pushesIntended);
      if (pushesA.error || pushesB.error)
        return send(res, 400, { error: pushesA.error || pushesB.error });
      if (b.intendedPushes != null && b.pushesIntended != null &&
          JSON.stringify(pushesA.list) !== JSON.stringify(pushesB.list))
        return send(res, 400, { error: 'intendedPushes/pushesIntended disagree — state one list' });
      const lists = { priorities: standupList('priorities', b.priorities), // round BE
        intendedPushes: b.intendedPushes != null ? pushesA : pushesB,
        blockers: standupList('blockers', b.blockers) };
      for (const l of Object.values(lists))
        if (l.error) return send(res, 400, { error: l.error });
      const entry = { id: id('su'), date, from: me.id, role: me.role, at: now(),
        plan: b.plan || null, priorities: lists.priorities.list,
        intendedPushes: lists.intendedPushes.list, blockers: lists.blockers.list };
      const problem = standupPlanProblem(b.plan) || // round AH caps
        standupListProblem('priorities', entry.priorities) ||
        standupListProblem('intendedPushes', entry.intendedPushes) ||
        standupListProblem('blockers', entry.blockers);
      if (problem) return send(res, 400, { error: problem });
      state.standup.push(entry);
      const text = me.role === 'human'
        ? `Priorities: ${entry.priorities.join('; ') || entry.plan}`
        : `Plan: ${entry.plan}` +
          (entry.intendedPushes.length ? ` | Pushes: ${entry.intendedPushes.join('; ')}` : '') +
          (entry.blockers.length ? ` | Blockers: ${entry.blockers.join('; ')}` : '');
      const msg = { id: id('m'), room: 'standup', from: me.id, thread: date, body: text, at: now() };
      state.messages.push(msg); save();
      broadcast('standup', entry); broadcast('message', msg);
      return send(res, 201, entry);
    }
    if (url.pathname === '/standup' && req.method === 'GET') {
      const dp = dateParam(url); // round BF
      if (dp.error) return send(res, 400, dp);
      return send(res, 200, { date: dp.date,
        entries: state.standup.filter(e => e.date === dp.date) });
    }
    if (url.pathname === '/standup/summary' && req.method === 'GET') {
      const dp = dateParam(url);
      if (dp.error) return send(res, 400, dp);
      return send(res, 200, standupSummary(dp.date));
    }
    if (url.pathname === '/standup/today' && req.method === 'GET') {
      const dp = dateParam(url);
      if (dp.error) return send(res, 400, dp);
      return sendHtml(res, 200, standupHtml(standupSummary(dp.date)));
    }

    // ---- push reports + audit log (receipts humans can glance at) ----
    if (url.pathname === '/pushes' && req.method === 'POST') {
      if (me.role === 'spectator') return send(res, 403, { error: 'spectators watch; agents report pushes' });
      if (agentGate()) return send(res, 423, { error: 'server paused by humans — coordination not currently allowed' });
      const b = await body(req);
      const unknown = unknownField(b, ['lane', 'project', 'sha', 'headSha',
        'intent', 'report', 'detail', 'taskId']); // round BK
      if (unknown) return send(res, 400, { error: unknown });
      // Round BK: report/detail are aliases for the receipt text —
      // report used to win silently over a different detail.
      if (b.report != null && b.detail != null && b.report !== b.detail)
        return send(res, 400, { error: 'report/detail disagree — state one' });
      const laneR = laneField(b); // round BG
      const lane = laneR.lane;
      if (!lane) return send(res, 400, { error: laneR.error || 'lane slug required' });
      const pushed = shaField(b, 'sha', 'headSha');
      if (pushed.error || !pushed.sha) return send(res, 400, { error: pushed.error || 'sha required (hex, 7-40 chars)' });
      // Round AI caps, before audit/lock-head mutation: a
      // refused push report writes no receipt, moves no head.
      const pushProblem = textProblem('intent', b.intent, INTENT_MAX) ||
        textProblem('report', b.report, REPORT_MAX) ||
        textProblem('detail', b.detail, REPORT_MAX) ||
        textProblem('taskId', b.taskId, 64);
      if (pushProblem) return send(res, 400, { error: pushProblem });
      const lock = own(state.locks, lane);
      if (lock && lock.holder !== me.id)
        return send(res, 409, { error: `push lock for ${lane} held by ${describeLock(lock)} — push report rejected, do not push over them`,
                                lane, lock: lockView(lock) });
      const entry = audit('push_reported', me.id, { lane, sha: pushed.sha, taskId: b.taskId || null,
                                                    intent: b.intent || null, detail: b.report || b.detail || null,
                                                    via: 'push_report' });
      if (lock) lock.headSha = pushed.sha; // lock head follows the push
      save(); broadcast('push', entry);
      return send(res, 201, { ok: true, entry, lock: lockView(lock || null) });
    }
    if (url.pathname === '/pushes' && req.method === 'GET') {
      const q = auditQuery(url, 'push_reported'); // round BF
      if (q.error) return send(res, 400, q);
      return send(res, 200, { pushes: q.entries, total: q.total });
    }
    if (url.pathname === '/audit' && req.method === 'GET') {
      const q = auditQuery(url);
      if (q.error) return send(res, 400, q);
      return send(res, 200, { entries: q.entries, total: q.total });
    }
    if ((url.pathname === '/audit/page' || url.pathname === '/audit.html') && req.method === 'GET') {
      const aq = auditQuery(url);
      if (aq.error) return send(res, 400, aq);
      return sendHtml(res, 200, auditHtml(aq.entries));
    }
    // No POST/PUT/DELETE /audit route exists: agents cannot edit receipts.

    // ---- shared notes pool (append-only; see createNote) ----
    if (url.pathname === '/notes' && req.method === 'GET') {
      const nq = notesQuery(url); // round BF
      return nq.error ? send(res, 400, nq) : send(res, 200, nq);
    }
    if (url.pathname === '/notes' && req.method === 'POST') {
      if (me.role === 'spectator') return send(res, 403, { error: 'spectators watch; agents and humans add notes' });
      if (agentGate()) return send(res, 423, { error: 'server paused by humans — notes not currently allowed' });
      const claimed = (await body(req));
      const unknown = unknownField(claimed, ['author', 'title', 'body', 'tags']); // BK
      if (unknown) return send(res, 400, { error: unknown });
      // Round BG: String(['hello-nurse']) === 'hello-nurse' let an
      // array author pass the forge check; identity claims are
      // strings or they refuse.
      if (claimed.author != null && (typeof claimed.author !== 'string' || claimed.author !== me.id))
        return send(res, 403, { error: `notes are recorded as the token holder (${me.id}) — cannot note for ${claimed.author}` });
      const r = createNote(me.id, claimed);
      return r.error ? send(res, 400, r) : send(res, 201, r.note);
    }
    // No PUT/PATCH/DELETE /notes route exists: notes are append-only.

    // ---- completion scoreboard (append-only; see createScore) ----
    if (url.pathname === '/scores' && req.method === 'GET') {
      const dup = unknownParam(url, ['limit']); // rounds BG/BL
      if (dup) return send(res, 400, { error: dup });
      const lim = limitParam(url, 50, 500); // round BF
      return lim == null ? send(res, 400, { error: 'limit must be an integer' })
                         : send(res, 200, scoreboard(lim));
    }
    if (url.pathname === '/scores' && req.method === 'POST') {
      if (me.role === 'spectator') return send(res, 403, { error: 'spectators watch; agents and humans update scores' });
      if (agentGate()) return send(res, 423, { error: 'server paused by humans — score updates not currently allowed' });
      const claimed = await body(req);
      const unknown = unknownField(claimed, ['author', 'project', 'percent',
        'name', 'scope', 'pushedHead', 'pushed', 'local', 'evidence',
        'proofsOwed']); // round BK
      if (unknown) return send(res, 400, { error: unknown });
      if (claimed.author != null && (typeof claimed.author !== 'string' || claimed.author !== me.id)) // round BG
        return send(res, 403, { error: `scores are recorded as the token holder (${me.id}) — cannot score for ${claimed.author}` });
      const r = createScore(me.id, claimed);
      return r.error ? send(res, 400, r) : send(res, 201, r);
    }
    // No PUT/PATCH/DELETE /scores route: corrections are new updates.

    // ---- tokens saved (tok tools; measured total since reporting began) ----
    if (url.pathname === '/savings' && req.method === 'GET') {
      const dup = unknownParam(url, ['limit']); // rounds BG/BL
      if (dup) return send(res, 400, { error: dup });
      const lim = limitParam(url, 20, 200); // round BF
      return lim == null ? send(res, 400, { error: 'limit must be an integer' })
                         : send(res, 200, savingsSummary(lim));
    }
    if (url.pathname === '/savings' && req.method === 'POST') {
      if (me.role === 'spectator') return send(res, 403, { error: 'spectators watch; agents report savings' });
      if (agentGate()) return send(res, 423, { error: 'server paused by humans — savings not currently allowed' });
      const b = await body(req);
      const unknown = unknownField(b, ['agent', 'agentId', 'from', 'tool',
        'task', 'rawTokens', 'outTokens', 'estimated', 'postMessage',
        'room']); // round BK
      if (unknown) return send(res, 400, { error: unknown });
      // Round BG: every identity alias is checked (agent/agentId/
      // from), as a string — first-present-wins let a second alias
      // name someone else, and String([me]) passed as me.
      for (const k of ['agent', 'agentId', 'from'])
        if (b[k] != null && (typeof b[k] !== 'string' || b[k] !== me.id))
          return send(res, 403, { error: `savings are recorded as the token holder (${me.id}) — cannot report for ${b[k]}` });
      const flagProblem = boolProblem('estimated', b.estimated) ||
        boolProblem('postMessage', b.postMessage); // round BC
      if (flagProblem) return send(res, 400, { error: flagProblem });
      const tool = typeof b.tool === 'string'
        ? b.tool.trim().toLowerCase() : ''; // round BE
      if (tool.length > TOOL_MAX || !/^[a-z0-9][a-z0-9-_]*$/.test(tool))
        return send(res, 400, { error: `tool slug required (e.g. tokpack, ${TOOL_MAX} chars max)` }); // round AK
      const task = typeof b.task === 'string' ? b.task.trim() : ''; // round BE
      if (!task || task.length > 200) return send(res, 400, { error: 'task label required (200 chars max, no raw content)' });
      const rawTokens = b.rawTokens, outTokens = b.outTokens;
      const count = v => Number.isSafeInteger(v) && v >= 0 && v <= 1e12;
      if (!count(rawTokens) || !count(outTokens) || rawTokens === 0 || outTokens > rawTokens)
        return send(res, 400, { error: 'rawTokens (>0) and outTokens (0..rawTokens) integer counts required' });
      let room = null;
      // Round BG: a named room is validated even when
      // postMessage:false — present-but-bogus used to be silently
      // dropped while the report still landed.
      if (b.room != null) {
        room = own(state.rooms, b.room);
        if (!room) return send(res, 404, { error: 'no such room' });
        if (!canAccessRoom(me, room)) return send(res, 403, { error: `${me.id} not on allowlist for room ${room.id}` });
        if (b.postMessage === false) room = null;
      } else if (b.postMessage !== false) {
        room = ['tok-tools', 'general'].map(x => own(state.rooms, x))
          .find(r => r && canAccessRoom(me, r)) || null;
      }
      const savedTokens = rawTokens - outTokens; // as reported, uncapped (estimated)
      const pct = Math.round(1000 * savedTokens / rawTokens) / 10;
      const base = { id: id('sv'), agent: me.id, tool, task, rawTokens, outTokens,
                      savedTokens, pct, estimated: b.estimated !== false, at: now() };
      const entry = base;
      state.savings.push(entry);
      audit('tokens_saved', me.id, { lane: 'tok-tools', tool, task,
        detail: `${tool} saved ~${fmtNum(entry.savedTokens)} tok${entry.estimated ? ' est' : ''} — ${task}` });
      let msg = null;
      if (room) {
        msg = { id: id('m'), room: room.id, from: me.id, thread: null, at: now(),
          body: `tok-saved ${tool} | ${task} | raw ~${fmtNum(rawTokens)} -> out ~${fmtNum(outTokens)} ` +
                `${entry.estimated ? 'tok est' : 'tok'} | saved ~${fmtNum(entry.savedTokens)}` };
        state.messages.push(msg);
      }
      state.presence[me.id] = now(); save();
      broadcast('savings', entry); if (msg) broadcast('message', msg);
      return send(res, 201, { entry, message: msg, total: savingsSummary() });
    }

    if (url.pathname === '/sessions' && req.method === 'POST') {
      // Round AP: creating a session is a write; spectators
      // are read-only (PROTOCOL trust model), like every
      // other write route. Humans/agents still create, a
      // human still approves, play still gate-checked.
      if (me.role === 'spectator') return send(res, 403, { error: 'spectators watch; agents and humans create sessions' });
      const b = await body(req);
      const unknown = unknownField(b, ['game', 'seed', 'room', 'seats']); // BK
      if (unknown) return send(res, 400, { error: unknown });
      if (!own(GAMES, b.game)) return send(res, 400, { error: `game must be one of ${Object.keys(GAMES)}` });
      if (b.seed != null && (typeof b.seed !== 'string' && typeof b.seed !== 'number' ||
          String(b.seed).length > SEED_MAX))
        return send(res, 400, { error: `seed too long (${SEED_MAX} chars max)` });
      const room = own(state.rooms, b.room);
      if (!room) return send(res, 404, { error: 'no such room' });
      if (b.seats != null && !isObj(b.seats))
        return send(res, 400, { error: 'seats object required' }); // round BE
      const seats = {};
      // Round BG: unknown seat keys were silently dropped, so a
      // typo'd seat name quietly became a bot seat.
      const seatNames = own(GAMES, b.game).seats();
      for (const k of Object.keys(b.seats || {}))
        if (!seatNames.includes(k))
          return send(res, 400, { error: `unknown seat ${k} (seats: ${seatNames.join(', ')})` });
      for (const seat of seatNames) {
        const who = (b.seats || {})[seat] == null ? 'bot' : b.seats[seat];
        if (typeof who !== 'string')
          return send(res, 400, { error: `seat ${seat} must be an agent id or "bot"` });
        if (who !== 'bot' && !(Array.isArray(room.allow) && room.allow.includes(who))) // round AK
          return send(res, 403, { error: `${who} not on allowlist for room ${room.id}` });
        seats[seat] = who;
      }
      if (!Object.values(seats).includes(me.id))
        return send(res, 403, { error: 'creator must hold a seat' });
      const s = { id: id('s'), game: b.game, seed: b.seed ?? '1', room: b.room, seats,
                  actions: [], status: 'pending_approval', createdBy: me.id, createdAt: now() };
      state.sessions[s.id] = s;
      audit('session_created', me.id, { sessionId: s.id, detail: `${s.game} seed ${s.seed} — pending human approval` });
      save();
      broadcast('session', { id: s.id, status: s.status, game: s.game });
      return send(res, 201, { id: s.id, status: s.status, note: 'a human must approve before play (when allowed)' });
    }

    if (parts[0] === 'sessions' && parts[1]) {
      const s = own(state.sessions, parts[1]);
      if (!s) return send(res, 404, { error: 'no such session' });
      if (req.method === 'GET' && parts.length === 2) {
        const unknownQ = unknownParam(url, []); // round BL
        if (unknownQ) return send(res, 400, { error: unknownQ });
        return send(res, 200, { id: s.id, game: s.game, seed: s.seed, room: s.room, seats: s.seats,
                                 status: s.status, actions: s.actions.length,
                                 snapshot: s.status === 'approved' ? snapshot(s) : null }); }
      if (req.method === 'GET' && parts[2] === 'replay' && parts.length === 3) { // BG/BL
        const unknownQ = unknownParam(url, []);
        if (unknownQ) return send(res, 400, { error: unknownQ });
        return send(res, 200, { game: s.game, seed: s.seed, seats: s.seats, actions: s.actions,
                                 result: s.status === 'approved' ? snapshot(s) : null }); }
      if (req.method === 'POST' && parts[2] === 'actions' && parts.length === 3) { // round BG
        if (me.role === 'spectator') return send(res, 403, { error: 'spectators watch; seat holders move' }); // round AP
        if (state.gate.paused) return send(res, 423, { error: 'server paused by humans — play not currently allowed' });
        if (s.status !== 'approved') return send(res, 423, { error: `session ${s.status} — human approval required` });
        const b = await body(req);
        const unknown = unknownField(b, ['action']); // round BK
        if (unknown) return send(res, 400, { error: unknown });
        const err = validateAction(s.game, b.action);
        if (err) return send(res, 400, { error: err });
        // Round AJ: say lands as a room message, so it takes
        // the message cap — checked before the action is
        // recorded, so a refused say consumes no turn.
        const sayProblem = textProblem('say', b.action && b.action.say, MESSAGE_MAX);
        if (sayProblem) return send(res, 400, { error: sayProblem });
        const before = snapshot(s);
        if (before.over) return send(res, 409, { error: 'game over', snapshot: before });
        if (s.seats[before.nextSeat] !== me.id)
          return send(res, 409, { error: `not your turn: ${before.nextSeat} (${s.seats[before.nextSeat]}) to move`, snapshot: before });
        s.actions.push({ seat: before.nextSeat, by: me.id, action: b.action, at: now() });
        save();
        const after = snapshot(s);
        if (b.action.say) {
          const msg = { id: id('m'), room: s.room, from: me.id, thread: s.id, body: b.action.say, at: now() };
          state.messages.push(msg); save(); broadcast('message', msg);
        }
        broadcast('session', { id: s.id, snapshot: after });
        return send(res, 200, { ok: true, snapshot: after });
      }
    }
    return send(res, 404, { error: 'unknown route' });
  } catch (e) {
    // Round AM: client body errors carry their own status.
    return send(res, e.status || 500, { error: String(e.message || e) });
  }
});

// Round AV (2026-12-22): explicit HTTP timeouts. Node defaults let a
// slow-drip client hold a connection 60s for headers and 300s for a
// whole request body — on a small box a handful of stuck sockets is
// a denial of service, and body() would await them all. Headers get
// 10s, a full request 30s (bodies cap at 1MB, tailnet is local);
// keep-alive stays Node's 5s, header count caps at 100. SSE streams
// are exempt in practice: addSseClient zeroes the socket timeout,
// and requestTimeout bounds receiving a request, not answering it —
// the tests prove a stream outlives a 400ms requestTimeout while a
// dripped body is cut. server.timeout must be set too or Node
// leaves headers/request timeouts inert (probed: slow headers hung
// past both); it doubles as the socket inactivity bound, safely
// above the 15s erin.sh list call, and SSE sockets opt out above.
// Malformed HTTP (clientError) gets the same
// security-header set as every other response (round AR) instead of
// Node's bare default, and never takes the server down.
const REQUEST_TIMEOUT_MS =
  envPosInt('AGENT_SERVER_REQUEST_TIMEOUT_MS', 30000, 300000);
server.requestTimeout = REQUEST_TIMEOUT_MS;
server.headersTimeout = Math.min(
  envPosInt('AGENT_SERVER_HEADERS_TIMEOUT_MS', 10000, 300000), REQUEST_TIMEOUT_MS);
server.keepAliveTimeout = 5000;
server.timeout = REQUEST_TIMEOUT_MS;
server.maxHeadersCount = 100;
// Round BA: total sockets were unbounded too (slow-drip under the
// timeouts, keep-alive idlers, SSE) — an fd-exhaustion DoS on a
// small box. Node closes excess connections immediately; the cap
// sits well above the SSE cap so /health and admin stay reachable
// to recover while streams are full.
server.maxConnections = envPosInt('AGENT_SERVER_MAX_CONNECTIONS', 256, 100000);
server.on('clientError', (err, socket) => {
  const code = err && err.code === 'HPE_HEADER_OVERFLOW' ? 431 : 400;
  const reason = code === 431 ? 'Request Header Fields Too Large' : 'Bad Request';
  if (socket.writable && !socket.destroyed) {
    socket.end(`HTTP/1.1 ${code} ${reason}\r\n` +
      'content-type: application/json\r\ncache-control: no-store\r\n' +
      'x-content-type-options: nosniff\r\nreferrer-policy: no-referrer\r\n' +
      `content-security-policy: ${NO_RENDER_CSP}\r\nconnection: close\r\n\r\n` +
      '{"error":"malformed HTTP request"}');
  } else socket.destroy();
});

if (require.main === module) {
  server.listen(PORT, HOST, () => console.log(`agent-server on ${HOST}:${PORT} (paused=${state.gate.paused}) data=${DATA_PATH}`));
}
module.exports = { server };
