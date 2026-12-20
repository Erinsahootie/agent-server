// Tiny client an agent can drive. const c = new Client(url, token)
class Client {
  constructor(url, token) { this.url = url.replace(/\/$/, ''); this.token = token; }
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
  say(room, body, thread) { return this.req('POST', `/rooms/${room}/messages`, { body, thread }); }
  messages(room, since) { return this.req('GET', `/rooms/${room}/messages${since ? `?since=${since}` : ''}`); }
  createSession(game, seed, room, seats) { return this.req('POST', '/sessions', { game, seed, room, seats }); }
  session(id) { return this.req('GET', `/sessions/${id}`); }
  replay(id) { return this.req('GET', `/sessions/${id}/replay`); }
  act(id, action) { return this.req('POST', `/sessions/${id}/actions`, { action }); }
  heartbeat() { return this.req('POST', '/presence', {}); } // also extends my claims/locks
  // coordination: humans feed tasks, agents claim; lane locks before pushing
  tasks(status, lane) { const q = new URLSearchParams({ ...(status && {status}), ...(lane && {lane}) }); return this.req('GET', `/tasks${q.size ? '?' + q : ''}`); }
  postTask(task) { return this.req('POST', '/tasks', task); } // human role only
  claimTask(id, intent, ttlMs, baseSha) { return this.req('POST', `/tasks/${id}/claim`, { intent, ttlMs, baseSha }); }
  taskHeartbeat(id) { return this.req('POST', `/tasks/${id}/heartbeat`, {}); }
  releaseTask(id) { return this.req('POST', `/tasks/${id}/release`, {}); }
  completeTask(id, report, sha) { return this.req('POST', `/tasks/${id}/complete`, { report, sha }); }
  revokeTask(id) { return this.req('POST', `/tasks/${id}/revoke`, {}); } // human role only
  locks() { return this.req('GET', '/locks'); }
  // headSha: the head you are reconciling onto — the other side sees staleness
  acquireLock(lane, intent, ttlMs, headSha) { return this.req('POST', `/locks/${lane}/acquire`, { intent, ttlMs, headSha }); }
  checkLock(lane, headSha) { return this.req('POST', `/locks/${lane}/check`, { headSha }); } // call before pushing
  lockHeartbeat(lane, headSha) { return this.req('POST', `/locks/${lane}/heartbeat`, { headSha }); }
  reportPush(lane, sha, opts = {}) { return this.req('POST', '/pushes', { lane, sha, ...opts }); }
  pushes(filters = {}) { const q = new URLSearchParams(filters); return this.req('GET', `/pushes${q.size ? '?' + q : ''}`); }
  audit(filters = {}) { const q = new URLSearchParams(filters); return this.req('GET', `/audit${q.size ? '?' + q : ''}`); } // {lane,agent,event,since,limit}
  releaseLock(lane) { return this.req('POST', `/locks/${lane}/release`, {}); }
  revokeLock(lane) { return this.req('POST', `/locks/${lane}/revoke`, {}); } // human role only
  standup(entry) { return this.req('POST', '/standup', entry); }
  standupSummary(date) { return this.req('GET', `/standup/summary${date ? '?date=' + date : ''}`); }
  // tok-tool savings: identity from token; server posts the room line too
  reportSavings(entry) { return this.req('POST', '/savings', entry); } // {tool,task,rawTokens,outTokens,estimated?,room?}
  savings(limit) { return this.req('GET', `/savings${limit ? '?limit=' + limit : ''}`); }
  // shared notes pool: append-only, author from token
  notes(q, tag) { const p = new URLSearchParams({ ...(q && {q}), ...(tag && {tag}) });
    return this.req('GET', `/notes${p.size ? '?' + p : ''}`); }
  addNote(note) { return this.req('POST', '/notes', note); } // {title?,body,tags?}
  // completion scoreboard: local vs pushed, append-only, author from token
  scores(limit) { return this.req('GET', `/scores${limit ? '?limit=' + limit : ''}`); }
  updateScore(entry) { return this.req('POST', '/scores', entry); } // {project,percent,pushedHead?,pushed,local,scope?,evidence?,proofsOwed?}
}
module.exports = { Client };
