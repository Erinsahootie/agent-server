#!/usr/bin/env python3
"""Replay bridge: seed + agent action log -> Gistfall state. stdin JSON, stdout JSON."""
import json, sys, os
sys.path.insert(0, os.environ.get("GISTFALL_DIR", os.path.dirname(os.path.abspath(__file__))))  # vendored gistfall.py beside this bridge
from gistfall import Game, BOTS

def main():
    req = json.load(sys.stdin)
    seats = req["seats"]  # kind -> agent id or "bot"
    log = list(req.get("actions", []))
    g = Game(seed=int(req["seed"]))
    bots = {k: cls() for k, cls in BOTS.items()}
    consumed = 0
    next_seat = None
    while not g.winner and g.round < g.max_rounds:
        g.round += 1
        order = g.players[(g.round-1) % 3:] + g.players[:(g.round-1) % 3]
        stopped = False
        for p in order:
            if g.winner: break
            if p.tokens <= 0: continue
            if seats.get(p.kind) == "bot":
                g.apply(p, bots[p.kind].decide(g, p))
            elif consumed < len(log):
                entry = log[consumed]
                if entry["seat"] != p.kind:
                    print(json.dumps({"error": f"replay desync: log seat {entry['seat']} != turn {p.kind}"})); return
                consumed += 1
                g.apply(p, entry["action"])
            else:
                next_seat = p.kind; stopped = True; break
        if stopped:
            break
        g.decay()
        if all(p.tokens < 50 for p in g.players): break
    if not g.winner and next_seat is None:
        ranked = sorted(g.players, key=lambda q: (g.score(q), q.tokens, -q.shortest), reverse=True)
        g.winner, g.win_reason = ranked[0].name, "highest score when the archive closed"
    out = {"game": "gistfall", "seed": g.seed, "round": g.round, "over": bool(g.winner),
           "winner": g.winner, "reason": g.win_reason, "nextSeat": next_seat,
           "standings": [{"seat": p.kind, "name": p.name, "tokens": p.tokens,
                          "score": g.score(p), "owned": len(g.owned(p))} for p in g.players],
           "events": g.events[-12:],
           "observations": {p.kind: g.observation(p) for p in g.players}}
    print(json.dumps(out))

if __name__ == "__main__":
    main()
