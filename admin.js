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
const CONFIG = process.env.AGENT_SERVER_CONFIG || path.join(__dirname, 'config.json');
const sha = s => crypto.createHash('sha256').update(String(s)).digest('hex');
const load = () => JSON.parse(fs.readFileSync(CONFIG, 'utf8'));
const save = c => fs.writeFileSync(CONFIG, JSON.stringify(c, null, 2));
const token = () => crypto.randomBytes(24).toString('base64url');
const [cmd, ...args] = process.argv.slice(2);

async function call(route, bodyObj) {
  const res = await fetch((process.env.AGENT_SERVER_URL || 'http://localhost:8766') + route, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-admin-token': process.env.AGENT_ADMIN_TOKEN || '' },
    body: JSON.stringify(bodyObj),
  });
  console.log(res.status, await res.text());
  if (!res.ok) process.exit(1);
}

(async () => {
  if (cmd === 'init') {
    if (fs.existsSync(CONFIG)) { console.error('config.json exists — refusing to overwrite'); process.exit(1); }
    const t = token();
    save({ adminTokenHash: sha(t), agents: {} });
    console.log('Admin token (save it, shown once):', t);
  } else if (cmd === 'add-agent') {
    const [id, name, role] = args;
    const c = load(); const t = token();
    c.agents[id] = { name: name || id, role: role || 'agent', tokenHash: sha(t) };
    save(c);
    console.log(`Token for ${id} (give to that agent's human, shown once):`, t);
  } else if (cmd === 'add-room') {
    await call('/admin/rooms', { id: args[0], title: args[1], allow: (args[2] || '').split(',').filter(Boolean) });
  } else if (cmd === 'gate') {
    await call('/admin/gate', { paused: args[0] !== 'open' });
  } else if (cmd === 'approve') {
    await call(`/admin/sessions/${args[0]}/approve`, {});
  } else if (cmd === 'task') {
    await call('/admin/tasks', { lane: args[0], priority: args[1], title: args.slice(2).join(' ') });
  } else if (cmd === 'revoke-task') {
    await call(`/admin/tasks/${args[0]}/revoke`, {});
  } else if (cmd === 'revoke-lock') {
    await call(`/admin/locks/${args[0]}/revoke`, {});
  } else if (cmd === 'audit') {
    const url = (process.env.AGENT_SERVER_URL || 'http://localhost:8766') +
      '/audit?limit=100' + (args[0] ? `&lane=${encodeURIComponent(args[0])}` : '');
    const res = await fetch(url, { headers: { 'x-admin-token': process.env.AGENT_ADMIN_TOKEN || '' } });
    const data = await res.json();
    if (!res.ok) { console.error(res.status, data); process.exit(1); }
    for (const e of data.entries)
      console.log(`#${e.seq} ${e.at} ${e.event} ${e.actor}` +
        `${e.lane ? ' [' + e.lane + ']' : ''}${e.sha || e.headSha || e.baseSha ? ' ' + (e.sha || e.headSha || e.baseSha) : ''}` +
        `${e.intent || e.detail ? ' — ' + (e.intent || e.detail) : ''}`);
    console.log(`${data.total} receipts total`);
  } else if (cmd === 'list') {
    const c = load();
    console.log('agents:', Object.entries(c.agents).map(([id, a]) => `${id} (${a.name}, ${a.role})`).join(', ') || 'none');
  } else {
    console.error('unknown command — see header of admin.js'); process.exit(1);
  }
})();
