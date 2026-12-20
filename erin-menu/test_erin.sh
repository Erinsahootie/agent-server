#!/usr/bin/env bash
# Sandbox test for erin.sh: --list is valid JSON, every repo/action
# dry-runs cleanly and prints at least one well-formed command line,
# unknown repo/action fail, pull refuses a dirty tree.
set -u
cd "$(dirname "$0")"
export ERIN_WORKSPACE=/media/infektedpc/1TB/Workspace
export ERIN_GIST="/media/infektedpc/1TB/Workspace/gist-browser"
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

# gist default (no ERIN_GIST) is the Workspace checkout, not ~/gist
# (~/gist on the box is not a git checkout and never pulled)
env -u ERIN_GIST ./erin.sh --list | grep -q 'Workspace/gist-browser' \
  || { echo "FAIL: gist default dir is not Workspace/gist-browser"; fail=1; }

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

# pull dirty-check: untracked build output never blocks, real changes do
tmp="$(mktemp -d)"
git init -q --bare "$tmp/remote.git"
git clone -q "$tmp/remote.git" "$tmp/pluto" 2>/dev/null
git -C "$tmp/pluto" -c user.email=t@t -c user.name=t commit -q --allow-empty -m init
git -C "$tmp/pluto" push -q -u origin HEAD 2>/dev/null

# only target/ untracked (root + nested) -> pull succeeds
mkdir -p "$tmp/pluto/target/debug" "$tmp/pluto/crates/x/target"
echo bin > "$tmp/pluto/target/debug/app"
echo bin > "$tmp/pluto/crates/x/target/lib.rlib"
if ERIN_WORKSPACE="$tmp" ./erin.sh pluto pull >/dev/null 2>&1; then
  echo "target-only pull ok"
else
  echo "FAIL: target/-only tree blocked pull"; fail=1
fi

# .bak-box backups (file + dir contents) and built runtime binary
# untracked -> pull succeeds (rustos/tok-ui pull-all blockers 2026-12-19)
mkdir -p "$tmp/pluto/rust-init/initramfs.bak-box" "$tmp/pluto/runtime" \
  "$tmp/pluto/builds" "$tmp/pluto/crates/y/builds"
echo bak > "$tmp/pluto/rust-init/initramfs.cpio.bak-box"
echo bak > "$tmp/pluto/rust-init/initramfs.bak-box/rootfs.cpio"
echo bin > "$tmp/pluto/runtime/tok-ui-runtime"
# builds/ (plural) untracked -> pull succeeds (rustv built kernel
# builds/rustv-fresh-kernel-m8 blocked pull-all 2026-12-19)
echo kernel > "$tmp/pluto/builds/rustv-fresh-kernel-m8"
echo kernel > "$tmp/pluto/crates/y/builds/kernel"
if ERIN_WORKSPACE="$tmp" ./erin.sh pluto pull >/dev/null 2>&1; then
  echo "bak-box + runtime-binary + builds pull ok"
else
  echo "FAIL: .bak-box/runtime-binary/builds tree blocked pull"; fail=1
fi

# modified tracked file still refused, and refusal lists only blockers
echo tracked > "$tmp/pluto/file.txt"
git -C "$tmp/pluto" add file.txt
git -C "$tmp/pluto" -c user.email=t@t -c user.name=t commit -q -m add
echo changed >> "$tmp/pluto/file.txt"
echo png > "$tmp/pluto/icon.png"
out="$(ERIN_WORKSPACE="$tmp" ./erin.sh pluto pull 2>&1)" && { echo "FAIL: dirty pull not refused"; fail=1; }
case "$out" in
  *"file.txt"*"icon.png"*) echo "dirty-pull refusal ok" ;;
  *) echo "FAIL: refusal missing blockers: $out"; fail=1 ;;
esac
case "$out" in
  *"target/"*) echo "FAIL: refusal lists ignored target/: $out"; fail=1 ;;
esac
case "$out" in
  *"bak-box"*|*"tok-ui-runtime"*|*"builds/"*) echo "FAIL: refusal lists ignored junk: $out"; fail=1 ;;
esac

# narrowness: a *-runtime nested deeper than runtime/ still blocks
git -C "$tmp/pluto" checkout -q -- file.txt
rm "$tmp/pluto/icon.png"
mkdir -p "$tmp/pluto/runtime/sub"
echo bin > "$tmp/pluto/runtime/sub/deep-runtime"
out="$(ERIN_WORKSPACE="$tmp" ./erin.sh pluto pull 2>&1)" && { echo "FAIL: nested runtime binary not refused"; fail=1; }
case "$out" in
  *"deep-runtime"*) echo "nested-runtime refusal ok" ;;
  *) echo "FAIL: refusal missing deep-runtime: $out"; fail=1 ;;
esac
# regression: huge target/ must not hang the dirty check (pluto
# pull-all hang 2026-12-19: -uall enumerated every target file).
# 3000 junk files + a real untracked source -> refused fast, and the
# refusal lists only the source file.
rm "$tmp/pluto/runtime/sub/deep-runtime"
mkdir -p "$tmp/pluto/target/debug/deps"
i=0; while [ "$i" -lt 3000 ]; do echo x > "$tmp/pluto/target/debug/deps/f$i.o"; i=$((i+1)); done
echo src > "$tmp/pluto/new-source.rs"
start=$SECONDS
out="$(ERIN_WORKSPACE="$tmp" ./erin.sh pluto pull 2>&1)" && { echo "FAIL: dirty source under huge target not refused"; fail=1; }
elapsed=$((SECONDS-start))
case "$out" in
  *"new-source.rs"*) echo "huge-target refusal ok (${elapsed}s)" ;;
  *) echo "FAIL: refusal missing new-source.rs: $out"; fail=1 ;;
esac
case "$out" in
  *"target/"*) echo "FAIL: refusal lists target junk: $out"; fail=1 ;;
esac
[ "$elapsed" -lt 10 ] || { echo "FAIL: dirty check took ${elapsed}s with huge target/"; fail=1; }
rm "$tmp/pluto/new-source.rs"

# tracked file modified inside target/ still blocks (tracked pass has
# no artifact excludes)
echo keep > "$tmp/pluto/target/keep.txt"
git -C "$tmp/pluto" add -f target/keep.txt
git -C "$tmp/pluto" -c user.email=t@t -c user.name=t commit -q -m keep
echo changed >> "$tmp/pluto/target/keep.txt"
out="$(ERIN_WORKSPACE="$tmp" ./erin.sh pluto pull 2>&1)" && { echo "FAIL: tracked change in target/ not refused"; fail=1; }
case "$out" in
  *"target/keep.txt"*) echo "tracked-in-target refusal ok" ;;
  *) echo "FAIL: refusal missing target/keep.txt: $out"; fail=1 ;;
esac
# tracked file modified inside builds/ still blocks (tracked pass has
# no artifact excludes)
git -C "$tmp/pluto" checkout -q -- target/keep.txt
echo keep > "$tmp/pluto/builds/keep.txt"
git -C "$tmp/pluto" add -f builds/keep.txt
git -C "$tmp/pluto" -c user.email=t@t -c user.name=t commit -q -m keep-builds
echo changed >> "$tmp/pluto/builds/keep.txt"
out="$(ERIN_WORKSPACE="$tmp" ./erin.sh pluto pull 2>&1)" && { echo "FAIL: tracked change in builds/ not refused"; fail=1; }
case "$out" in
  *"builds/keep.txt"*) echo "tracked-in-builds refusal ok" ;;
  *) echo "FAIL: refusal missing builds/keep.txt: $out"; fail=1 ;;
esac
rm -rf "$tmp"

[ "$fail" -eq 0 ] && echo "ALL TESTS PASSED" || echo "TESTS FAILED"
exit "$fail"
