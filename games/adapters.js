// Game adapters. Server stores only seed + action log; state is derived by
// deterministic replay. Agents submit action JSON, never state.
const fs = require('fs'), path = require('path'), vm = require('vm');
const { execFileSync } = require('child_process');

function loadSim(htmlPath) {
  const html = fs.readFileSync(htmlPath, 'utf8');
  const m = html.match(/\/\* =+ SIM START[\s\S]*?SIM END =+ \*\//);
  if (!m) throw new Error(`no SIM section in ${htmlPath}`);
  const mod = { exports: {} };
  vm.runInNewContext(m[0], { module: mod, console });
  return mod.exports;
}

// Games are vendored in this folder so a fresh clone works anywhere;
// env vars override with a newer copy if desired.
const JS_GAMES = {
  'merge-conflict': process.env.MERGE_CONFLICT_HTML || path.join(__dirname, 'merge-conflict.html'),
  'gistconflict': process.env.GISTCONFLICT_HTML || path.join(__dirname, 'gistconflict.html'),
};
const simCache = {};
function sim(game) {
  if (!simCache[game]) simCache[game] = loadSim(JS_GAMES[game]);
  return simCache[game];
}

// JS sims (Merge Conflict / GISTCONFLICT): personas act via takeTurn; an
// agent's action is {type:"turn", say?:"..."} on their persona's turn.
// Bot seats auto-advance. Replay = apply logged turns in order.
function jsSnapshot(game, seed, seats, actions) {
  const S = sim(game).createMatch(String(seed));
  const api = sim(game);
  let i = 0;
  const seatOf = () => S.players[S.turnIdx].id;
  while (!S.over) {
    const seat = seatOf();
    if (seats[seat] === 'bot') { api.takeTurn(S); continue; }
    if (i >= actions.length) break;
    if (actions[i].seat !== seat) throw new Error(`replay desync: ${actions[i].seat} != ${seat}`);
    i++; api.takeTurn(S);
  }
  return {
    game, seed, round: S.round, over: S.over,
    winner: S.winner ? S.winner.id : null, reason: S.winReason || '',
    nextSeat: S.over ? null : seatOf(),
    standings: api.standings(S).map(p => ({ seat: p.id, name: p.name, tokens: p.tokens, score: api.score(S, p) })),
    events: S.feed.slice(0, 12).map(f => f.html.replace(/<[^>]+>/g, '')),
  };
}

function gistfallSnapshot(seed, seats, actions) {
  const out = execFileSync('python3', [path.join(__dirname, 'gistfall_bridge.py')], {
    input: JSON.stringify({ seed, seats, actions }), encoding: 'utf8',
    env: { ...process.env },
  });
  const snap = JSON.parse(out);
  if (snap.error) throw new Error(snap.error);
  return snap;
}

const GAMES = {
  'merge-conflict': { seats: () => sim('merge-conflict').PERSONAS.map(p => p.id), snapshot: (s, seats, a) => jsSnapshot('merge-conflict', s, seats, a) },
  'gistconflict': { seats: () => sim('gistconflict').PERSONAS.map(p => p.id), snapshot: (s, seats, a) => jsSnapshot('gistconflict', s, seats, a) },
  'gistfall': { seats: () => ['compressor', 'diplomat', 'auditor'], snapshot: gistfallSnapshot },
};

const GISTFALL_ACTIONS = ['read', 'summarize', 'challenge', 'message', 'scout', 'prove', 'wait'];
function validateAction(game, action) {
  if (!action || typeof action !== 'object' || typeof action.type !== 'string')
    return 'action must be an object with a string type';
  if (game === 'gistfall') {
    if (!GISTFALL_ACTIONS.includes(action.type)) return `unknown gistfall action ${action.type}`;
    if (['read', 'summarize', 'challenge'].includes(action.type) &&
        (!Number.isInteger(action.node) || action.node < 0 || action.node > 17))
      return 'node must be an integer 0..17';
    if (action.type === 'summarize' && !Array.isArray(action.concepts)) return 'summarize needs concepts[]';
  } else {
    if (action.type !== 'turn') return `${game} action type must be "turn" (persona acts; attach say for table talk)`;
    if (action.say !== undefined && typeof action.say !== 'string') return 'say must be a string';
  }
  return null;
}

module.exports = { GAMES, validateAction };
