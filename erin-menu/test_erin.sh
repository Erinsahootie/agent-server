#!/usr/bin/env bash
# Sandbox test for erin.sh: --list is valid JSON, every repo/action
# dry-runs cleanly and prints at least one well-formed command line,
# unknown repo/action fail, pull refuses a dirty tree.
set -u
cd "$(dirname "$0")"
export ERIN_WORKSPACE=/media/infektedpc/1TB/Workspace
export ERIN_GIST="$HOME/gist"
fail=0

bash -n erin.sh || { echo "FAIL: syntax"; exit 1; }

./erin.sh --list > /tmp/erin-list.json || { echo "FAIL: --list exit"; exit 1; }
python3 - <<'EOF' || fail=1
import json
d = json.load(open('/tmp/erin-list.json'))
assert d['workspace'].endswith('Workspace')
ids = [r['id'] for r in d['repos']]
assert len(ids) == 14, ids
for r in d['repos']:
    assert r['dir'] and r['label'] and r['actions'], r
    for a in r['actions']:
        assert a['invoke'] == f"erin.sh {r['id']} {a['name']}"
print(f"list ok: {len(ids)} repos, {sum(len(r['actions']) for r in d['repos'])} actions")
EOF

# every action dry-runs, echoes commands, exits 0
python3 - <<'EOF' > /tmp/erin-actions.txt
import json
d = json.load(open('/tmp/erin-list.json'))
for r in d['repos']:
    for a in r['actions']:
        print(r['id'], a['name'])
EOF
while read -r repo action; do
  out="$(./erin.sh "$repo" "$action" --dry-run 2>&1)" || { echo "FAIL: $repo $action dry-run exit"; fail=1; continue; }
  case "$out" in
    *"+ "*|*"# "*) ;;
    *) echo "FAIL: $repo $action printed no command: $out"; fail=1 ;;
  esac
  # no unexpanded script variables leaking (except intended ${RISKY_*})
  if echo "$out" | grep -q '\$WORKSPACE\|\$EXTRA\|\$GIST_DIR\|\$MUSL_BIN\|\$KERNEL_IMAGE'; then
    echo "FAIL: $repo $action leaks unexpanded var:"; echo "$out"; fail=1
  fi
done < /tmp/erin-actions.txt
echo "dry-run sweep done"

# spot-check the load-bearing commands
./erin.sh rustos boot-desktop --dry-run | grep -q -- '-m 2G' || { echo "FAIL: rustos boot-desktop not 2G"; fail=1; }
./erin.sh rustos boot-launcher --dry-run | grep -q -- '-m 512M' || { echo "FAIL: launcher not 512M"; fail=1; }
./erin.sh pluto run --dry-run | grep -q 'cargo run --release -p pluto-browser' || { echo "FAIL: pluto run"; fail=1; }
./erin.sh tok-ui runtime-riscv --dry-run | grep -q 'build-riscv.sh' || { echo "FAIL: runtime-riscv"; fail=1; }
./erin.sh tok-lang hello --dry-run | grep -q 'tok-lang/tokc.py' || { echo "FAIL: tokc full path"; fail=1; }

# unknown repo/action must fail loudly
./erin.sh nope build --dry-run 2>/dev/null && { echo "FAIL: unknown repo accepted"; fail=1; }
./erin.sh pluto nope --dry-run 2>/dev/null && { echo "FAIL: unknown action accepted"; fail=1; }

# pull refuses a dirty tree (temp workspace with a dirty git repo)
tmp="$(mktemp -d)"
mkdir -p "$tmp/pluto"
git -C "$tmp/pluto" init -q
git -C "$tmp/pluto" -c user.email=t@t -c user.name=t commit -q --allow-empty -m init
echo dirty > "$tmp/pluto/file.txt"
if ERIN_WORKSPACE="$tmp" ./erin.sh pluto pull 2>/dev/null; then
  echo "FAIL: dirty pull not refused"; fail=1
else
  echo "dirty-pull refusal ok"
fi
rm -rf "$tmp"

[ "$fail" -eq 0 ] && echo "ALL TESTS PASSED" || echo "TESTS FAILED"
exit "$fail"
