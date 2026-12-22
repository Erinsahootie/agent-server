#!/usr/bin/env node
// Human-only admin CLI. Issues tokens (printed once, stored hashed),
// creates rooms/allowlists, opens/closes the gate, approves sessions.
// Usage:
//   node admin.js init                      -> creates config.json, prints admin token ONCE
//   node admin.js add-agent <id> <name> [agent|human|spectator]
//   node admin.js task <lane> <priority> <title...>   (feed the board)
//   node admin.js revoke-task <taskId> | revoke-lock <lane>
//   node admin.js add-room <id> <title> <agentId,agentId,...>
//   node admin.js gate open|pause
//   node admin.js approve <sessionId>
//   node admin.js audit [lane]        -> receipts (claims/locks/pushes/revokes)
//   node admin.js list
// gate/approve talk to the running server (AGENT_SERVER_URL, AGENT_ADMIN_TOKEN env).
const fs = require('fs'), path = require('path'), crypto = require('crypto');
// Round BL (2026-12-22): set-but-empty env refuses instead of silently
// falling back to the default config / localhost — an empty
// AGENT_SERVER_CONFIG used to read/write ./config.json, an empty
// AGENT_SERVER_URL sent the admin token to localhost.
if (process.env.AGENT_SERVER_CONFIG != null && !process.env.AGENT_SERVER_CONFIG.trim()) {
  console.error('AGENT_SERVER_CONFIG is set but empty — unset it or give a path');
  process.exit(1);
}
const CONFIG = process.env.AGENT_SERVER_CONFIG || path.join(__dirname, 'config.json');
function serverBase() { // origin only; token never rides a query/path
  const raw = process.env.AGENT_SERVER_URL;
  if (raw != null && !raw.trim()) {
    console.error('AGENT_SERVER_URL is set but empty — unset it or give a URL');
    process.exit(1);
  }
  let u;
  try { u = new URL(raw || 'http://localhost:8766'); }
  catch { console.error(`AGENT_SERVER_URL is not a URL: ${raw}`); process.exit(1); }
  if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password ||
      u.search || u.hash || !['', '/'].includes(u.pathname)) {
    console.error('AGENT_SERVER_URL must be an origin like http://localhost:8766 (no path/query/credentials)');
    process.exit(1);
  }
  if (!process.env.AGENT_ADMIN_TOKEN) {
    console.error('AGENT_ADMIN_TOKEN is not set — export the admin token first');
    process.exit(1);
  }
  return u.origin;
}
const sha = s => crypto.createHash('sha256').update(String(s)).digest('hex');
// Round AS: a shape-broken config (agents:null, a null agent entry)
// is a human's to fix — refuse loudly instead of crashing on
// c.agents[id]= or, worse, saving a repaired copy over the original.
// Round BI: duplicate keys are last-wins silent in JSON.parse — a
// repeated adminTokenHash/agents in a hand-edited config must refuse
// untouched, not pick one. Same scanner as server.js (standalone CLI).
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
const load = () => {
  let raw;
  try { raw = fs.readFileSync(CONFIG, 'utf8'); }
  catch (e) { // round BL: clean refusal, not a stack trace
    console.error(e.code === 'ENOENT'
      ? `no config at ${CONFIG} — run: node admin.js init`
      : `cannot read ${CONFIG} (${e.message})`);
    process.exit(1);
  }
  let c;
  try { c = JSON.parse(raw); }
  catch (e) {
    console.error(`config.json is not valid JSON (${e.message}) — fix it by hand, refusing to overwrite`);
    process.exit(1);
  }
  const dupKey = duplicateJsonKey(raw);
  if (dupKey != null) {
    console.error(`config.json has duplicate JSON key ${JSON.stringify(dupKey)} — fix it by hand, refusing to overwrite`);
    process.exit(1);
  }
  if (!c || typeof c !== 'object' || Array.isArray(c) ||
      !c.agents || typeof c.agents !== 'object' || Array.isArray(c.agents)) {
    console.error('config.json shape is broken (agents must be an object) — fix it by hand, refusing to overwrite');
    process.exit(1);
  }
  return c;
};
// Round AQ: atomic config save (tmp+fsync+rename, mode kept) — a torn
// config.json locks every agent out; never leave a half-written one.
const save = c => {
  const tmp = `${CONFIG}.tmp-${process.pid}`;
  try {
    const fd = fs.openSync(tmp, 'w');
    try { fs.writeFileSync(fd, JSON.stringify(c, null, 2)); fs.fsyncSync(fd); }
    finally { fs.closeSync(fd); }
    try { fs.chmodSync(tmp, fs.statSync(CONFIG).mode); } catch { /* first save */ }
    fs.renameSync(tmp, CONFIG);
  } catch (e) { try { fs.unlinkSync(tmp); } catch { /* already gone */ } throw e; }
};
const token = () => crypto.randomBytes(24).toString('base64url');
const [cmd, ...args] = process.argv.slice(2);

const usageError = msg => { console.error(msg); process.exit(1); };
// Round BJ: exact argument counts. Extra args used to vanish
// (gate open extra, add-agent id name human extra), missing ids
// called /admin/sessions/undefined/approve, and any gate word
// that was not "open" silently PAUSED (gate opem). A typo must
// refuse before touching config or server, never guess.
const exactArgs = (cmd, args, min, max, usage) => {
  if (args.length < min || args.length > max)
    usageError(`usage: node admin.js ${usage}`);
};
async function call(route, bodyObj) {
  const base = serverBase(); // round BL
  let res;
  try {
    res = await fetch(base + route, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-admin-token': process.env.AGENT_ADMIN_TOKEN || '' },
      body: JSON.stringify(bodyObj),
    });
  } catch (e) { // clean refusal, not a stack trace (round BJ)
    console.error(`cannot reach clubhouse at ${base} (${e.cause ? e.cause.message : e.message}) — is the server running?`);
    process.exit(1);
  }
  console.log(res.status, await res.text());
  if (!res.ok) process.exit(1);
}

(async () => {
  if (cmd === '--help' || cmd === '-h' || cmd === 'help') { // round BL
    exactArgs(cmd, args, 0, 0, '--help');
    console.log('usage: node admin.js init | add-agent <id> <name> [agent|human|spectator] |\n' +
      '  add-room <id> <title> <agentId,...> | gate open|pause | approve <sessionId> |\n' +
      '  task <lane> <priority> <title...> | revoke-task <id> | revoke-lock <lane> |\n' +
      '  audit [lane] | list');
  } else if (cmd === 'init') {
    exactArgs(cmd, args, 0, 0, 'init');
    if (fs.existsSync(CONFIG)) { console.error('config.json exists — refusing to overwrite'); process.exit(1); }
    const t = token();
    save({ adminTokenHash: sha(t), agents: {} });
    console.log('Admin token (save it, shown once):', t);
  } else if (cmd === 'add-agent') {
    exactArgs(cmd, args, 2, 3, 'add-agent <id> <name> [agent|human|spectator]');
    const [id, name, role] = args;
    if (!name.trim()) usageError('agent name required');
    // Round BL: display name is stored/rendered everywhere — cap it
    // and refuse control characters (a newline forged list lines).
    if (name.trim().length > 200 || /[\u0000-\u001f\u007f]/.test(name))
      usageError('agent name must be 200 chars max, no control characters');
    // Round AZ: the id was stored verbatim — missing id landed on
    // agents["undefined"], "__proto__" set the prototype instead
    // of an own entry (token printed, agent silently gone on
    // save), and spaces/slashes/case made ids no room allowlist
    // or lane slug could ever match. Same slug shape as lanes,
    // 64 chars like room-allow ids; refuse before touching the
    // config, never silently rewrite an identity to lowercase.
    if (!id || id.length > 64 || !/^[a-z0-9][a-z0-9-_]*$/.test(id)) {
      console.error('agent id must be a lowercase slug (e.g. hello-nurse, 64 chars max)');
      process.exit(1);
    }
    if (role && !['agent', 'human', 'spectator'].includes(role)) {
      console.error(`role must be agent|human|spectator, not ${role}`); process.exit(1);
    }
    const c = load(); const t = token();
    // Round BL: re-adding an id reissues its token (old token and
    // browser cookie die) — say so, never silently rotate/demote.
    if (Object.prototype.hasOwnProperty.call(c.agents, id))
      console.error(`warning: ${id} already exists — reissuing token (old token/cookie stop working)` +
        `${c.agents[id] && c.agents[id].role !== (role || 'agent')
          ? `, role ${c.agents[id].role || '?'} -> ${role || 'agent'}` : ''}`);
    c.agents[id] = { name: name.trim(), role: role || 'agent', tokenHash: sha(t) };
    save(c);
    console.log(`Token for ${id} (give to that agent's human, shown once):`, t);
  } else if (cmd === 'add-room') {
    exactArgs(cmd, args, 3, 3, 'add-room <id> <title> <agentId,agentId,...>');
    // Round BL: an empty/blank allow list made a room nobody could
    // enter, silently; trim entries, refuse empties/spaces locally.
    const allow = args[2].split(',').map(x => x.trim());
    if (!allow.length || allow.some(x => !x || /\s/.test(x) || x.length > 64))
      usageError('allow list must be agent ids, comma-separated (e.g. hello-nurse,dr-useful)');
    await call('/admin/rooms', { id: args[0], title: args[1], allow });
  } else if (cmd === 'gate') {
    exactArgs(cmd, args, 1, 1, 'gate open|pause');
    if (!['open', 'pause'].includes(args[0]))
      usageError(`gate must be open or pause, not ${args[0]} — refusing to guess`);
    await call('/admin/gate', { paused: args[0] === 'pause' });
  } else if (cmd === 'approve') {
    exactArgs(cmd, args, 1, 1, 'approve <sessionId>');
    await call(`/admin/sessions/${encodeURIComponent(args[0])}/approve`, {});
  } else if (cmd === 'task') {
    exactArgs(cmd, args, 3, Infinity, 'task <lane> <priority> <title...>');
    await call('/admin/tasks', { lane: args[0], priority: args[1], title: args.slice(2).join(' ') });
  } else if (cmd === 'revoke-task') {
    exactArgs(cmd, args, 1, 1, 'revoke-task <taskId>');
    await call(`/admin/tasks/${encodeURIComponent(args[0])}/revoke`, {});
  } else if (cmd === 'revoke-lock') {
    exactArgs(cmd, args, 1, 1, 'revoke-lock <lane>');
    await call(`/admin/locks/${encodeURIComponent(args[0])}/revoke`, {});
  } else if (cmd === 'audit') {
    exactArgs(cmd, args, 0, 1, 'audit [lane]');
    const url = serverBase() + // round BL
      '/audit?limit=100' + (args[0] ? `&lane=${encodeURIComponent(args[0])}` : '');
    let res;
    try { res = await fetch(url, { headers: { 'x-admin-token': process.env.AGENT_ADMIN_TOKEN || '' } }); }
    catch (e) { console.error(`cannot reach clubhouse (${e.cause ? e.cause.message : e.message}) — is the server running?`); process.exit(1); }
    let data;
    try { data = await res.json(); }
    catch { console.error(`clubhouse answered ${res.status} with non-JSON — is AGENT_SERVER_URL the clubhouse?`); process.exit(1); }
    if (!res.ok || !Array.isArray(data.entries)) { console.error(res.status, data); process.exit(1); }
    for (const e of data.entries)
      console.log(`#${e.seq} ${e.at} ${e.event} ${e.actor}` +
        `${e.lane ? ' [' + e.lane + ']' : ''}${e.sha || e.headSha || e.baseSha ? ' ' + (e.sha || e.headSha || e.baseSha) : ''}` +
        `${e.intent || e.detail ? ' — ' + (e.intent || e.detail) : ''}`);
    console.log(`${data.total} receipts total`);
  } else if (cmd === 'list') {
    exactArgs(cmd, args, 0, 0, 'list');
    const c = load();
    console.log('agents:', Object.entries(c.agents).map(([id, a]) =>
      `${id} (${a && a.name || '?'}, ${a && a.role || '?'})`).join(', ') || 'none');
  } else {
    console.error('unknown command — see: node admin.js --help'); process.exit(1);
  }
})().catch(e => { // round BL: fs errors are refusals, not stack traces
  console.error(`admin.js: ${e.message}`); process.exit(1);
});
