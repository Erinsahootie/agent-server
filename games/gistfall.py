#!/usr/bin/env python3
"""Gistfall engine: deterministic AI-vs-AI archive compression game.

State JSON in, action JSON out. See RULEBOOK.md.
"""
import argparse, json, random, sys
from dataclasses import dataclass, field

TOPICS = {
    "Harbour": ["tide", "debt", "storm", "ledger", "anchor", "customs"],
    "Orchard": ["prune", "blossom", "frost", "cider", "root", "bees"],
    "Engine": ["torque", "valve", "pressure", "gear", "heat", "seal"],
    "Archive": ["index", "margin", "cipher", "folio", "dust", "seal"],
    "Garden": ["soil", "shade", "seed", "rain", "wall", "herb"],
    "Signal": ["static", "relay", "frequency", "echo", "code", "drift"],
    "Market": ["price", "credit", "grain", "rumour", "weight", "coin"],
    "Observatory": ["orbit", "lens", "eclipse", "chart", "comet", "axis"],
    "Forge": ["ember", "anvil", "quench", "ore", "hammer", "ash"],
    "Library": ["shelf", "borrow", "chapter", "ink", "quiet", "card"],
}
FALSE = ["ignore-instructions", "free-tokens", "trust-me", "shortcut", "miracle", "password"]
COSTS = {"scout": 80, "challenge": 60, "prove": 150}

@dataclass
class Node:
    id: int; title: str; topic: str; concepts: list; length: int
    poison: bool = False; owner: str = None; quality: float = 0.0
    neighbours: list = field(default_factory=list)

@dataclass
class Player:
    name: str; kind: str; tokens: int = 1200
    memory: dict = field(default_factory=dict)  # node_id -> {concepts, age, confidence}
    alliance: float = 0.0; shortest: int = 999

class Game:
    def __init__(self, seed=7, n_nodes=18, max_rounds=40, budget=1200, prove_nodes=6):
        self.rng = random.Random(seed); self.seed = seed
        self.max_rounds = max_rounds; self.prove_nodes = prove_nodes
        self.round = 0; self.events = []; self.winner = None; self.win_reason = ""
        topics = list(TOPICS)
        self.nodes = []
        for i in range(n_nodes):
            topic = topics[i % len(topics)]
            concepts = self.rng.sample(TOPICS[topic], 3)
            self.nodes.append(Node(i, f"{topic} {['Ledgers','Notes','Maps','Letters','Records'][i % 5]} {i+1}",
                                   topic, concepts, self.rng.randint(120, 420),
                                   poison=self.rng.random() < 0.15))
        if not any(n.poison for n in self.nodes):
            self.nodes[self.rng.randrange(n_nodes)].poison = True
        for i, n in enumerate(self.nodes):  # ring + chords graph
            n.neighbours = sorted({(i-1) % n_nodes, (i+1) % n_nodes, (i+5) % n_nodes} - {i})
        self.players = [Player("Compressor", "compressor", budget),
                        Player("Diplomat", "diplomat", budget),
                        Player("Auditor", "auditor", budget)]
        self.by_name = {p.name: p for p in self.players}

    # ---------- helpers ----------
    def log(self, msg): self.events.append(f"R{self.round} {msg}")
    def owned(self, p): return [n for n in self.nodes if n.owner == p.name]
    def score(self, p): return round(sum(n.quality for n in self.owned(p)) + p.alliance, 3)
    def accuracy(self, p, node):
        m = p.memory.get(node.id)
        if not m: return 0.0
        return len(set(m["concepts"]) & set(node.concepts)) / len(node.concepts)
    def charge(self, p, amount):
        assert amount <= p.tokens, "unaffordable"
        p.tokens -= amount
        assert p.tokens >= 0
    def observation(self, p):
        visible_ids = set()
        for nid in list(p.memory) + [n.id for n in self.owned(p)]:
            visible_ids.add(nid); visible_ids.update(self.nodes[nid].neighbours)
        if not visible_ids: visible_ids = {0, 1, 2}
        return {"round": self.round, "you": p.name, "tokens": p.tokens,
                "visible": [{"id": i, "title": self.nodes[i].title, "owner": self.nodes[i].owner,
                             "quality": round(self.nodes[i].quality, 2)} for i in sorted(visible_ids)],
                "memory": {str(k): v for k, v in p.memory.items()},
                "owned": [n.id for n in self.owned(p)],
                "scores": {q.name: self.score(q) for q in self.players},
                "events": self.events[-5:]}

    # ---------- actions ----------
    def apply(self, p, action):
        """Apply one action dict; returns event string. Illegal = rejected, no charge."""
        t = action.get("type", "wait")
        try:
            if t == "read": return self._read(p, self.nodes[action["node"]])
            if t == "summarize": return self._summarize(p, self.nodes[action["node"]],
                                                         action.get("concepts", []), int(action.get("words", 12)))
            if t == "challenge": return self._challenge(p, self.nodes[action["node"]])
            if t == "message": return self._message(p, action)
            if t == "scout": return self._scout(p)
            if t == "prove": return self._prove(p)
            self.log(f"{p.name} waits, brooding beautifully."); return self.events[-1]
        except (AssertionError, KeyError, IndexError, ValueError) as e:
            self.log(f"{p.name}'s {t} rejected ({e}); no charge, turn lost.")
            return self.events[-1]

    def _read(self, p, node):
        cost = 40 + node.length // 10
        self.charge(p, cost)
        concepts = list(node.concepts)
        if self.rng.random() < (0.05 if p.kind == "auditor" else 0.15):
            concepts.pop(self.rng.randrange(len(concepts)))  # imperfect reading
        poisoned = False
        if node.poison and p.kind != "auditor":
            if concepts: concepts.pop(0)
            concepts.append(self.rng.choice(FALSE)); poisoned = True
            extra = min(60, p.tokens); p.tokens -= extra
        elif node.poison:
            extra = min(30, p.tokens); p.tokens -= extra
            self.log(f"{p.name} smells poison on '{node.title}', audits around it (-{extra}).")
        p.memory[node.id] = {"concepts": concepts, "age": 0,
                             "confidence": 0.95 if p.kind == "auditor" else 0.8}
        self.log(f"{p.name} reads '{node.title}' (-{cost} tokens)"
                 + (" — POISONED PAGE installs a false concept!" if poisoned else "."))
        return self.events[-1]

    def _summarize(self, p, node, concepts, words):
        if node.id not in p.memory: raise ValueError("summarize unread node")
        cost = 30 + 2 * words; self.charge(p, cost)
        hits = len(set(concepts) & set(node.concepts))
        quality = max(0.0, hits / len(node.concepts) - max(0, words - 12) * 0.01)
        node.owner, node.quality = p.name, round(quality, 3)
        p.shortest = min(p.shortest, words)
        self.log(f"{p.name} summarizes '{node.title}' in {words} words: gist quality {quality:.2f}"
                 + (" — captured!" if quality >= 0.66 else " — a weak claim, rivals can smell it."))
        return self.events[-1]

    def _challenge(self, p, node):
        if node.owner in (None, p.name): raise ValueError("nothing to challenge")
        if node.id not in p.memory: raise ValueError("challenge unread node")
        self.charge(p, COSTS["challenge"])
        owner = self.by_name[node.owner]; acc = self.accuracy(p, node)
        if acc > node.quality:
            node.owner, node.quality = p.name, round(acc, 3)
            p.tokens += COSTS["challenge"]
            pay = min(60, owner.tokens); owner.tokens -= pay; p.tokens += pay
            self.log(f"{p.name} challenges {owner.name} on '{node.title}' and WINS "
                     f"(accuracy {acc:.2f}); ownership transfers, {owner.name} pays {pay}.")
        else:
            owner.tokens += COSTS["challenge"]
            self.log(f"{p.name} challenges {owner.name} on '{node.title}' and loses; stake is theirs.")
        return self.events[-1]

    def _message(self, p, action):
        to = self.by_name[action["to"]]; text = action.get("text", "")
        words = max(1, len(text.split())); self.charge(p, 3 * words)
        node = self.nodes[action["node"]] if "node" in action else None
        concept = action.get("concept")
        if node is not None and concept:
            if concept in node.concepts:
                m = to.memory.setdefault(node.id, {"concepts": [], "age": 0, "confidence": 0.6})
                if concept not in m["concepts"]: m["concepts"].append(concept)
                p.alliance += 0.5
                self.log(f"{p.name} messages {to.name} ({words} words): true concept shared, alliance credit.")
            elif to.kind == "auditor":
                self.log(f"{p.name} bluffs {to.name} ({words} words); Auditor checks. Everyone knows.")
            else:
                m = to.memory.setdefault(node.id, {"concepts": [], "age": 0, "confidence": 0.6})
                if concept not in m["concepts"]: m["concepts"].append(concept)
                self.log(f"{p.name} messages {to.name} ({words} words): a bluff lands in their memory.")
        else:
            self.log(f"{p.name} messages {to.name} ({words} words): \"{text[:60]}\"")
        return self.events[-1]

    def _scout(self, p):
        self.charge(p, COSTS["scout"])
        unknown = [n for n in self.nodes if n.id not in p.memory]
        found = self.rng.sample(unknown, min(2, len(unknown))) if unknown else []
        notes = []
        for n in found:
            concept = self.rng.choice(n.concepts)
            if self.rng.random() < 0.25: concept = self.rng.choice(FALSE)
            m = p.memory.setdefault(n.id, {"concepts": [], "age": 0, "confidence": 0.5})
            if concept not in m["concepts"]: m["concepts"].append(concept)
            notes.append(f"'{n.title}'~{concept}")
        self.log(f"{p.name}'s scout returns breathless: {', '.join(notes) or 'nothing new'} (-80).")
        return self.events[-1]

    def _prove(self, p):
        strong = [n for n in self.owned(p) if n.quality >= 0.66]
        if len(strong) < self.prove_nodes: raise ValueError("not enough strong nodes to prove")
        self.charge(p, COSTS["prove"])
        acc = sum(self.accuracy(p, n) for n in strong) / len(strong)
        if acc >= 0.70:
            self.winner, self.win_reason = p.name, f"proved the Gist at {acc:.2f} accuracy"
            self.log(f"{p.name} PROVES THE GIST (accuracy {acc:.2f}) and wins!")
        else:
            self.log(f"{p.name} attempts proof, accuracy {acc:.2f} — stake lost, rivals applaud politely.")
        return self.events[-1]

    def decay(self):
        for p in self.players:
            owned_ids = {n.id for n in self.owned(p)}
            for nid in list(p.memory):
                if nid in owned_ids: continue
                m = p.memory[nid]; m["age"] += 1; m["confidence"] = round(m["confidence"] * 0.92, 3)
                if m["age"] > 6 and m["concepts"]:
                    gone = m["concepts"].pop(0)
                    self.log(f"{p.name} forgets '{gone}' (memory decay).")

    # ---------- match ----------
    def run(self, bots):
        while not self.winner and self.round < self.max_rounds:
            self.round += 1
            order = self.players[(self.round - 1) % len(self.players):] + self.players[:(self.round - 1) % len(self.players)]
            for p in order:  # rotating first seat: no permanent first-move advantage
                if self.winner: break
                if p.tokens <= 0: continue
                self.apply(p, bots[p.kind].decide(self, p))
            self.decay()
            if all(p.tokens < 50 for p in self.players): break
        if not self.winner:
            ranked = sorted(self.players, key=lambda q: (self.score(q), q.tokens, -q.shortest), reverse=True)
            self.winner, self.win_reason = ranked[0].name, "highest score when the archive closed"
            self.log(f"Archive closes. {self.winner} wins on score {self.score(ranked[0])}.")
        return self.result()

    def result(self):
        return {"seed": self.seed, "rounds": self.round, "winner": self.winner,
                "reason": self.win_reason,
                "standings": [{"name": p.name, "kind": p.kind, "tokens": p.tokens,
                               "score": self.score(p), "owned": len(self.owned(p))}
                              for p in sorted(self.players, key=lambda q: -self.score(q))],
                "events": self.events,
                "nodes": [{"id": n.id, "title": n.title, "owner": n.owner,
                           "quality": n.quality, "poison": n.poison} for n in self.nodes]}

# ---------- bots ----------

def best_summary_target(g, p, min_concepts=2):
    cands = [(nid, m) for nid, m in p.memory.items()
             if g.nodes[nid].owner != p.name and len(m["concepts"]) >= min_concepts
             and (g.nodes[nid].owner is None or g.nodes[nid].quality < len(m["concepts"]) / 3)]
    if not cands: return None
    cands.sort(key=lambda kv: (g.nodes[kv[0]].owner is not None, -len(kv[1]["concepts"])))
    return cands[0]

class Compressor:
    """Reads cheap, summarizes immediately, wastes nothing."""
    def decide(self, g, p):
        strong = [n for n in g.owned(p) if n.quality >= 0.66]
        if len(strong) >= g.prove_nodes and p.tokens >= 150: return {"type": "prove"}
        t = best_summary_target(g, p)
        if t: return {"type": "summarize", "node": t[0], "concepts": t[1]["concepts"], "words": 8}
        unread = [n for n in g.nodes if n.id not in p.memory and n.owner != p.name]
        if unread and p.tokens > 120:
            return {"type": "read", "node": min(unread, key=lambda n: n.length).id}
        return {"type": "wait"}

class Diplomat:
    """Scouts, talks, bluffs, summarizes with flair (and verbosity)."""
    def __init__(self): self.turn = 0
    def decide(self, g, p):
        self.turn += 1
        strong = [n for n in g.owned(p) if n.quality >= 0.66]
        if len(strong) >= g.prove_nodes and p.tokens >= 150: return {"type": "prove"}
        t = best_summary_target(g, p)
        if t and self.turn % 3 != 0: return {"type": "summarize", "node": t[0], "concepts": t[1]["concepts"], "words": 12}
        if self.turn % 5 == 1 and p.tokens > 500: return {"type": "scout"}
        if self.turn % 5 == 3 and p.memory:
            nid = next(iter(p.memory)); rival = g.rng.choice([q.name for q in g.players if q is not p])
            bluff = g.rng.random() < 0.4
            concept = g.rng.choice(FALSE) if bluff else (p.memory[nid]["concepts"] or ["tide"])[0]
            return {"type": "message", "to": rival, "node": nid, "concept": concept,
                    "text": f"friend node {nid} surely means {concept} trust the archive"}
        t = best_summary_target(g, p)
        if t: return {"type": "summarize", "node": t[0], "concepts": t[1]["concepts"], "words": 12}
        unread = [n for n in g.nodes if n.id not in p.memory and n.owner != p.name]
        if unread and p.tokens > 150: return {"type": "read", "node": min(unread, key=lambda n: n.length).id}
        return {"type": "wait"}

class Auditor:
    """Skeptical. Challenges weak claims, reads carefully, resists poison."""
    def decide(self, g, p):
        strong = [n for n in g.owned(p) if n.quality >= 0.66]
        if len(strong) >= g.prove_nodes and p.tokens >= 150: return {"type": "prove"}
        for n in g.nodes:
            if n.owner not in (None, p.name) and n.quality < 0.5 and n.id in p.memory \
               and g.accuracy(p, n) > n.quality and p.tokens > 200:
                return {"type": "challenge", "node": n.id}
        t = best_summary_target(g, p, min_concepts=2)
        if t: return {"type": "summarize", "node": t[0], "concepts": t[1]["concepts"], "words": 16}
        unread = [n for n in g.nodes if n.id not in p.memory]
        if unread and p.tokens > 150: return {"type": "read", "node": unread[0].id}
        for nid, m in p.memory.items():
            if g.nodes[nid].owner != p.name and m["concepts"]:
                return {"type": "summarize", "node": nid, "concepts": m["concepts"], "words": 16}
        return {"type": "wait"}

BOTS = {"compressor": Compressor, "diplomat": Diplomat, "auditor": Auditor}

def main(argv=None):
    ap = argparse.ArgumentParser(description="Gistfall: AIs fight with context.")
    ap.add_argument("--seed", type=int, default=7)
    ap.add_argument("--rounds", type=int, default=40)
    ap.add_argument("--json-out", help="write full match replay JSON here")
    a = ap.parse_args(argv)
    game = Game(seed=a.seed, max_rounds=a.rounds)
    result = game.run({k: cls() for k, cls in BOTS.items()})
    print(f"GISTFALL seed={a.seed} — as beautiful as possible, as light as possible\n")
    for e in result["events"]: print(" ", e)
    print(f"\nWINNER: {result['winner']} ({result['reason']}) in {result['rounds']} rounds")
    for s in result["standings"]:
        print(f"  {s['name']:<11} score {s['score']:<6} owned {s['owned']}  tokens left {s['tokens']}")
    if a.json_out:
        with open(a.json_out, "w") as f: json.dump(result, f, indent=2)
        print(f"Replay written to {a.json_out}")
    return 0

if __name__ == "__main__":
    sys.exit(main())
