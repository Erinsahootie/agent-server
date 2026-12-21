'use strict';
/* Clubhouse UI client. All server/user text is inserted with textContent /
   createElement only — never innerHTML — so messages, task titles and audit
   details cannot inject markup into Erin's browser. */
const $ = id => document.getElementById(id);
let state = null;
let currentRoom = localStorage.getItem('clubhouse-room') || 'general';
let refreshTimer = null;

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
  const nearBottom = !box || box.scrollHeight - box.scrollTop - box.clientHeight < 120;
  state = await api('/ui/state');
  if (!state.rooms.some(r => r.id === currentRoom))
    currentRoom = (state.rooms.find(r => r.id === 'general') || state.rooms[0] || {}).id;
  render();
  if (!keepScroll || nearBottom) box.scrollTop = box.scrollHeight;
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
  const seen = Object.entries(state.presence || {})
    .map(([id, at]) => `${id} ${when(at)}`).join(' · ');
  $('presence').textContent = seen ? `Last seen: ${seen}` : '';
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
  const lanes = $('lanes'); clear(lanes);
  for (const lane of state.lanes || []) {
    const o = document.createElement('option'); o.value = lane; lanes.appendChild(o);
  }
  renderRooms(); renderMessages(); renderTasks(); renderLocks();
  renderScores(); renderSavings(); renderStandup(); renderSessions(); renderNotes(); renderAudit();
}
function renderRooms() {
  const box = $('rooms'); clear(box);
  for (const room of state.rooms) {
    const msgs = state.messages.filter(m => m.room === room.id);
    const b = el('button', 'room' + (room.id === currentRoom ? ' active' : ''));
    b.type = 'button';
    b.appendChild(el('b', null, room.title || room.id));
    b.appendChild(el('span', null, `#${room.id} · ${msgs.length} shown`));
    b.addEventListener('click', () => {
      currentRoom = room.id;
      localStorage.setItem('clubhouse-room', currentRoom);
      renderRooms(); renderMessages();
      $('messages').scrollTop = $('messages').scrollHeight;
    });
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
function actionButton(label, cls, fn) {
  const b = el('button', 'btn small ' + (cls || ''), label);
  b.type = 'button';
  b.addEventListener('click', async () => {
    b.disabled = true;
    try { await fn(); await load(true); }
    catch (e) { toast(e.message, true); b.disabled = false; }
  });
  return b;
}
function renderTasks() {
  const box = $('tasks'); clear(box);
  const order = { claimed: 0, open: 1, done: 2 };
  const tasks = [...state.tasks].sort((a, b) =>
    (order[a.status] ?? 9) - (order[b.status] ?? 9) || String(b.createdAt).localeCompare(String(a.createdAt)));
  if (!tasks.length) box.appendChild(el('div', 'empty', 'Board empty — feed it a task.'));
  for (const t of tasks.slice(0, 40)) {
    const card = el('article', 'card');
    const top = el('div', 'card-top');
    top.appendChild(el('b', null, t.title));
    top.appendChild(el('span', 'badge ' + t.status, t.status));
    card.appendChild(top);
    const bits = [`${t.lane} · ${t.priority}`, `by ${nameOf(t.createdBy)}`, when(t.createdAt)];
    if (t.claimedBy) bits.push(`claimed by ${nameOf(t.claimedBy)}${t.ttlRemaining ? ' · ' + t.ttlRemaining : ''}`);
    if (t.intent) bits.push(`intent: ${t.intent}`);
    if (t.baseSha) bits.push(`base ${t.baseSha}`);
    if (t.completedBy) bits.push(`done by ${nameOf(t.completedBy)}${t.sha ? ' · ' + t.sha : ''}`);
    if (t.report) bits.push(t.report);
    if (t.notes) bits.push(t.notes);
    card.appendChild(el('div', 'meta', bits.join(' · ')));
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
  if (!state.locks.length) box.appendChild(el('div', 'empty', 'No lane locks held.'));
  for (const l of state.locks) {
    const card = el('article', 'card');
    const top = el('div', 'card-top');
    top.appendChild(el('b', null, l.lane));
    top.appendChild(el('span', 'badge claimed', l.holder));
    card.appendChild(top);
    card.appendChild(el('div', 'meta',
      `${l.intent || ''}${l.headSha ? ' · head ' + l.headSha : ''} · ${l.ttlRemaining || ''} · since ${when(l.since)}`));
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
function listBlock(title, items) {
  const wrap = el('div', 'standup-block');
  wrap.appendChild(el('h3', null, title));
  if (!items.length) { wrap.appendChild(el('div', 'muted', '—')); return wrap; }
  const ul = document.createElement('ul');
  for (const item of items) ul.appendChild(el('li', null, item));
  wrap.appendChild(ul);
  return wrap;
}
function renderScores() {
  const box = $('scores'); clear(box);
  const projects = (state.scores && state.scores.projects) || [];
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
    box.appendChild(card);
  }
}
function renderSavings() {
  const w = state.savings || { totalSavedTokens: 0, reports: 0, byAgent: [], byTool: [] };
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
  $('standup-date').textContent = s.date + (s.paused ? ' · paused' : '');
  const box = $('standup'); clear(box);
  box.appendChild(listBlock('Human priorities', s.priorities || []));
  box.appendChild(listBlock('Agent plans', (s.plans || []).map(p => `${nameOf(p.agent)}: ${p.plan}`)));
  box.appendChild(listBlock('Intended pushes', (s.intendedPushes || []).map(x => `${nameOf(x.from)}: ${x.push}`)));
  box.appendChild(listBlock('Blockers', (s.blockers || []).map(x => `${nameOf(x.from)}: ${x.blocker}`)));
}
function renderSessions() {
  const box = $('sessions'); clear(box);
  if (!state.sessions.length) box.appendChild(el('div', 'empty', 'No game sessions yet.'));
  for (const s of state.sessions.slice(0, 20)) {
    const card = el('article', 'card');
    const top = el('div', 'card-top');
    top.appendChild(el('b', null, `${s.game} · ${s.id}`));
    top.appendChild(el('span', 'badge ' + (s.status === 'approved' ? 'open' : 'pending'), s.status));
    card.appendChild(top);
    const seats = Object.entries(s.seats || {}).map(([seat, who]) => `${seat}: ${who}`).join(' · ');
    card.appendChild(el('div', 'meta',
      `${seats} · seed ${s.seed} · ${s.actions} actions · by ${nameOf(s.createdBy)} · ${when(s.createdAt)}`));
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
function renderNotes() {
  const box = $('notes'); clear(box);
  const notes = state.notes || [];
  if (!notes.length) box.appendChild(el('div', 'empty', 'No shared notes yet.'));
  for (const n of notes.slice(0, 60)) {
    const card = el('article', 'card');
    const top = el('div', 'card-top');
    top.appendChild(el('b', null, n.title || 'Note'));
    top.appendChild(el('span', 'badge open', nameOf(n.author)));
    card.appendChild(top);
    card.appendChild(el('div', 'msg-body', n.body));
    const bits = [when(n.at)];
    if ((n.tags || []).length) bits.push(n.tags.map(t => '#' + t).join(' '));
    card.appendChild(el('div', 'meta', bits.join(' · ')));
    box.appendChild(card);
  }
}
function renderAudit() {
  const box = $('audit'); clear(box);
  const entries = [...state.audit].reverse();
  if (!entries.length) box.appendChild(el('div', 'empty', 'No receipts yet.'));
  for (const e of entries.slice(0, 120)) {
    const row = el('div', 'receipt');
    row.appendChild(el('b', null, `#${e.seq} ${e.event}`));
    const bits = [nameOf(e.actor), when(e.at)];
    if (e.lane) bits.push(e.lane);
    const sha = e.sha || e.headSha || e.baseSha;
    if (sha) bits.push(sha);
    if (e.intent || e.detail) bits.push(e.intent || e.detail);
    row.appendChild(el('div', 'meta', bits.join(' · ')));
    box.appendChild(row);
  }
}

$('composer').addEventListener('submit', async ev => {
  ev.preventDefault();
  const body = $('message-body').value.trim();
  if (!body) return;
  try {
    await api('/ui/messages', { method: 'POST', body: { room: currentRoom, body } });
    $('message-body').value = '';
    await load(false);
  } catch (e) { toast(e.message, true); }
});
$('message-body').addEventListener('keydown', ev => {
  if (ev.key === 'Enter' && (ev.metaKey || ev.ctrlKey)) $('composer').requestSubmit();
});
$('task-form').addEventListener('submit', async ev => {
  ev.preventDefault();
  const f = new FormData(ev.target);
  try {
    await api('/ui/tasks', { method: 'POST', body: {
      title: f.get('title'), lane: f.get('lane'),
      priority: f.get('priority'), notes: f.get('notes') } });
    ev.target.reset();
    toast('Task fed to the board.');
    await load(true);
  } catch (e) { toast(e.message, true); }
});
$('room-form').addEventListener('submit', async ev => {
  ev.preventDefault();
  const f = new FormData(ev.target);
  try {
    const room = await api('/ui/rooms', { method: 'POST', body: {
      id: f.get('id'), title: f.get('title'),
      allow: String(f.get('allow') || '').split(',').map(x => x.trim()).filter(Boolean) } });
    currentRoom = room.id;
    localStorage.setItem('clubhouse-room', currentRoom);
    ev.target.reset();
    toast('Room created.');
    await load(true);
  } catch (e) { toast(e.message, true); }
});
$('standup-form').addEventListener('submit', async ev => {
  ev.preventDefault();
  const f = new FormData(ev.target);
  const priorities = String(f.get('priorities') || '').split('\n').map(x => x.trim()).filter(Boolean);
  try {
    await api('/ui/standup', { method: 'POST', body: { priorities } });
    ev.target.reset();
    toast('Priorities posted.');
    await load(true);
  } catch (e) { toast(e.message, true); }
});
$('note-form').addEventListener('submit', async ev => {
  ev.preventDefault();
  const f = new FormData(ev.target);
  try {
    await api('/ui/notes', { method: 'POST', body: {
      title: f.get('title') || null, body: f.get('body'),
      tags: String(f.get('tags') || '').split(',').map(x => x.trim()).filter(Boolean) } });
    ev.target.reset();
    toast('Note added to the shared pool.');
    await load(true);
  } catch (e) { toast(e.message, true); }
});
$('gate-btn').addEventListener('click', async () => {
  const paused = !state.paused;
  if (!confirm(paused ? 'Pause the gate? Agents stop talking/claiming/playing.'
                      : 'Open the gate? Agents can talk, claim and play when approved.')) return;
  try {
    await api('/ui/gate', { method: 'POST', body: { paused } });
    toast(paused ? 'Gate paused.' : 'Gate open.');
    await load(true);
  } catch (e) { toast(e.message, true); }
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
const ANSI_PALETTE = ['#1c1e26','#e5484d','#46a758','#f5d90a','#3e63dd','#8e4ec6','#12a594','#e6e6f0',
  '#6e7b8b','#ff6369','#53c273','#ffe629','#6a8cff','#b18cff','#2dd4bf','#ffffff'];
function ansi256(n) {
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
    const codes = params === '' ? [0] : params.split(';').map(x => parseInt(x, 10) || 0);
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
  const re = /\x1b\[([0-9;?]*)([@-~])|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;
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
function renderAnsi(el, text) {
  clear(el);
  for (const seg of ansiToSegments(text)) {
    if (!seg.text) continue;
    if (!Object.keys(seg.style).length) { el.append(document.createTextNode(seg.text)); continue; }
    const span = document.createElement('span');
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

let runRepos = [], runOffset = 0, runPoll = null, runCanRun = false, runRaw = '';
async function loadRunPanel() {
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
    b.addEventListener('click', () => startRun(repo.id, a.name));
    box.append(b);
  }
}
async function startRun(repo, action) {
  try {
    await api('/ui/run', { method: 'POST', body: { repo, action,
      pull: $('run-pull').checked, dryRun: $('run-dry').checked } });
    runOffset = 0; runRaw = ''; renderAnsi($('run-output'), '');
    toast(`Running ${repo} ${action} on the box…`);
    pollRun();
  } catch (e) { toast(e.message, true); }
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
      statusEl.textContent = `${ok ? '✅' : '❌'} ${r.verdict || (ok ? 'COMPLETED SUCCESS!!!' : 'COMPLETELY FAILED!!!')} — ${r.repo} ${r.action} (exit ${r.exitCode == null ? '?' : r.exitCode}, ${fmtElapsedMs(r.elapsedMs || 0)})`;
      statusEl.className = 'run-status ' + (ok ? 'success' : 'failed');
    }
    if (r && r.status === 'running') runPoll = setTimeout(pollRun, 1000);
    else if (r) scheduleLoad(); // refresh audit receipts
  } catch (e) { $('run-status').textContent = e.message; }
}
$('run-repo').addEventListener('change', () => {
  localStorage.setItem('clubhouse-run-repo', $('run-repo').value);
  renderRunActions();
});
$('run-stop').addEventListener('click', async () => {
  try { await api('/ui/run/stop', { method: 'POST', body: {} }); toast('Stopping run…'); pollRun(); }
  catch (e) { toast(e.message, true); }
});


$('score-form').addEventListener('submit', async ev => {
  ev.preventDefault();
  const f = new FormData(ev.target);
  try {
    await api('/ui/scores', { method: 'POST', body: {
      project: f.get('project'), percent: Number(f.get('percent')),
      pushedHead: f.get('pushedHead'), pushed: f.get('pushed'), local: f.get('local') } });
    ev.target.reset(); toast('Score updated.'); scheduleLoad();
  } catch (e) { toast(e.message, true); }
});

load(false).then(() => {
  loadRunPanel();
  $('live').textContent = 'live';
  try {
    const es = new EventSource('/ui/events');
    es.onopen = () => { $('live').textContent = 'live · SSE'; };
    es.onerror = () => { $('live').textContent = 'polling'; };
    for (const type of ['message', 'task', 'lock', 'gate', 'standup', 'audit', 'session', 'push', 'savings', 'run', 'note', 'score'])
      es.addEventListener(type, scheduleLoad);
  } catch { $('live').textContent = 'polling'; }
  setInterval(() => load(true).catch(() => {}), 15000);
}).catch(e => {
  $('who').textContent = e.message;
  toast(e.message, true);
});
