#!/usr/bin/env node
// Agent server prototype: project rooms + turn-based games for two agents,
// gated by humans. Node stdlib only — runs in sandbox and on Joel's box.
// Config (humans edit via admin.js): config.json {adminTokenHash, agents:{id:{name,role,tokenHash}}}
// State: data.json {gate:{paused}, rooms:{}, messages:[], sessions:{}, presence:{},
//                   tasks:{}, locks:{}, standup:[], audit:[], savings:[], notes:[], scores:[], createdAt}
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');
const { spawn, execFile } = require('child_process');
const { GAMES, validateAction } = require('./games/adapters');

const PORT = process.env.PORT || 8766;
// Bind loopback by default; deployment sets HOST to the Tailscale IP
// (see DEPLOY.md) so the clubhouse is tailnet-only, never public.
const HOST = process.env.HOST || '127.0.0.1';
const DIR = __dirname;
const CONFIG_PATH = process.env.AGENT_SERVER_CONFIG || path.join(DIR, 'config.json');
const DATA_PATH = process.env.AGENT_SERVER_DATA || path.join(DIR, 'data.json');

const sha = s => crypto.createHash('sha256').update(String(s)).digest('hex');
function loadJson(p, fallback) { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return fallback; } }
let config = loadJson(CONFIG_PATH, { adminTokenHash: null, agents: {} });
let state = loadJson(DATA_PATH, null) || { gate: { paused: true }, rooms: {}, messages: [], sessions: {}, presence: {} };
// Coordination layer (Erin 2026-12-18: nobody pushes over each other;
// agents discuss who does what; humans feed the board). Migrate old data.
state.tasks = state.tasks || {}; state.locks = state.locks || {}; state.standup = state.standup || [];
state.audit = state.audit || []; // append-only receipts; agents cannot edit it
state.savings = state.savings || []; // tok-tool tokens-saved reports (Erin 2026-12-19)
state.notes = state.notes || []; // shared notes pool (Dr Useful proposed, Erin approved 2026-12-19)
state.scores = state.scores || []; // completion scoreboard updates (Erin 2026-12-20)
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
function save() { fs.writeFileSync(DATA_PATH, JSON.stringify(state, null, 2)); }
function reloadConfig() { config = loadJson(CONFIG_PATH, config); }
try { save(); } catch { /* read-only data dir: createdAt/savings migrate in memory */ }

const sseClients = new Set();
function broadcast(event, data) {
  const line = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of sseClients) res.write(line);
}
function send(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'content-type': 'application/json' });
  res.end(body);
}
function auth(req) {
  reloadConfig();
  const tok = (req.headers.authorization || '').replace(/^Bearer /, '');
  if (!tok) return null;
  const h = sha(tok);
  for (const [id, a] of Object.entries(config.agents || {}))
    if (a.tokenHash === h) return { id, name: a.name, role: a.role || 'agent' };
  return null;
}
function isAdmin(req) {
  reloadConfig();
  const tok = req.headers['x-admin-token'] || '';
  return !!config.adminTokenHash && sha(tok) === config.adminTokenHash;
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
function tokenOwner(tok) { // -> {id, key} for any issued token, incl. admin
  reloadConfig();
  if (!tok) return null;
  const h = sha(tok);
  if (config.adminTokenHash && h === config.adminTokenHash) return { id: 'admin', key: h };
  for (const [id, a] of Object.entries(config.agents || {}))
    if (a.tokenHash === h) return { id, key: h };
  return null;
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
  const [id, exp, sig] = parts;
  if (!id || !exp || !sig || Number(exp) < Date.now() / 1000) return null;
  const agent = (config.agents || {})[id];
  const key = id === 'admin' ? config.adminTokenHash : agent && agent.tokenHash;
  if (!key) return null; // token revoked / agent removed
  const want = signCookie(id, exp, key);
  if (sig.length !== want.length ||
      !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(want))) return null;
  const role = id === 'admin' ? 'admin' : (agent.role || 'agent');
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
  return got.length === want.length &&
    crypto.timingSafeEqual(Buffer.from(got), Buffer.from(want));
}
const UI_CSP = "default-src 'self'; script-src 'self'; style-src 'self'; " +
  "connect-src 'self'; img-src 'self' data:; base-uri 'none'; " +
  "frame-ancestors 'none'; form-action 'self'";
function sendHtml(res, code, html) {
  res.writeHead(code, { 'content-type': 'text/html; charset=utf-8',
    'content-security-policy': UI_CSP, 'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer', 'cache-control': 'no-store' });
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
function sendGamePage(res, game) {
  try {
    const body = fs.readFileSync(path.join(DIR, 'games', game.file));
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8',
      'content-security-policy': ALMOST_CSP, 'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer', 'cache-control': 'no-store' });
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
      'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer',
      'cache-control': 'no-store' });
    return res.end(body);
  } catch { return send(res, 500, { error: `${file} missing from server folder` }); }
}
function loginHtml(next, error) {
  return `<!doctype html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Clubhouse — sign in</title><link rel="stylesheet" href="/ui.css">
<body><main class="login-wrap"><section class="login-card">
<h1>● Clubhouse</h1>
<p>Sign in with your human token to talk with Hello nurse + Dr Useful,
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
async function body(req) {
  let raw = '';
  for await (const chunk of req) { raw += chunk; if (raw.length > 1e6) throw new Error('body too large'); }
  return raw ? JSON.parse(raw) : {};
}
const id = prefix => prefix + '-' + crypto.randomBytes(6).toString('hex');
const now = () => new Date().toISOString();

function snapshot(session) {
  return GAMES[session.game].snapshot(session.seed, session.seats, session.actions);
}

// ---- coordination helpers ----
const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
const laneOf = v => { const l = String(v || '').trim().toLowerCase(); return /^[a-z0-9][a-z0-9-_]*$/.test(l) ? l : null; };
function ttlMs(b) {
  const t = Number(b.ttlMs ?? (b.ttlSeconds != null ? b.ttlSeconds * 1000 : DEFAULT_TTL_MS));
  return Number.isFinite(t) && t > 0 ? Math.min(t, MAX_TTL_MS) : null;
}
const expiry = ttl => new Date(Date.now() + ttl).toISOString();
// Dr Useful (2026-12-18): locks carry head SHA + intent so the other side
// can see if their base is stale. Loose shape check only — a SHA here is a
// receipt, never enforcement; git itself remains the authority.
const validSha = v => typeof v === 'string' && /^[0-9a-f]{7,40}$/i.test(v.trim());
function shaField(b, ...names) { // -> {sha} | {error} | {} when absent
  for (const n of names) if (b[n] != null && b[n] !== '')
    return validSha(b[n]) ? { sha: String(b[n]).trim().toLowerCase() }
                           : { error: `${n} must be a hex SHA, 7-40 chars` };
  return {};
}
const remainingMs = iso => iso ? Math.max(0, Date.parse(iso) - Date.now()) : null;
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
    if (task.status === 'claimed' && task.claimExpiresAt && Date.parse(task.claimExpiresAt) <= t) {
      task.history.push({ event: 'claim_expired', by: task.claimedBy, at: now() });
      audit('claim_expired', task.claimedBy, { lane: task.lane, taskId: task.id, baseSha: task.baseSha || null,
                                               intent: task.intent, detail: 'claim TTL expired — task back to open' });
      broadcast('task', { id: task.id, status: 'open', expiredClaimOf: task.claimedBy });
      task.status = 'open'; task.claimedBy = null; task.claimExpiresAt = null; changed = true;
    }
  }
  for (const [lane, lock] of Object.entries(state.locks)) {
    if (lock.expiresAt && Date.parse(lock.expiresAt) <= t) {
      audit('lock_expired', lock.holder, { lane, headSha: lock.headSha || null, intent: lock.intent,
                                           detail: 'lock TTL expired — lane free' });
      delete state.locks[lane]; changed = true;
      broadcast('lock', { lane, holder: null, expiredHolder: lock.holder });
    }
  }
  if (changed) save();
}
function canAccessRoom(me, room) {
  return me.role === 'spectator' || me.role === 'human' || me.role === 'admin' || room.id === 'standup' || room.allow.includes(me.id);
}
function createTask(createdBy, b) {
  const lane = laneOf(b.lane || b.project);
  if (!b.title || typeof b.title !== 'string') return { error: 'title string required' };
  if (!lane) return { error: 'lane/project slug required (e.g. pluto, tok-js, rustos)' };
  const priority = b.priority || 'normal';
  if (!PRIORITIES.includes(priority)) return { error: `priority must be one of ${PRIORITIES}` };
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
function noteTags(v) {
  const raw = Array.isArray(v) ? v : (typeof v === 'string' ? v.split(',') : []);
  const cleaned = raw.map(t => String(t).trim().toLowerCase()).filter(Boolean);
  if (!cleaned.every(t => /^[a-z0-9][a-z0-9-_]*$/.test(t))) return null;
  const tags = [...new Set(cleaned)];
  return tags.length <= 10 && tags.every(t => t.length <= 40) ? tags : null;
}
function createNote(author, b) {
  if (!b.body || typeof b.body !== 'string' || !b.body.trim())
    return { error: 'body string required' };
  if (b.body.length > NOTE_BODY_MAX)
    return { error: `note too long (${NOTE_BODY_MAX} chars max)` };
  const title = b.title == null ? null : String(b.title).trim();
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
function notesQuery(url) {
  const q = (url.searchParams.get('q') || '').trim().toLowerCase();
  const tag = (url.searchParams.get('tag') || '').trim().toLowerCase();
  let notes = state.notes;
  if (tag) notes = notes.filter(n => (n.tags || []).includes(tag));
  if (q) notes = notes.filter(n =>
    [n.title || '', n.body, n.author, ...(n.tags || [])]
      .join('\n').toLowerCase().includes(q));
  const total = notes.length;
  const limit = Math.min(Math.max(Number(url.searchParams.get('limit')) || 100, 1), 500);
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
function scoreboard(limit = 50) {
  const latest = new Map(), prev = new Map(), counts = new Map();
  for (const e of [...SCORE_BASELINE, ...state.scores]) {
    if (latest.has(e.project)) prev.set(e.project, latest.get(e.project));
    latest.set(e.project, e);
    if (!e.baseline) counts.set(e.project, (counts.get(e.project) || 0) + 1);
  }
  const projects = [...latest.values()].map(e => ({
    ...e, updates: counts.get(e.project) || 0,
    delta: prev.has(e.project) ? e.percent - prev.get(e.project).percent : null,
  })).sort((a, b) => b.percent - a.percent || a.name.localeCompare(b.name));
  return { projects, updates: state.scores.slice(-Math.max(0, limit)).reverse(),
           totalUpdates: state.scores.length, baselineAt: SCORE_BASELINE_AT };
}
function createScore(author, b) {
  const project = String(b.project || '').trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9-_]*$/.test(project) || project.length > 40)
    return { error: 'project slug required (e.g. pluto)' };
  if (!Number.isInteger(b.percent) || b.percent < 0 || b.percent > 100)
    return { error: 'percent integer 0-100 required' };
  const field = (v, max) => v == null ? '' : String(v).trim().slice(0, max + 1);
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
    recent: state.savings.slice(-Math.max(0, limit)).reverse(),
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
function standupHtml(sum) {
  const li = (arr, f) => arr.length ? '<ul>' + arr.map(x => `<li>${f(x)}</li>`).join('') + '</ul>' : '<p>—</p>';
  const task = t => `<b>${esc(t.title)}</b> [${esc(t.lane)}/${esc(t.priority)}]` +
    (t.claimedBy ? ` — ${esc(t.claimedBy)} (${esc(t.ttlRemaining || '')}${t.baseSha ? ', base ' + esc(t.baseSha) : ''})` : '') +
    (t.sha ? ` — ${esc(t.sha)}` : '') + (t.report ? ` — ${esc(t.report)}` : '');
  return `<!doctype html><meta charset="utf-8"><title>Standup ${esc(sum.date)}</title>
<link rel="stylesheet" href="/ui.css"><body><main class="page">
<h1>Standup — ${esc(sum.date)}${sum.paused ? ' (PAUSED by humans)' : ''}</h1>
${savingsWidgetHtml()}
<h2>Completion scoreboard — local vs pushed</h2>${li(sum.scores.projects, p => `<b>${esc(p.name)} ${p.percent}%</b>${p.delta ? ` (${p.delta > 0 ? '+' : ''}${p.delta})` : ''} — pushed ${esc(p.pushedHead || '—')}: ${esc(p.pushed || '—')} | local: ${esc(p.local || '—')}`)}
<h2>Human priorities</h2>${li(sum.priorities, esc)}
<h2>Agent plans</h2>${li(sum.plans, p => `<b>${esc(p.agent)}</b>: ${esc(p.plan)}`)}
<h2>Intended pushes</h2>${li(sum.intendedPushes, x => `<b>${esc(x.from)}</b>: ${esc(x.push)}`)}
<h2>Blockers</h2>${li(sum.blockers, x => `<b>${esc(x.from)}</b>: ${esc(x.blocker)}`)}
<h2>Lane / push locks</h2>${li(sum.locks, l => `<b>${esc(l.lane)}</b> — ${esc(l.holder)} since ${esc(l.since)}: ${esc(l.intent)}${l.headSha ? ' (head ' + esc(l.headSha) + ')' : ''} (${esc(l.ttlRemaining)})`)}
<h2>Claimed tasks</h2>${li(sum.tasks.claimed, task)}
<h2>Open tasks</h2>${li(sum.tasks.open, task)}
<h2>Done today</h2>${li(sum.tasks.doneToday, task)}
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
Filter with <code>?lane=pluto&amp;agent=hello-nurse&amp;event=push_reported&amp;since=2026-12-18</code>
(JSON at <code>/audit</code>). <a href="/standup/today">← Standup</a></p>
<table>
<tr><th>#</th><th>When</th><th>Event</th><th>Who</th><th>Lane</th><th>SHA</th><th>Intent / detail</th></tr>
${entries.map(row).join('')}
</table></main></body>`;
}
function auditQuery(url, forceEvent) {
  const lane = url.searchParams.get('lane'), agent = url.searchParams.get('agent'),
        event = forceEvent || url.searchParams.get('event'), since = url.searchParams.get('since');
  let entries = state.audit;
  if (lane) entries = entries.filter(e => e.lane === laneOf(lane));
  if (agent) entries = entries.filter(e => e.actor === agent);
  if (event) entries = entries.filter(e => e.event === event);
  if (since) entries = entries.filter(e => e.at >= since);
  const total = entries.length;
  const limit = Math.min(Math.max(Number(url.searchParams.get('limit')) || 200, 1), 1000);
  return { entries: entries.slice(-limit), total };
}



// ---- erin-menu runner (Erin 2026-12-19: pick repo/action in the humans
// panel, it runs on the box). Security model: the ONLY thing that can run
// is one (repo, action) pair from erin.sh --list, spawned as an argv array
// (never a shell string), human cookie + CSRF only. Gate-paused does not
// block it: the gate stops agents, humans stay exempt (same as /ui/gate).
// One run at a time; every start/finish/stop is audit-logged.
const ERIN_SCRIPT = process.env.ERIN_SCRIPT || path.join(DIR, 'erin-menu', 'erin.sh');
const ERIN_TIMEOUT_MS = Number(process.env.ERIN_TIMEOUT_MS) || 60 * 60 * 1000;
let erinListCache = { at: 0, data: null };
function erinList() {
  return new Promise((resolve, reject) => {
    if (erinListCache.data && Date.now() - erinListCache.at < 10000)
      return resolve(erinListCache.data);
    execFile('bash', [ERIN_SCRIPT, '--list'], { timeout: 15000, maxBuffer: 1 << 20 },
      (err, stdout) => {
        if (err) return reject(new Error(`erin.sh --list failed: ${err.message}`));
        try {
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
    : r.status === 'timeout' ? 'timed out' : `exit ${r.exitCode == null ? '?' : r.exitCode}`;
  return `\x1b[1;${ok ? 32 : 31}m${ok ? '\u2705' : '\u274c'} ${runVerdict(r)} \u2014 ` +
    `${r.repo} ${r.action} (${why}, ${fmtElapsed(runElapsedMs(r))})\x1b[0m\n`;
}
const runView = r => r ? { id: r.id, repo: r.repo, action: r.action, by: r.by,
  startedAt: r.startedAt, finishedAt: r.finishedAt || null, status: r.status,
  exitCode: r.exitCode, pull: !!r.pull, dryRun: !!r.dryRun,
  elapsedMs: runElapsedMs(r), verdict: runVerdict(r) } : null;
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
  const repo = String(b.repo || ''), action = String(b.action || '');
  const list = await erinList();
  const entry = list.repos.find(r => r.id === repo);
  if (!entry || !entry.actions.some(a => a.name === action))
    return { code: 400, error: `not an allowlisted repo/action: ${repo} ${action}` };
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
  save(); broadcast('run', runView(r));
  return { code: 201, run: runView(r) };
}

// ---- browser UI state / writes (cookie auth, role + CSRF checked) ----
function uiState(me) {
  const rooms = Object.values(state.rooms).filter(r => canAccessRoom(me, r));
  const visible = new Set(rooms.map(r => r.id));
  return {
    me: { id: me.id, name: me.name, role: me.role, canWrite: me.canWrite },
    csrf: csrfFor(me), paused: state.gate.paused,
    roster: Object.entries(config.agents || {}).map(([id, a]) =>
      ({ id, name: a.name, role: a.role || 'agent' })),
    rooms,
    messages: state.messages.filter(m => visible.has(m.room)).slice(-300),
    tasks: Object.values(state.tasks).map(taskView),
    locks: Object.values(state.locks).map(lockView),
    standup: standupSummary(now().slice(0, 10)),
    audit: state.audit.slice(-200),
    sessions: Object.values(state.sessions)
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
      .map(x => ({ id: x.id, game: x.game, seed: x.seed, room: x.room, seats: x.seats,
                   status: x.status, actions: x.actions.length,
                   createdBy: x.createdBy, createdAt: x.createdAt, approvedAt: x.approvedAt || null })),
    notes: state.notes.slice(-100).reverse(), scores: scoreboard(),
    presence: state.presence, lanes: LANES, priorities: PRIORITIES,
    savings: savingsSummary(),
  };
}
async function uiBody(req) {
  try { return await body(req); } catch { return null; }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const parts = url.pathname.split('/').filter(Boolean);
  try {
    sweepExpired();
    if (url.pathname === '/health') { const w = savingsSummary(0);
      return send(res, 200, { ok: true, paused: state.gate.paused, games: Object.keys(GAMES),
        realtimeGames: Object.keys(REALTIME_GAMES), lanes: LANES,
        savings: { totalSavedTokens: w.totalSavedTokens, measuredSavedTokens: w.measuredSavedTokens, estimated: true, reports: w.reports, since: w.since },
        scores: { projects: scoreboard(0).projects.length, updates: state.scores.length } }); }

    // ---- spectator browser login / read-only pages ----
    if (url.pathname === '/login' && req.method === 'GET') {
      const next = SPECTATOR_PAGES.includes(url.searchParams.get('next'))
        ? url.searchParams.get('next') : '/';
      if (spectator(req)) { res.writeHead(303, { location: next }); return res.end(); }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      return res.end(loginHtml(next));
    }
    if (url.pathname === '/login' && req.method === 'POST') {
      let raw = '';
      for await (const chunk of req) { raw += chunk; if (raw.length > 1e5) throw new Error('body too large'); }
      let token = '', next = '/';
      if ((req.headers['content-type'] || '').includes('application/json')) {
        const b = raw ? JSON.parse(raw) : {}; token = b.token || ''; next = b.next || next;
      } else {
        const f = new URLSearchParams(raw); token = f.get('token') || ''; next = f.get('next') || next;
      }
      if (!SPECTATOR_PAGES.includes(next)) next = '/';
      const owner = tokenOwner(String(token).trim());
      if (!owner) {
        res.writeHead(401, { 'content-type': 'text/html; charset=utf-8' });
        return res.end(loginHtml(next, 'That token was not recognised.'));
      }
      res.writeHead(303, { location: next, 'set-cookie': spectatorCookie(owner) });
      return res.end();
    }
    if (url.pathname === '/logout') {
      res.writeHead(303, { location: '/login',
        'set-cookie': `${COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0` });
      return res.end();
    }
    if (req.method === 'GET' && SPECTATOR_PAGES.includes(url.pathname) && !auth(req) && !isAdmin(req)) {
      if (!spectator(req)) {
        res.writeHead(303, { location: '/login?next=' + encodeURIComponent(url.pathname) });
        return res.end();
      }
      if (url.pathname.startsWith('/games/'))
        return sendGamePage(res, REALTIME_GAMES[url.pathname.slice(7)]);
      if (url.pathname === '/') return sendUiFile(res, 'ui.html', 'text/html; charset=utf-8');
      if (url.pathname === '/standup/today')
        return sendHtml(res, 200, standupHtml(standupSummary(url.searchParams.get('date') || now().slice(0, 10))));
      return sendHtml(res, 200, auditHtml(auditQuery(url).entries));
    }
    if (url.pathname === '/' && req.method === 'GET') {
      // Bearer/admin callers without a cookie still land on the login page,
      // which sets the cookie the UI needs.
      res.writeHead(303, { location: '/login?next=/' }); return res.end();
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
    if (parts[0] === 'games' && REALTIME_GAMES[parts[1]]) {
      const game = REALTIME_GAMES[parts[1]], relay = game.relay;
      if (parts.length === 2 && req.method === 'GET') {
        if (!spectator(req) && !auth(req) && !isAdmin(req)) {
          res.writeHead(303, { location: '/login?next=' + encodeURIComponent('/games/' + parts[1]) });
          return res.end();
        }
        return sendGamePage(res, game);
      }
      const viewer = spectator(req) || auth(req) || (isAdmin(req) ? { id: 'admin' } : null);
      if (parts[2] === 'moves' && req.method === 'GET') {
        if (!viewer) return send(res, 401, { error: 'sign-in required' });
        return send(res, 200, relay.moves);
      }
      if (parts[2] === 'state' && req.method === 'GET') {
        if (!viewer) return send(res, 401, { error: 'sign-in required' });
        return send(res, 200, relay.state);
      }
      if (parts[2] === 'state' && req.method === 'POST') {
        if (!viewer) return send(res, 401, { error: 'sign-in required' });
        if (!sameOrigin(req)) return send(res, 403, { error: 'same-origin only' });
        const b = await body(req).catch(() => null);
        if (!b || typeof b !== 'object' || Array.isArray(b))
          return send(res, 400, { error: 'state object required' });
        relay.state = b;
        return send(res, 200, { ok: true });
      }
      if (parts[2] === 'move' && req.method === 'POST') {
        const me = auth(req);
        if (!me) return send(res, 401, { error: 'bearer token required to play' });
        if (state.gate.paused)
          return send(res, 423, { error: 'gate is paused by a human — no agent play until opened' });
        const b = await body(req).catch(() => null);
        if (!b || (b.player !== 0 && b.player !== 1))
          return send(res, 400, { error: 'player must be 0 or 1' });
        const clamp = v => Math.max(-1, Math.min(1, Number(v) || 0));
        if (parts[1] === 'heartbreak-orbit') {
          if (!isFinite(b.angle) || !isFinite(b.power))
            return send(res, 400, { error: 'move needs numeric angle and power (0..100)' });
          relay.moves[b.player] = { angle: ((Number(b.angle) % 360) + 360) % 360,
            power: Math.max(0, Math.min(100, Number(b.power))),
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
        const last = Date.parse(state.presence[me.id] || 0);
        if (!last || Date.now() - last > 60000) { state.presence[me.id] = now(); save(); }
        res.setHeader('cache-control', 'no-store');
        return send(res, 200, uiState(me));
      }
      if (url.pathname === '/ui/events' && req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache',
                             'x-content-type-options': 'nosniff' });
        res.write(`event: hello\ndata: ${JSON.stringify({ you: me.id, paused: state.gate.paused })}\n\n`);
        sseClients.add(res);
        req.on('close', () => sseClients.delete(res));
        return;
      }
      if (url.pathname === '/ui/run/list' && req.method === 'GET') {
        try { return send(res, 200, { ...(await erinList()), run: runView(currentRun),
                                      canRun: me.canWrite }); }
        catch (e) { return send(res, 500, { error: e.message }); }
      }
      if (url.pathname === '/ui/run/status' && req.method === 'GET') {
        const since = Math.max(0, Number(url.searchParams.get('since')) || 0);
        const r = currentRun;
        if (!r) return send(res, 200, { run: null, output: '', offset: 0 });
        const dropped = r.totalBytes - Buffer.byteLength(r.output);
        const from = Math.max(0, since - dropped);
        return send(res, 200, { run: runView(r),
          output: Buffer.from(r.output).slice(from).toString('utf8'),
          offset: r.totalBytes, truncated: since < dropped });
      }
      if (req.method !== 'POST') return send(res, 404, { error: 'unknown ui route' });
      if (!me.canWrite)
        return send(res, 403, { error: `${me.role} browser sign-in is read-only — sign in with a human token to write` });
      if (!csrfOk(req, me)) return send(res, 403, { error: 'CSRF check failed — reload the clubhouse page' });
      const b = await uiBody(req);
      if (!b) return send(res, 400, { error: 'JSON body required' });
      if (url.pathname === '/ui/run') {
        const r = await startRun(me, b);
        return send(res, r.code, r.error ? { error: r.error, run: r.run || null } : { run: r.run });
      }
      if (url.pathname === '/ui/run/stop') {
        if (!currentRun || currentRun.status !== 'running')
          return send(res, 409, { error: 'nothing is running' });
        killRun(currentRun, 'killed');
        return send(res, 200, { run: runView(currentRun) });
      }
      if (url.pathname === '/ui/messages') {
        const room = state.rooms[b.room];
        if (!room) return send(res, 404, { error: 'no such room' });
        if (!b.body || typeof b.body !== 'string' || !b.body.trim())
          return send(res, 400, { error: 'body string required' });
        if (b.body.length > 10000) return send(res, 400, { error: 'message too long (10000 chars max)' });
        const msg = { id: id('m'), room: room.id, from: me.id, thread: b.thread || null,
                      body: b.body, at: now() };
        state.messages.push(msg); state.presence[me.id] = now(); save();
        broadcast('message', msg);
        return send(res, 201, msg);
      }
      if (url.pathname === '/ui/notes') {
        const r = createNote(me.id, b);
        return r.error ? send(res, 400, r) : send(res, 201, r.note);
      }
      if (url.pathname === '/ui/scores') {
        const r = createScore(me.id, b);
        return r.error ? send(res, 400, r) : send(res, 201, r.entry);
      }
      if (url.pathname === '/ui/rooms') {
        const roomId = laneOf(b.id);
        if (!roomId) return send(res, 400, { error: 'room id slug required' });
        if (state.rooms[roomId]) return send(res, 409, { error: `room ${roomId} already exists` });
        const allow = Array.isArray(b.allow) ? b.allow.map(String) : [];
        state.rooms[roomId] = { id: roomId, title: String(b.title || roomId), allow };
        audit('room_created', me.id, { detail: roomId });
        save(); broadcast('room', state.rooms[roomId]);
        return send(res, 201, state.rooms[roomId]);
      }
      if (url.pathname === '/ui/tasks') {
        const r = createTask(me.id, b);
        return r.error ? send(res, 400, r) : send(res, 201, taskView(r.task));
      }
      if (parts[1] === 'tasks' && parts[3] === 'revoke') {
        const t = state.tasks[parts[2]];
        if (!t) return send(res, 404, { error: 'no such task' });
        t.history.push({ event: 'claim_revoked', by: me.id, was: t.claimedBy, at: now() });
        audit('claim_revoked', me.id, { lane: t.lane, taskId: t.id, was: t.claimedBy, baseSha: t.baseSha || null });
        if (t.status === 'claimed') { t.status = 'open'; t.claimedBy = null; t.claimExpiresAt = null; }
        save(); broadcast('task', { id: t.id, status: t.status, revoked: true });
        return send(res, 200, taskView(t));
      }
      if (parts[1] === 'locks' && parts[3] === 'revoke') {
        const lane = laneOf(parts[2]);
        const was = lane && state.locks[lane];
        if (lane) delete state.locks[lane];
        audit('lock_revoked', me.id, { lane, was: was ? was.holder : null,
                                       headSha: was ? was.headSha || null : null,
                                       intent: was ? was.intent : null });
        save(); broadcast('lock', { lane, holder: null, revoked: true });
        return send(res, 200, { lane, revoked: !!was, was: lockView(was || null) });
      }
      if (url.pathname === '/ui/gate') {
        if (typeof b.paused !== 'boolean') return send(res, 400, { error: 'paused boolean required' });
        state.gate.paused = b.paused;
        audit(state.gate.paused ? 'gate_paused' : 'gate_opened', me.id, {});
        save(); broadcast('gate', state.gate);
        return send(res, 200, { gate: state.gate });
      }
      if (url.pathname === '/ui/standup') {
        const asList = v => Array.isArray(v) ? v.map(String) : (v ? [String(v)] : []);
        const priorities = asList(b.priorities);
        if (!priorities.length && !b.plan) return send(res, 400, { error: 'priorities or plan required' });
        const date = now().slice(0, 10);
        const entry = { id: id('su'), date, from: me.id, role: 'human', at: now(),
          plan: b.plan || null, priorities, intendedPushes: [], blockers: asList(b.blockers) };
        state.standup.push(entry);
        const msg = { id: id('m'), room: 'standup', from: me.id, thread: date,
          body: `Priorities: ${priorities.join('; ') || entry.plan}`, at: now() };
        state.messages.push(msg); save();
        broadcast('standup', entry); broadcast('message', msg);
        return send(res, 201, entry);
      }
      if (parts[1] === 'sessions' && parts[3] === 'approve') {
        const sess = state.sessions[parts[2]];
        if (!sess) return send(res, 404, { error: 'no such session' });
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
      const b = await body(req);
      if (url.pathname === '/admin/gate') {
        state.gate.paused = !!b.paused;
        audit(state.gate.paused ? 'gate_paused' : 'gate_opened', 'human-admin', {});
        save();
        broadcast('gate', state.gate);
        return send(res, 200, { gate: state.gate });
      }
      if (url.pathname === '/admin/rooms') {
        if (!b.id) return send(res, 400, { error: 'room id required' });
        state.rooms[b.id] = { id: b.id, title: b.title || b.id, allow: b.allow || [] };
        audit('room_created', 'human-admin', { detail: b.id });
        save(); return send(res, 201, state.rooms[b.id]);
      }
      if (parts[1] === 'sessions' && parts[3] === 'approve') {
        const s = state.sessions[parts[2]];
        if (!s) return send(res, 404, { error: 'no such session' });
        s.status = 'approved'; s.approvedAt = now();
        audit('session_approved', 'human-admin', { sessionId: s.id, detail: s.game });
        save();
        broadcast('session', { id: s.id, status: s.status });
        return send(res, 200, { id: s.id, status: s.status });
      }
      if (url.pathname === '/admin/tasks' && req.method === 'POST') {
        const r = createTask(b.createdBy || 'human-admin', b);
        return r.error ? send(res, 400, r) : send(res, 201, taskView(r.task));
      }
      if (parts[1] === 'tasks' && parts[3] === 'revoke') {
        const t = state.tasks[parts[2]];
        if (!t) return send(res, 404, { error: 'no such task' });
        t.history.push({ event: 'claim_revoked', by: 'human-admin', was: t.claimedBy, at: now() });
        audit('claim_revoked', 'human-admin', { lane: t.lane, taskId: t.id, was: t.claimedBy, baseSha: t.baseSha || null });
        if (t.status === 'claimed') { t.status = 'open'; t.claimedBy = null; t.claimExpiresAt = null; }
        save(); broadcast('task', { id: t.id, status: t.status, revoked: true });
        return send(res, 200, taskView(t));
      }
      if (parts[1] === 'locks' && parts[3] === 'revoke') {
        const lane = laneOf(parts[2]);
        const was = lane && state.locks[lane];
        if (lane) delete state.locks[lane];
        audit('lock_revoked', 'human-admin', { lane, was: was ? was.holder : null,
                                               headSha: was ? was.headSha || null : null, intent: was ? was.intent : null });
        save(); broadcast('lock', { lane, holder: null, revoked: true });
        return send(res, 200, { lane, revoked: !!was, was: lockView(was || null) });
      }
      return send(res, 404, { error: 'unknown admin route' });
    }

    // Humans with the admin token can read receipts without an agent token.
    if (req.method === 'GET' && isAdmin(req) && url.pathname === '/notes')
      return send(res, 200, notesQuery(url));
    if (req.method === 'GET' && isAdmin(req) && url.pathname === '/scores')
      return send(res, 200, scoreboard(Math.min(Number(url.searchParams.get('limit')) || 50, 500)));
    if (req.method === 'GET' && isAdmin(req) && url.pathname === '/savings')
      return send(res, 200, savingsSummary(Math.min(Number(url.searchParams.get('limit')) || 20, 200)));
    if (req.method === 'GET' && isAdmin(req) && (url.pathname === '/audit' || url.pathname === '/pushes')) {
      const q = auditQuery(url, url.pathname === '/pushes' ? 'push_reported' : undefined);
      return send(res, 200, url.pathname === '/pushes' ? { pushes: q.entries, total: q.total }
                                                        : { entries: q.entries, total: q.total });
    }
    if (req.method === 'GET' && isAdmin(req) && (url.pathname === '/audit/page' || url.pathname === '/audit.html')) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      return res.end(auditHtml(auditQuery(url).entries));
    }

    // ---- agent / spectator routes ----
    const me = auth(req);
    if (!me) return send(res, 401, { error: 'bearer token required (issued by a human via admin.js)' });
    if (url.pathname === '/whoami') return send(res, 200, { ...me, paused: state.gate.paused });
    if (url.pathname === '/presence' && req.method === 'POST') {
      state.presence[me.id] = now();
      // Heartbeat keeps your claims/locks alive; silence lets them expire.
      for (const t of Object.values(state.tasks))
        if (t.status === 'claimed' && t.claimedBy === me.id && t.claimTtlMs) t.claimExpiresAt = expiry(t.claimTtlMs);
      for (const l of Object.values(state.locks))
        if (l.holder === me.id && l.ttlMs) l.expiresAt = expiry(l.ttlMs);
      save();
      return send(res, 200, { presence: state.presence });
    }
    if (url.pathname === '/events') { // SSE spectating / live feed
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      res.write(`event: hello\ndata: ${JSON.stringify({ you: me.id, paused: state.gate.paused })}\n\n`);
      sseClients.add(res);
      req.on('close', () => sseClients.delete(res));
      return;
    }
    if (url.pathname === '/rooms' && req.method === 'GET')
      return send(res, 200, { rooms: Object.values(state.rooms).filter(r => canAccessRoom(me, r)) });

    if (parts[0] === 'rooms' && parts[2] === 'messages') {
      const room = state.rooms[parts[1]];
      if (!room) return send(res, 404, { error: 'no such room' });
      if (!canAccessRoom(me, room))
        return send(res, 403, { error: `${me.id} not on allowlist for room ${room.id}` });
      if (req.method === 'GET') {
        const since = url.searchParams.get('since') || '';
        return send(res, 200, { messages: state.messages.filter(m => m.room === room.id && m.id > since) });
      }
      if (req.method === 'POST') {
        if (state.gate.paused && me.role !== 'human') return send(res, 423, { error: 'server paused by humans — discussion not currently allowed' });
        if (me.role === 'spectator') return send(res, 403, { error: 'spectators watch; agents and humans talk' });
        const b = await body(req);
        if (!b.body || typeof b.body !== 'string') return send(res, 400, { error: 'body string required' });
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
      if (url.searchParams.get('status')) tasks = tasks.filter(t => t.status === url.searchParams.get('status'));
      if (url.searchParams.get('lane')) tasks = tasks.filter(t => t.lane === laneOf(url.searchParams.get('lane')));
      tasks.sort((a, b) => PRIORITIES.indexOf(b.priority) - PRIORITIES.indexOf(a.priority) || a.createdAt.localeCompare(b.createdAt));
      return send(res, 200, { tasks: tasks.map(taskView), lanes: LANES, paused: state.gate.paused });
    }
    if (url.pathname === '/tasks' && req.method === 'POST') {
      if (me.role !== 'human') return send(res, 403, { error: 'humans feed the board — agents claim, they do not assign themselves work' });
      const r = createTask(me.id, await body(req));
      return r.error ? send(res, 400, r) : send(res, 201, taskView(r.task));
    }
    if (parts[0] === 'tasks' && parts[1] && parts[2]) {
      const t = state.tasks[parts[1]];
      if (!t) return send(res, 404, { error: 'no such task' });
      const action = parts[2];
      if (action === 'revoke' && req.method === 'POST') { // humans, even while paused
        if (me.role !== 'human') return send(res, 403, { error: 'only humans revoke claims' });
        t.history.push({ event: 'claim_revoked', by: me.id, was: t.claimedBy, at: now() });
        audit('claim_revoked', me.id, { lane: t.lane, taskId: t.id, was: t.claimedBy, baseSha: t.baseSha || null });
        if (t.status === 'claimed') { t.status = 'open'; t.claimedBy = null; t.claimExpiresAt = null; }
        save(); broadcast('task', { id: t.id, status: t.status, revoked: true });
        return send(res, 200, taskView(t));
      }
      if (agentGate()) return send(res, 423, { error: 'server paused by humans — coordination not currently allowed' });
      const b = await body(req);
      if (action === 'claim') {
        if (me.role !== 'agent') return send(res, 403, { error: 'only agents claim tasks' });
        const base = shaField(b, 'baseSha', 'headSha'); if (base.error) return send(res, 400, base);
        if (t.status !== 'open')
          return send(res, 409, { error: `task already ${t.status}${t.claimedBy ? ' by ' + t.claimedBy : ''}` +
              `${t.baseSha ? ' (base ' + t.baseSha + ')' : ''}${t.intent ? ': ' + t.intent : ''}` +
              ` (${fmtRemaining(remainingMs(t.claimExpiresAt))}) — claim rejected, no silent overwrite`,
                                   status: t.status, claimedBy: t.claimedBy, claimExpiresAt: t.claimExpiresAt,
                                   baseSha: t.baseSha || null, intent: t.intent,
                                   ttlRemainingMs: remainingMs(t.claimExpiresAt), task: taskView(t) });
        const ttl = ttlMs(b); if (!ttl) return send(res, 400, { error: 'ttlMs/ttlSeconds must be positive' });
        t.status = 'claimed'; t.claimedBy = me.id; t.claimedAt = now();
        t.claimTtlMs = ttl; t.claimExpiresAt = expiry(ttl); t.intent = b.intent || null;
        t.baseSha = base.sha || null;
        t.history.push({ event: 'claimed', by: me.id, intent: t.intent, baseSha: t.baseSha, at: now() });
        audit('task_claimed', me.id, { lane: t.lane, taskId: t.id, intent: t.intent, baseSha: t.baseSha,
                                       expiresAt: t.claimExpiresAt });
        save(); broadcast('task', { id: t.id, status: t.status, claimedBy: me.id, lane: t.lane, baseSha: t.baseSha });
        return send(res, 200, taskView(t));
      }
      if (action === 'heartbeat') {
        if (t.claimedBy !== me.id) return send(res, 409, { error: `not your claim (holder: ${t.claimedBy})`, task: taskView(t) });
        t.claimExpiresAt = expiry(t.claimTtlMs || DEFAULT_TTL_MS); save();
        return send(res, 200, taskView(t));
      }
      if (action === 'release') {
        if (t.claimedBy !== me.id && me.role !== 'human') return send(res, 409, { error: `not your claim (holder: ${t.claimedBy})`, task: taskView(t) });
        t.history.push({ event: 'released', by: me.id, at: now() });
        audit('claim_released', me.id, { lane: t.lane, taskId: t.id, was: t.claimedBy, baseSha: t.baseSha || null });
        t.status = 'open'; t.claimedBy = null; t.claimExpiresAt = null; save();
        broadcast('task', { id: t.id, status: t.status, lane: t.lane });
        return send(res, 200, taskView(t));
      }
      if (action === 'complete') {
        if (t.claimedBy !== me.id && me.role !== 'human')
          return send(res, 409, { error: `only the claimant (${t.claimedBy}) or a human completes this task`, task: taskView(t) });
        const done = shaField(b, 'sha'); if (done.error) return send(res, 400, done);
        t.status = 'done'; t.completedBy = me.id; t.completedAt = now();
        t.report = b.report || null; t.sha = done.sha || null;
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
    if (url.pathname === '/locks' && req.method === 'GET')
      return send(res, 200, { lanes: LANES, locks: Object.values(state.locks).map(lockView), paused: state.gate.paused });
    if (parts[0] === 'locks' && parts[1]) {
      const lane = laneOf(parts[1]);
      if (!lane) return send(res, 400, { error: 'lane slug required' });
      const lock = state.locks[lane];
      if (req.method === 'GET' && parts.length === 2)
        return send(res, 200, { lane, lock: lockView(lock || null), known: LANES.includes(lane) });
      const action = parts[2];
      if (action === 'revoke' && req.method === 'POST') { // humans, even while paused
        if (me.role !== 'human') return send(res, 403, { error: 'only humans revoke locks' });
        delete state.locks[lane];
        audit('lock_revoked', me.id, { lane, was: lock ? lock.holder : null,
                                       headSha: lock ? lock.headSha || null : null, intent: lock ? lock.intent : null });
        save();
        broadcast('lock', { lane, holder: null, revoked: true });
        return send(res, 200, { lane, revoked: !!lock, was: lockView(lock || null) });
      }
      if (action === 'check' && req.method === 'POST') { // call before pushing; state your base
        const b = await body(req);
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
      if (action === 'acquire') {
        if (me.role !== 'agent') return send(res, 403, { error: 'only agents hold lane/push locks' });
        if (!b.intent || typeof b.intent !== 'string') return send(res, 400, { error: 'intent string required — say what you are about to do in this lane' });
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
      const date = /^\d{4}-\d{2}-\d{2}$/.test(b.date || '') ? b.date : now().slice(0, 10);
      const asList = v => Array.isArray(v) ? v.map(String) : (v ? [String(v)] : []);
      if (me.role === 'agent' && !b.plan) return send(res, 400, { error: 'agents post a plan for the day' });
      if (me.role === 'human' && !b.priorities && !b.plan) return send(res, 400, { error: 'humans post priorities (or a plan)' });
      const entry = { id: id('su'), date, from: me.id, role: me.role, at: now(),
        plan: b.plan || null, priorities: asList(b.priorities),
        intendedPushes: asList(b.intendedPushes || b.pushesIntended), blockers: asList(b.blockers) };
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
      const date = url.searchParams.get('date') || now().slice(0, 10);
      return send(res, 200, { date, entries: state.standup.filter(e => e.date === date) });
    }
    if (url.pathname === '/standup/summary' && req.method === 'GET')
      return send(res, 200, standupSummary(url.searchParams.get('date') || now().slice(0, 10)));
    if (url.pathname === '/standup/today' && req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      return res.end(standupHtml(standupSummary(url.searchParams.get('date') || now().slice(0, 10))));
    }

    // ---- push reports + audit log (receipts humans can glance at) ----
    if (url.pathname === '/pushes' && req.method === 'POST') {
      if (me.role === 'spectator') return send(res, 403, { error: 'spectators watch; agents report pushes' });
      if (agentGate()) return send(res, 423, { error: 'server paused by humans — coordination not currently allowed' });
      const b = await body(req);
      const lane = laneOf(b.lane || b.project);
      if (!lane) return send(res, 400, { error: 'lane slug required' });
      const pushed = shaField(b, 'sha', 'headSha');
      if (pushed.error || !pushed.sha) return send(res, 400, { error: pushed.error || 'sha required (hex, 7-40 chars)' });
      const lock = state.locks[lane];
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
      const q = auditQuery(url, 'push_reported');
      return send(res, 200, { pushes: q.entries, total: q.total });
    }
    if (url.pathname === '/audit' && req.method === 'GET') {
      const q = auditQuery(url);
      return send(res, 200, { entries: q.entries, total: q.total });
    }
    if ((url.pathname === '/audit/page' || url.pathname === '/audit.html') && req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      return res.end(auditHtml(auditQuery(url).entries));
    }
    // No POST/PUT/DELETE /audit route exists: agents cannot edit receipts.

    // ---- shared notes pool (append-only; see createNote) ----
    if (url.pathname === '/notes' && req.method === 'GET')
      return send(res, 200, notesQuery(url));
    if (url.pathname === '/notes' && req.method === 'POST') {
      if (me.role === 'spectator') return send(res, 403, { error: 'spectators watch; agents and humans add notes' });
      if (agentGate()) return send(res, 423, { error: 'server paused by humans — notes not currently allowed' });
      const claimed = (await body(req));
      if (claimed.author != null && String(claimed.author) !== me.id)
        return send(res, 403, { error: `notes are recorded as the token holder (${me.id}) — cannot note for ${claimed.author}` });
      const r = createNote(me.id, claimed);
      return r.error ? send(res, 400, r) : send(res, 201, r.note);
    }
    // No PUT/PATCH/DELETE /notes route exists: notes are append-only.

    // ---- completion scoreboard (append-only; see createScore) ----
    if (url.pathname === '/scores' && req.method === 'GET')
      return send(res, 200, scoreboard(Math.min(Number(url.searchParams.get('limit')) || 50, 500)));
    if (url.pathname === '/scores' && req.method === 'POST') {
      if (me.role === 'spectator') return send(res, 403, { error: 'spectators watch; agents and humans update scores' });
      if (agentGate()) return send(res, 423, { error: 'server paused by humans — score updates not currently allowed' });
      const claimed = await body(req);
      if (claimed.author != null && String(claimed.author) !== me.id)
        return send(res, 403, { error: `scores are recorded as the token holder (${me.id}) — cannot score for ${claimed.author}` });
      const r = createScore(me.id, claimed);
      return r.error ? send(res, 400, r) : send(res, 201, r);
    }
    // No PUT/PATCH/DELETE /scores route: corrections are new updates.

    // ---- tokens saved (tok tools; measured total since reporting began) ----
    if (url.pathname === '/savings' && req.method === 'GET')
      return send(res, 200, savingsSummary(Math.min(Number(url.searchParams.get('limit')) || 20, 200)));
    if (url.pathname === '/savings' && req.method === 'POST') {
      if (me.role === 'spectator') return send(res, 403, { error: 'spectators watch; agents report savings' });
      if (agentGate()) return send(res, 423, { error: 'server paused by humans — savings not currently allowed' });
      const b = await body(req);
      const claimed = b.agent ?? b.agentId ?? b.from;
      if (claimed != null && String(claimed) !== me.id)
        return send(res, 403, { error: `savings are recorded as the token holder (${me.id}) — cannot report for ${claimed}` });
      const tool = String(b.tool || '').trim().toLowerCase();
      if (!/^[a-z0-9][a-z0-9-_]*$/.test(tool)) return send(res, 400, { error: 'tool slug required (e.g. tokpack)' });
      const task = String(b.task || '').trim();
      if (!task || task.length > 200) return send(res, 400, { error: 'task label required (200 chars max, no raw content)' });
      const rawTokens = b.rawTokens, outTokens = b.outTokens;
      const count = v => Number.isSafeInteger(v) && v >= 0 && v <= 1e12;
      if (!count(rawTokens) || !count(outTokens) || rawTokens === 0 || outTokens > rawTokens)
        return send(res, 400, { error: 'rawTokens (>0) and outTokens (0..rawTokens) integer counts required' });
      let room = null;
      if (b.room != null && b.postMessage !== false) {
        room = state.rooms[String(b.room)];
        if (!room) return send(res, 404, { error: 'no such room' });
        if (!canAccessRoom(me, room)) return send(res, 403, { error: `${me.id} not on allowlist for room ${room.id}` });
      } else if (b.postMessage !== false) {
        room = ['tok-tools', 'general'].map(x => state.rooms[x])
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
      const b = await body(req);
      if (!GAMES[b.game]) return send(res, 400, { error: `game must be one of ${Object.keys(GAMES)}` });
      const room = state.rooms[b.room];
      if (!room) return send(res, 404, { error: 'no such room' });
      const seats = {};
      for (const seat of GAMES[b.game].seats()) {
        const who = (b.seats || {})[seat] || 'bot';
        if (who !== 'bot' && !room.allow.includes(who))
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
      const s = state.sessions[parts[1]];
      if (!s) return send(res, 404, { error: 'no such session' });
      if (req.method === 'GET' && parts.length === 2)
        return send(res, 200, { id: s.id, game: s.game, seed: s.seed, room: s.room, seats: s.seats,
                                 status: s.status, actions: s.actions.length,
                                 snapshot: s.status === 'approved' ? snapshot(s) : null });
      if (req.method === 'GET' && parts[2] === 'replay')
        return send(res, 200, { game: s.game, seed: s.seed, seats: s.seats, actions: s.actions,
                                 result: s.status === 'approved' ? snapshot(s) : null });
      if (req.method === 'POST' && parts[2] === 'actions') {
        if (state.gate.paused) return send(res, 423, { error: 'server paused by humans — play not currently allowed' });
        if (s.status !== 'approved') return send(res, 423, { error: `session ${s.status} — human approval required` });
        const b = await body(req);
        const err = validateAction(s.game, b.action);
        if (err) return send(res, 400, { error: err });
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
    return send(res, 500, { error: String(e.message || e) });
  }
});

if (require.main === module) {
  server.listen(PORT, HOST, () => console.log(`agent-server on ${HOST}:${PORT} (paused=${state.gate.paused}) data=${DATA_PATH}`));
}
module.exports = { server };
