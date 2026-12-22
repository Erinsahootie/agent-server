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
// Round BB (2026-12-22): the action log is durable and replayed
// verbatim, but only `type` (and gistfall node/concepts presence)
// was checked — extra fields were stored as-is. A deeply nested
// extra field poisoned save()/replay stringify like the round-AY
// relay, except durably; concepts:[{}] / text:123 crashed the
// gistfall bridge with an uncaught TypeError AFTER the action was
// recorded, so every later snapshot/replay threw too; and
// words:-1000000 made summarize's charge negative, minting
// tokens. Actions are a fixed shape per game (PROTOCOL): refuse
// unknown fields and ill-typed/out-of-range values with 400
// before anything is recorded, so a refused action consumes no
// turn and the stored log only ever holds replayable actions.
const ACTION_FIELDS = {
  gistfall: ['type', 'node', 'concepts', 'words', 'to', 'text', 'concept', 'say'],
  turn: ['type', 'say'],
};
const GISTFALL_SEATS = ['compressor', 'diplomat', 'auditor'];
function validateAction(game, action) {
  if (!action || typeof action !== 'object' || Array.isArray(action) ||
      typeof action.type !== 'string')
    return 'action must be an object with a string type';
  const fields = game === 'gistfall' ? ACTION_FIELDS.gistfall : ACTION_FIELDS.turn;
  for (const k of Object.keys(action))
    if (!fields.includes(k)) return `unknown action field ${k} (${game} takes ${fields.join('/')})`;
  if (action.say !== undefined && typeof action.say !== 'string')
    return 'say must be a string';
  if (game === 'gistfall') {
    if (!GISTFALL_ACTIONS.includes(action.type)) return `unknown gistfall action ${action.type}`;
    if (action.node !== undefined &&
        (!Number.isInteger(action.node) || action.node < 0 || action.node > 17))
      return 'node must be an integer 0..17';
    if (['read', 'summarize', 'challenge'].includes(action.type) && action.node === undefined)
      return 'node must be an integer 0..17';
    if (action.type === 'summarize' && !Array.isArray(action.concepts))
      return 'summarize needs concepts[]';
    if (action.concepts !== undefined &&
        (!Array.isArray(action.concepts) || action.concepts.length > 32 ||
         action.concepts.some(c => typeof c !== 'string' || c.length > 64)))
      return 'concepts must be at most 32 strings of 64 chars max';
    if (action.words !== undefined &&
        (!Number.isInteger(action.words) || action.words < 1 || action.words > 10000))
      return 'words must be an integer 1..10000';
    if (action.to !== undefined && !GISTFALL_SEATS.includes(action.to))
      return `to must be one of ${GISTFALL_SEATS.join('/')}`;
    if (action.type === 'message' && action.to === undefined)
      return `message needs to (one of ${GISTFALL_SEATS.join('/')})`;
    if (action.text !== undefined &&
        (typeof action.text !== 'string' || action.text.length > 10000))
      return 'text must be a string of 10000 chars max';
    if (action.concept !== undefined &&
        (typeof action.concept !== 'string' || action.concept.length > 64))
      return 'concept must be a string of 64 chars max';
  } else {
    if (action.type !== 'turn') return `${game} action type must be "turn" (persona acts; attach say for table talk)`;
  }
  return null;
}

module.exports = { GAMES, validateAction };
