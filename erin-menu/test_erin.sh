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
./erin.sh risky boot-linux-gui --dry-run | grep -q 'seed_risky_gui.py linux' || { echo "FAIL: boot-linux-gui seed"; fail=1; }
./erin.sh risky boot-linux-gui --dry-run | grep -q 'cargo run --release -p rv64-emu-gui' || { echo "FAIL: boot-linux-gui gui"; fail=1; }
./erin.sh risky boot-rustos-gui --dry-run | grep -q 'seed_risky_gui.py rustos' || { echo "FAIL: boot-rustos-gui seed"; fail=1; }

# seed_risky_gui.py: upserts + activates, preserves other machines,
# refuses missing kernel/disk, moves corrupt config aside
seed_tmp="$(mktemp -d)"
mkdir -p "$seed_tmp/cfg/rv64-emu-gui"
printf 'kernel' > "$seed_tmp/Image"; printf 'disk' > "$seed_tmp/disk.img"
printf '{"version":1,"active":0,"machines":[{"name":"mine","kind":"kernel","ram_mb":999}]}' \
  > "$seed_tmp/cfg/rv64-emu-gui/machines.json"
XDG_CONFIG_HOME="$seed_tmp/cfg" python3 seed_risky_gui.py linux "$seed_tmp/Image" "$seed_tmp/disk.img" >/dev/null \
  || { echo "FAIL: seed linux exit"; fail=1; }
XDG_CONFIG_HOME="$seed_tmp/cfg" python3 seed_risky_gui.py rustos "$seed_tmp/Image" "$seed_tmp/disk.img" >/dev/null \
  || { echo "FAIL: seed rustos exit"; fail=1; }
python3 - "$seed_tmp/cfg/rv64-emu-gui/machines.json" <<'EOF' || fail=1
import json, sys
d = json.load(open(sys.argv[1]))
names = [m["name"] for m in d["machines"]]
assert names == ["mine", "Linux (clubhouse)", "rustos (clubhouse)"], names
assert d["machines"][0]["ram_mb"] == 999  # untouched
assert d["active"] == 2
assert "root=/dev/vda" in d["machines"][1]["bootargs"]
print("seed ok:", names, "active", d["active"])
EOF
XDG_CONFIG_HOME="$seed_tmp/cfg" python3 seed_risky_gui.py linux "$seed_tmp/nope" "$seed_tmp/disk.img" 2>/dev/null \
  && { echo "FAIL: seed accepted missing kernel"; fail=1; }
printf 'not json' > "$seed_tmp/cfg/rv64-emu-gui/machines.json"
XDG_CONFIG_HOME="$seed_tmp/cfg" python3 seed_risky_gui.py linux "$seed_tmp/Image" "$seed_tmp/disk.img" >/dev/null 2>&1 \
  || { echo "FAIL: seed corrupt exit"; fail=1; }
[ -f "$seed_tmp/cfg/rv64-emu-gui/machines.json.corrupt" ] || { echo "FAIL: corrupt not moved aside"; fail=1; }
rm -rf "$seed_tmp"

# unknown repo/action must fail loudly
./erin.sh nope build --dry-run 2>/dev/null && { echo "FAIL: unknown repo accepted"; fail=1; }
./erin.sh pluto nope --dry-run 2>/dev/null && { echo "FAIL: unknown action accepted"; fail=1; }

# pull dirty-check: untracked files never block by themselves,
# tracked content changes do, and an untracked path the incoming
# pull would overwrite refuses by name (Erin 2026-12-22)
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
  *"file.txt"*) echo "dirty-pull refusal ok" ;;
  *) echo "FAIL: refusal missing blockers: $out"; fail=1 ;;
esac
case "$out" in
  *"icon.png"*) echo "FAIL: refusal lists untracked icon.png: $out"; fail=1 ;;
esac
case "$out" in
  *"target/"*) echo "FAIL: refusal lists ignored target/: $out"; fail=1 ;;
esac
case "$out" in
  *"bak-box"*|*"tok-ui-runtime"*|*"builds/"*) echo "FAIL: refusal lists ignored junk: $out"; fail=1 ;;
esac

# any untracked file rides through, even a nested runtime binary
git -C "$tmp/pluto" checkout -q -- file.txt
mkdir -p "$tmp/pluto/runtime/sub"
echo bin > "$tmp/pluto/runtime/sub/deep-runtime"
if ERIN_WORKSPACE="$tmp" ./erin.sh pluto pull >/dev/null 2>&1; then
  echo "untracked nested-runtime pull ok"
else
  echo "FAIL: untracked nested runtime binary blocked pull"; fail=1
fi
grep -q '^bin$' "$tmp/pluto/runtime/sub/deep-runtime" \
  || { echo "FAIL: untracked deep-runtime touched by pull"; fail=1; }
grep -q '^png$' "$tmp/pluto/icon.png" \
  || { echo "FAIL: untracked icon.png touched by pull"; fail=1; }
# regression: huge target/ must not hang the dirty check (pluto
# pull-all hang 2026-12-19: -uall enumerated every target file).
# 3000 junk files + a real untracked source -> pull succeeds fast
# (untracked never blocks) and the source is untouched.
mkdir -p "$tmp/pluto/target/debug/deps"
i=0; while [ "$i" -lt 3000 ]; do echo x > "$tmp/pluto/target/debug/deps/f$i.o"; i=$((i+1)); done
echo src > "$tmp/pluto/new-source.rs"
start=$SECONDS
if ERIN_WORKSPACE="$tmp" ./erin.sh pluto pull >/dev/null 2>&1; then
  echo "huge-target + untracked source pull ok ($((SECONDS-start))s)"
else
  echo "FAIL: huge target/ + untracked source blocked pull"; fail=1
fi
[ $((SECONDS-start)) -lt 10 ] || { echo "FAIL: pull took $((SECONDS-start))s with huge target/"; fail=1; }
grep -q '^src$' "$tmp/pluto/new-source.rs" \
  || { echo "FAIL: untracked new-source.rs touched by pull"; fail=1; }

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
# mode-only tracked changes never block; scripts land executable.
# (Snapshot pushes land .sh 644, Erin chmods +x, git counts it
# modified forever — pluto/tok-tools/rustv blockers 2026-12-19.)
git -C "$tmp/pluto" checkout -q -- builds/keep.txt
mkdir -p "$tmp/pluto/sub"
printf '#!/bin/sh\necho build\n' > "$tmp/pluto/build.sh"
printf '#!/bin/sh\necho tool\n' > "$tmp/pluto/sub/tool.sh"
printf '#!/usr/bin/env tok\necho janitor\n' > "$tmp/pluto/janitor.tok"
git -C "$tmp/pluto" add build.sh sub/tool.sh janitor.tok
git -C "$tmp/pluto" -c user.email=t@t -c user.name=t commit -q -m scripts
git -C "$tmp/pluto" push -q
printf '#!/bin/sh\necho scratch\n' > "$tmp/pluto/scratch.sh"
chmod +x "$tmp/pluto/build.sh" "$tmp/pluto/janitor.tok"
# scratch.sh is untracked source: it does not block, and neither
# do the mode-only files beside it
if ERIN_WORKSPACE="$tmp" ./erin.sh pluto pull >/dev/null 2>&1; then
  echo "untracked-script + mode-only pull ok"
else
  echo "FAIL: untracked scratch.sh or mode-only files blocked pull"; fail=1
fi
grep -q scratch "$tmp/pluto/scratch.sh" \
  || { echo "FAIL: untracked scratch.sh touched by pull"; fail=1; }
if ERIN_WORKSPACE="$tmp" ./erin.sh pluto pull >/dev/null 2>&1; then
  echo "mode-only pull ok"
else
  echo "FAIL: mode-only tree blocked pull"; fail=1
fi
# after pull: tracked .sh executable (root + nested), recorded +x
# non-.sh kept, nothing else touched
[ -x "$tmp/pluto/build.sh" ] || { echo "FAIL: build.sh not executable after pull"; fail=1; }
[ -x "$tmp/pluto/sub/tool.sh" ] || { echo "FAIL: sub/tool.sh not executable after pull"; fail=1; }
[ -x "$tmp/pluto/janitor.tok" ] || { echo "FAIL: janitor.tok lost +x after pull"; fail=1; }
echo "post-pull executable ok"
# staged mode-only also pulls ok
git -C "$tmp/pluto" add build.sh
if ERIN_WORKSPACE="$tmp" ./erin.sh pluto pull >/dev/null 2>&1; then
  echo "staged mode-only pull ok"
else
  echo "FAIL: staged mode-only blocked pull"; fail=1
fi
# upstream edits build.sh while local is mode-only +x: ff pull must
# succeed (git alone refuses: local changes would be overwritten),
# content updates, +x kept
git clone -q "$tmp/remote.git" "$tmp/upstream" 2>/dev/null
echo upstream-edit >> "$tmp/upstream/build.sh"
git -C "$tmp/upstream" -c user.email=t@t -c user.name=t commit -qam upstream-edit
git -C "$tmp/upstream" push -q
if ERIN_WORKSPACE="$tmp" ./erin.sh pluto pull >/dev/null 2>&1; then
  echo "mode-only + upstream edit pull ok"
else
  echo "FAIL: mode-only + upstream edit blocked pull"; fail=1
fi
grep -q upstream-edit "$tmp/pluto/build.sh" || { echo "FAIL: upstream edit not pulled"; fail=1; }
[ -x "$tmp/pluto/build.sh" ] || { echo "FAIL: build.sh lost +x after upstream-edit pull"; fail=1; }
# content+mode change still refuses
echo local-edit >> "$tmp/pluto/build.sh"
out="$(ERIN_WORKSPACE="$tmp" ./erin.sh pluto pull 2>&1)" && { echo "FAIL: content+mode change not refused"; fail=1; }
case "$out" in
  *"build.sh"*) echo "content+mode refusal ok" ;;
  *) echo "FAIL: refusal missing build.sh: $out"; fail=1 ;;
esac
# content-only change still refuses
git -C "$tmp/pluto" checkout -q -- build.sh
chmod -x "$tmp/pluto/build.sh"
echo local-edit >> "$tmp/pluto/build.sh"
out="$(ERIN_WORKSPACE="$tmp" ./erin.sh pluto pull 2>&1)" && { echo "FAIL: content-only change not refused"; fail=1; }
case "$out" in
  *"build.sh"*) echo "content-only refusal ok" ;;
  *) echo "FAIL: refusal missing build.sh: $out"; fail=1 ;;
esac
git -C "$tmp/pluto" checkout -q -- build.sh
# tracked-but-gitignored build output never blocks (gist
# build/browser + build/browser.s with build/ in .gitignore refused
# pull twice 2026-12-21): local rebuild is discarded, printed, and
# the pull lands even when upstream touched the same generated file
printf 'build/\n' > "$tmp/pluto/.gitignore"
mkdir -p "$tmp/pluto/build"
echo v1 > "$tmp/pluto/build/browser"
echo v1 > "$tmp/pluto/build/browser.s"
git -C "$tmp/pluto" add .gitignore
git -C "$tmp/pluto" add -f build/browser build/browser.s
git -C "$tmp/pluto" -c user.email=t@t -c user.name=t commit -q -m gist-shape
git -C "$tmp/pluto" push -q
echo local-rebuild > "$tmp/pluto/build/browser"
echo local-rebuild > "$tmp/pluto/build/browser.s"
git -C "$tmp/upstream" pull -q
echo upstream-v2 > "$tmp/upstream/build/browser"
git -C "$tmp/upstream" -c user.email=t@t -c user.name=t commit -qam upstream-browser
git -C "$tmp/upstream" push -q
out="$(ERIN_WORKSPACE="$tmp" ./erin.sh pluto pull 2>&1)" \
  || { echo "FAIL: tracked-gitignored build output blocked pull: $out"; fail=1; }
case "$out" in
  *"build/browser"*"gitignored build output"*) echo "tracked-gitignored discard ok" ;;
  *) echo "FAIL: discard not printed: $out"; fail=1 ;;
esac
grep -q upstream-v2 "$tmp/pluto/build/browser" \
  || { echo "FAIL: upstream build/browser not pulled"; fail=1; }
grep -q '^v1$' "$tmp/pluto/build/browser.s" \
  || { echo "FAIL: local rebuild of build/browser.s not discarded"; fail=1; }
# but a tracked file the repo does not ignore still blocks, even
# sitting next to the ignored output
echo real-edit >> "$tmp/pluto/file.txt"
out="$(ERIN_WORKSPACE="$tmp" ./erin.sh pluto pull 2>&1)" \
  && { echo "FAIL: real tracked edit beside ignored output not refused"; fail=1; }
case "$out" in
  *"file.txt"*) echo "real-edit-still-blocks ok" ;;
  *) echo "FAIL: refusal missing file.txt: $out"; fail=1 ;;
esac
git -C "$tmp/pluto" checkout -q -- file.txt
# untracked disk image / Cargo.lock / notes ride through an
# unrelated upstream change untouched (rustv + tok-ui pull-all
# refusals 2026-12-22)
mkdir -p "$tmp/pluto/crates/tokui-wgpu"
echo lock > "$tmp/pluto/crates/tokui-wgpu/Cargo.lock"
echo disk > "$tmp/pluto/disk-riscv.img"
echo mine > "$tmp/pluto/notes-untracked.txt"
git -C "$tmp/upstream" pull -q
echo unrelated > "$tmp/upstream/unrelated.txt"
git -C "$tmp/upstream" add unrelated.txt
git -C "$tmp/upstream" -c user.email=t@t -c user.name=t commit -qm unrelated
git -C "$tmp/upstream" push -q
if ERIN_WORKSPACE="$tmp" ./erin.sh pluto pull >/dev/null 2>&1; then
  echo "untracked disk/Cargo.lock pull ok"
else
  echo "FAIL: untracked disk-riscv.img/Cargo.lock blocked pull"; fail=1
fi
grep -q '^disk$' "$tmp/pluto/disk-riscv.img" \
  || { echo "FAIL: disk-riscv.img touched by pull"; fail=1; }
grep -q '^lock$' "$tmp/pluto/crates/tokui-wgpu/Cargo.lock" \
  || { echo "FAIL: Cargo.lock touched by pull"; fail=1; }
[ -f "$tmp/pluto/unrelated.txt" ] || { echo "FAIL: unrelated upstream not pulled"; fail=1; }
# exact collision: upstream adds a path that exists untracked
# locally -> refuse by name, local file and HEAD untouched,
# mode-only +x beside it not reset either
echo mine > "$tmp/pluto/collide.txt"
chmod +x "$tmp/pluto/build.sh"
echo theirs > "$tmp/upstream/collide.txt"
git -C "$tmp/upstream" add collide.txt
git -C "$tmp/upstream" -c user.email=t@t -c user.name=t commit -qm collide
git -C "$tmp/upstream" push -q
head_before="$(git -C "$tmp/pluto" rev-parse HEAD)"
out="$(ERIN_WORKSPACE="$tmp" ./erin.sh pluto pull 2>&1)" \
  && { echo "FAIL: untracked collision pull not refused"; fail=1; }
case "$out" in
  *"would overwrite untracked"*"collide.txt"*) echo "untracked-collision refusal ok" ;;
  *) echo "FAIL: collision refusal unclear: $out"; fail=1 ;;
esac
grep -q '^mine$' "$tmp/pluto/collide.txt" \
  || { echo "FAIL: colliding untracked file overwritten"; fail=1; }
[ "$(git -C "$tmp/pluto" rev-parse HEAD)" = "$head_before" ] \
  || { echo "FAIL: HEAD moved on collision refusal"; fail=1; }
[ -x "$tmp/pluto/build.sh" ] || { echo "FAIL: mode-only +x reset on refused pull"; fail=1; }
rm "$tmp/pluto/collide.txt"
ERIN_WORKSPACE="$tmp" ./erin.sh pluto pull >/dev/null 2>&1 \
  || { echo "FAIL: pull after removing collision"; fail=1; }
grep -q '^theirs$' "$tmp/pluto/collide.txt" \
  || { echo "FAIL: collide.txt not pulled after removal"; fail=1; }
# ancestor collision: untracked file where upstream needs a dir
echo mine > "$tmp/pluto/blocked-dir"
mkdir -p "$tmp/upstream/blocked-dir"
echo inner > "$tmp/upstream/blocked-dir/inner.txt"
git -C "$tmp/upstream" add blocked-dir/inner.txt
git -C "$tmp/upstream" -c user.email=t@t -c user.name=t commit -qm blocked-dir
git -C "$tmp/upstream" push -q
out="$(ERIN_WORKSPACE="$tmp" ./erin.sh pluto pull 2>&1)" \
  && { echo "FAIL: ancestor collision pull not refused"; fail=1; }
case "$out" in
  *"would overwrite untracked"*"blocked-dir"*"blocked-dir/inner.txt"*)
    echo "ancestor-collision refusal ok" ;;
  *) echo "FAIL: ancestor collision refusal unclear: $out"; fail=1 ;;
esac
grep -q '^mine$' "$tmp/pluto/blocked-dir" \
  || { echo "FAIL: ancestor untracked file overwritten"; fail=1; }
rm "$tmp/pluto/blocked-dir"
ERIN_WORKSPACE="$tmp" ./erin.sh pluto pull >/dev/null 2>&1 \
  || { echo "FAIL: pull after removing ancestor collision"; fail=1; }
[ -f "$tmp/pluto/blocked-dir/inner.txt" ] \
  || { echo "FAIL: blocked-dir/inner.txt not pulled"; fail=1; }
# directory collision: untracked dir where upstream adds a file
mkdir -p "$tmp/pluto/thing"
echo mine > "$tmp/pluto/thing/inner"
echo theirs > "$tmp/upstream/thing"
git -C "$tmp/upstream" add thing
git -C "$tmp/upstream" -c user.email=t@t -c user.name=t commit -qm thing
git -C "$tmp/upstream" push -q
out="$(ERIN_WORKSPACE="$tmp" ./erin.sh pluto pull 2>&1)" \
  && { echo "FAIL: directory collision pull not refused"; fail=1; }
case "$out" in
  *"would overwrite untracked"*"thing"*) echo "directory-collision refusal ok" ;;
  *) echo "FAIL: directory collision refusal unclear: $out"; fail=1 ;;
esac
grep -q '^mine$' "$tmp/pluto/thing/inner" \
  || { echo "FAIL: untracked dir contents overwritten"; fail=1; }
rm -rf "$tmp/pluto/thing"
ERIN_WORKSPACE="$tmp" ./erin.sh pluto pull >/dev/null 2>&1 \
  || { echo "FAIL: pull after removing directory collision"; fail=1; }
grep -q '^theirs$' "$tmp/pluto/thing" \
  || { echo "FAIL: thing not pulled after removal"; fail=1; }
# ignored untracked collision still refuses (file on disk is hers)
printf 'ignored-collide.txt\n' >> "$tmp/upstream/.gitignore"
git -C "$tmp/upstream" -c user.email=t@t -c user.name=t commit -qam ignore-pattern
git -C "$tmp/upstream" push -q
ERIN_WORKSPACE="$tmp" ./erin.sh pluto pull >/dev/null 2>&1 \
  || { echo "FAIL: pull of ignore pattern"; fail=1; }
echo mine > "$tmp/pluto/ignored-collide.txt"
echo theirs > "$tmp/upstream/ignored-collide.txt"
git -C "$tmp/upstream" add -f ignored-collide.txt
git -C "$tmp/upstream" -c user.email=t@t -c user.name=t commit -qm ignored-collide
git -C "$tmp/upstream" push -q
out="$(ERIN_WORKSPACE="$tmp" ./erin.sh pluto pull 2>&1)" \
  && { echo "FAIL: ignored untracked collision not refused"; fail=1; }
case "$out" in
  *"would overwrite untracked"*"ignored-collide.txt"*)
    echo "ignored-collision refusal ok" ;;
  *) echo "FAIL: ignored collision refusal unclear: $out"; fail=1 ;;
esac
grep -q '^mine$' "$tmp/pluto/ignored-collide.txt" \
  || { echo "FAIL: ignored untracked file overwritten"; fail=1; }
rm "$tmp/pluto/ignored-collide.txt"
ERIN_WORKSPACE="$tmp" ./erin.sh pluto pull >/dev/null 2>&1 \
  || { echo "FAIL: pull after removing ignored collision"; fail=1; }
# staged tracked addition still blocks (tracked, not untracked)
echo staged > "$tmp/pluto/staged.txt"
git -C "$tmp/pluto" add staged.txt
out="$(ERIN_WORKSPACE="$tmp" ./erin.sh pluto pull 2>&1)" \
  && { echo "FAIL: staged tracked addition not refused"; fail=1; }
case "$out" in
  *"staged.txt"*) echo "staged-tracked refusal ok" ;;
  *) echo "FAIL: staged refusal missing staged.txt: $out"; fail=1 ;;
esac
git -C "$tmp/pluto" reset -q -- staged.txt
rm "$tmp/pluto/staged.txt"
# fetch failure refuses before discarding gitignored rebuilds
echo local-rebuild > "$tmp/pluto/build/browser"
git -C "$tmp/pluto" remote set-url origin "$tmp/no-such-remote.git"
out="$(ERIN_WORKSPACE="$tmp" ./erin.sh pluto pull 2>&1)" \
  && { echo "FAIL: fetch-failure pull not refused"; fail=1; }
case "$out" in
  *"fetch failed"*"nothing discarded"*) echo "fetch-failure refusal ok" ;;
  *) echo "FAIL: fetch-failure refusal unclear: $out"; fail=1 ;;
esac
grep -q '^local-rebuild$' "$tmp/pluto/build/browser" \
  || { echo "FAIL: gitignored rebuild discarded on fetch failure"; fail=1; }
git -C "$tmp/pluto" remote set-url origin "$tmp/remote.git"
ERIN_WORKSPACE="$tmp" ./erin.sh pluto pull >/dev/null 2>&1 \
  || { echo "FAIL: pull after restoring remote"; fail=1; }
rm -rf "$tmp"

# verdict banners (Erin 2026-12-20): RUNNING first, verdict LAST line
# with exit + elapsed, success and failure; --list stays pure JSON.
out="$(./erin.sh pluto run --dry-run 2>&1)"
printf '%s\n' "$out" | head -1 | grep -q '^▶ RUNNING: pluto run' \
  || { echo "FAIL: no RUNNING first line: $out"; fail=1; }
printf '%s\n' "$out" | tail -1 | grep -q 'COMPLETED SUCCESS!!! — pluto run (dry-run) (exit 0, ' \
  || { echo "FAIL: success verdict not last line: $out"; fail=1; }
out="$(./erin.sh nope build 2>&1)" && { echo "FAIL: unknown repo exit 0"; fail=1; }
printf '%s\n' "$out" | tail -1 | grep -q 'COMPLETELY FAILED!!! — nope build (exit 2, ' \
  || { echo "FAIL: failure verdict not last line: $out"; fail=1; }
./erin.sh --list | grep -q 'COMPLETED\|RUNNING' \
  && { echo "FAIL: --list polluted with banner"; fail=1; }
# forced colour (clubhouse Run panel) emits ANSI; NO_COLOR suppresses it
ERIN_COLOR=always ./erin.sh pluto run --dry-run | grep -q "$(printf '\033')\[1;32m" \
  || { echo "FAIL: ERIN_COLOR=always emitted no ANSI"; fail=1; }
NO_COLOR=1 ERIN_COLOR=always ./erin.sh pluto run --dry-run | grep -q "$(printf '\033')" \
  && { echo "FAIL: NO_COLOR still emitted ANSI"; fail=1; }
# heartbeat: a silent long action says still-running, Ctrl-C verdict last
hb="$(mktemp -d)"; mkdir -p "$hb/agent-server"
printf 'setInterval(()=>{},1000);\n' > "$hb/agent-server/server.js"
out="$(ERIN_WORKSPACE="$hb" ERIN_HEARTBEAT_SECS=1 timeout -s INT 2.5 ./erin.sh agent-server run 2>&1)"
case "$out" in
  *"still running: agent-server run"*) echo "heartbeat ok" ;;
  *) echo "FAIL: no heartbeat line: $out"; fail=1 ;;
esac
printf '%s\n' "$out" | tail -1 | grep -q 'COMPLETELY FAILED!!!' \
  || { echo "FAIL: interrupted verdict not last line: $out"; fail=1; }
rm -rf "$hb"
echo "verdict banners ok"

# exit-code preservation (Erin 2026-12-21: gist close read as
# FAILED with no clue how it died): a GUI app exiting 0 on close
# verdicts SUCCESS; a nonzero exit keeps its real code in the
# verdict instead of collapsing to 1.
gx="$(mktemp -d)"; mkdir -p "$gx/gist-browser/build"
printf '#!/bin/sh\nexit 0\n' > "$gx/gist-browser/build/browser"
chmod +x "$gx/gist-browser/build/browser"
out="$(ERIN_WORKSPACE="$gx" ERIN_GIST="$gx/gist-browser" ./erin.sh gist run 2>&1)" \
  || { echo "FAIL: gist clean close exit nonzero: $out"; fail=1; }
printf '%s\n' "$out" | tail -1 | grep -q 'COMPLETED SUCCESS!!! — gist run (exit 0, ' \
  || { echo "FAIL: gist clean close verdict not SUCCESS: $out"; fail=1; }
printf '#!/bin/sh\nexit 42\n' > "$gx/gist-browser/build/browser"
out="$(ERIN_WORKSPACE="$gx" ERIN_GIST="$gx/gist-browser" ./erin.sh gist run 2>&1)"; code=$?
[ "$code" -eq 42 ] || { echo "FAIL: gist exit 42 became $code: $out"; fail=1; }
printf '%s\n' "$out" | tail -1 | grep -q 'COMPLETELY FAILED!!! — gist run (exit 42, ' \
  || { echo "FAIL: verdict lost real exit code: $out"; fail=1; }
rm -rf "$gx"
echo "exit-code preservation ok"

# verdict bypass edges (2026-12-22): --help stays clean (no verdict
# glued to usage), and --list AFTER -- is an action arg, not machine
# mode — verdict still last line and the heartbeat must not leak
# (the old `case " $* "` match hung pipe captures forever here).
out="$(timeout 5 ./erin.sh --help 2>&1)" || { echo "FAIL: --help exit/timeout"; fail=1; }
case "$out" in
  *"COMPLETED"*|*"COMPLETELY"*) echo "FAIL: --help polluted with verdict"; fail=1 ;;
  *"erin.sh <repo> <action>"*) echo "help-clean ok" ;;
  *) echo "FAIL: --help output unexpected: $out"; fail=1 ;;
esac
out="$(timeout 5 ./erin.sh gist run --dry-run -- --list 2>&1)" \
  || { echo "FAIL: gist run -- --list exit/timeout (heartbeat leak?): $out"; fail=1; }
printf '%s\n' "$out" | tail -1 | grep -q 'COMPLETED SUCCESS!!! — gist run (dry-run) (exit 0, ' \
  || { echo "FAIL: -- --list lost the verdict: $out"; fail=1; }
echo "verdict-bypass edges ok"

# pull-all summary names pulled vs skipped repos in one line
pa="$(mktemp -d)"
for d in tok-js tok-lang tok-ui tok-native-ide tok-web-ide tok-tools \
         risky-riscv-emulator rustv rustos RustyIDE gist-browser agent-server; do
  mkdir -p "$pa/$d"  # exists but not a checkout -> skipped, no clone try
done
git init -q --bare "$pa/remote.git"
git clone -q "$pa/remote.git" "$pa/pluto" 2>/dev/null
git -C "$pa/pluto" -c user.email=t@t -c user.name=t commit -q --allow-empty -m init
git -C "$pa/pluto" push -q -u origin HEAD 2>/dev/null
out="$(ERIN_WORKSPACE="$pa" ERIN_GIST="$pa/gist-browser" timeout 30 ./erin.sh all pull-all 2>&1)" \
  && { echo "FAIL: pull-all with skips exited 0"; fail=1; }
case "$out" in
  *"pull-all summary — pulled: pluto; SKIPPED:"*"tok-js"*"agent-server"*)
    echo "pull-all summary ok" ;;
  *) echo "FAIL: pull-all summary wrong: $(printf '%s' "$out" | grep summary)"; fail=1 ;;
esac
printf '%s\n' "$out" | tail -1 | grep -q 'COMPLETELY FAILED!!! — all pull-all (exit 1, ' \
  || { echo "FAIL: pull-all verdict not last: $out"; fail=1; }
rm -rf "$pa"


# round BF erin.sh safety: extra args + workspace paths are quoted
# before eval, failure-masking command lines verdict honestly,
# menu choice cannot inject sed, --list escapes JSON, tracked .sh
# symlinks are not chmodded through.
bf="$(mktemp -d)"; mkdir -p "$bf/gist-browser/build" "$bf/agent-server/tests"
printf '#!/bin/sh\nprintf "argc=%%s arg1=%%s arg2=%%s\\n" "$#" "$1" "$2"\n' \
  > "$bf/gist-browser/build/browser"
chmod +x "$bf/gist-browser/build/browser"
out="$(ERIN_WORKSPACE="$bf" ERIN_GIST="$bf/gist-browser" ./erin.sh gist run -- '$(echo INJECTED)' 'a b' 2>&1)"
case "$out" in
  *"argc=2 arg1=\$(echo INJECTED) arg2=a b"*) echo "extra-args quoted ok" ;;
  *) echo "FAIL: extra args not literal: $out"; fail=1 ;;
esac
# workspace path with space + command substitution stays a path
mkdir -p "$bf/ws \$(echo INJECTED)/gist-browser/build"
cp "$bf/gist-browser/build/browser" "$bf/ws \$(echo INJECTED)/gist-browser/build/browser"
out="$(ERIN_WORKSPACE="$bf/ws \$(echo INJECTED)" ERIN_GIST="$bf/ws \$(echo INJECTED)/gist-browser" ./erin.sh gist run -- hello world 2>&1)"
case "$out" in
  *"argc=2 arg1=hello arg2=world"*"COMPLETED SUCCESS"*) echo "workspace path quoted ok" ;;
  *) echo "FAIL: weird workspace path: $out"; fail=1 ;;
esac
# --list stays valid JSON with a quote in the workspace path
ERIN_WORKSPACE="$bf/ws \"quoted\"" ./erin.sh --list > "$bf/list.json" 2>/dev/null
python3 -c "import json; d=json.load(open('$bf/list.json')); assert 'quoted' in d['workspace']" \
  && echo "list-json escape ok" || { echo "FAIL: --list invalid JSON for quoted workspace"; fail=1; }
# agent-server test loop must not mask a failing test file
printf 'const {test}=require("node:test"); test("bf fail",()=>{throw new Error("x")});\n' \
  > "$bf/agent-server/tests/test_bf.js"
out="$(ERIN_WORKSPACE="$bf" ./erin.sh agent-server test 2>&1)"; code=$?
[ "$code" -ne 0 ] || { echo "FAIL: failing test file verdict-ed success"; fail=1; }
printf '%s\n' "$out" | tail -1 | grep -q 'COMPLETELY FAILED!!!' \
  || { echo "FAIL: test-loop failure verdict not FAILED: $out"; fail=1; }
echo "test-loop verdict honesty ok"
# health must not mask a failing curl
mkdir -p "$bf/bin"
printf '#!/bin/sh\nexit 7\n' > "$bf/bin/curl"; chmod +x "$bf/bin/curl"
printf '#!/bin/sh\necho 100.64.0.1\n' > "$bf/bin/tailscale"; chmod +x "$bf/bin/tailscale"
out="$(PATH="$bf/bin:$PATH" ERIN_WORKSPACE="$bf" ./erin.sh agent-server health 2>&1)"; code=$?
[ "$code" -ne 0 ] || { echo "FAIL: failing health verdict-ed success"; fail=1; }
printf '%s\n' "$out" | tail -1 | grep -q 'COMPLETELY FAILED!!!' \
  || { echo "FAIL: health failure verdict not FAILED: $out"; fail=1; }
echo "health verdict honesty ok"
# menu choice is a number, never a sed script
out="$(printf 'e touch %s/pwned\n' "$bf" | ERIN_WORKSPACE="$bf" ./erin.sh 2>&1)"; code=$?
[ ! -e "$bf/pwned" ] || { echo "FAIL: menu choice executed"; fail=1; }
[ "$code" -eq 2 ] || { echo "FAIL: menu injection exit $code: $out"; fail=1; }
echo "menu choice numeric ok"
# tracked .sh symlink: pull must not chmod the target outside the repo
git init -q --bare "$bf/remote2.git"
git clone -q "$bf/remote2.git" "$bf/pluto" 2>/dev/null
printf 'outside\n' > "$bf/outside.sh"; chmod 644 "$bf/outside.sh"
ln -s "$bf/outside.sh" "$bf/pluto/link.sh"
printf '#!/bin/sh\ntrue\n' > "$bf/pluto/real.sh"
git -C "$bf/pluto" add link.sh real.sh
git -C "$bf/pluto" -c user.email=t@t -c user.name=t commit -qm links
git -C "$bf/pluto" push -q -u origin HEAD 2>/dev/null
ERIN_WORKSPACE="$bf" ./erin.sh pluto pull >/dev/null 2>&1 \
  || { echo "FAIL: symlink repo pull"; fail=1; }
[ -x "$bf/pluto/real.sh" ] || { echo "FAIL: real.sh not executable after pull"; fail=1; }
[ ! -x "$bf/outside.sh" ] || { echo "FAIL: symlink target chmodded through link.sh"; fail=1; }
echo "symlink chmod skip ok"
# round BH: menu 08 is decimal, not bad octal (risky dir exists but
# is not a checkout, so pull refuses and the menu continues to q)
mkdir -p "$bf/risky-riscv-emulator"
out="$(printf '08\nq\n' | ERIN_WORKSPACE="$bf" ./erin.sh 2>&1)"; code=$?
[ "$code" -eq 0 ] || { echo "FAIL: menu 08 exit $code: $out"; fail=1; }
case "$out" in *"== risky"*) echo "menu 08 decimal ok" ;;
  *) echo "FAIL: menu 08 did not pick risky: $out"; fail=1 ;; esac
# round BH: extra args an action cannot take refuse, never vanish
out="$(./erin.sh pluto build -- --release 2>&1)"; code=$?
[ "$code" -eq 2 ] || { echo "FAIL: ignored extra args exit $code: $out"; fail=1; }
case "$out" in *"takes no extra args"*) echo "extra-args refusal ok" ;;
  *) echo "FAIL: extra-args refusal unnamed: $out"; fail=1 ;; esac
./erin.sh pluto run --dry-run -- --flag >/dev/null 2>&1 \
  || { echo "FAIL: pluto run extra args refused"; fail=1; }
# round BH: --list/--help are whole commands; flags need repo+action
for args in "--list extra" "pluto --list" "--help extra" "--dry-run" "--pull"; do
  # shellcheck disable=SC2086
  out="$(./erin.sh $args </dev/null 2>&1)"; code=$?
  [ "$code" -eq 2 ] || { echo "FAIL: erin.sh $args exit $code: $out"; fail=1; }
done
echo "stray-flag refusal ok"
# round BH: --list JSON escapes control characters in paths
ERIN_WORKSPACE="$(printf '%s/ws\001x' "$bf")" ./erin.sh --list > "$bf/list2.json" 2>/dev/null
python3 -c "import json; d=json.load(open('$bf/list2.json')); assert '\x01' in d['workspace']" \
  && echo "list-json control-char ok" \
  || { echo "FAIL: --list invalid JSON for control-char workspace"; fail=1; }
# round BJ: listed pairs only — pluto pull-all / all pull bypassed
# the action list; --pull with show pulled when show runs nothing
for args in "pluto pull-all --dry-run" "all pull" "bogus show" \
            "pluto show --pull" "all pull-all --pull" \
            "pluto build --pull --pull" "pluto build --dry-run --dry-run"; do
  # shellcheck disable=SC2086
  out="$(ERIN_WORKSPACE="$bf" ./erin.sh $args </dev/null 2>&1)"; code=$?
  [ "$code" -eq 2 ] || { echo "FAIL: erin.sh $args exit $code: $out"; fail=1; }
  case "$out" in *RUNNING*) echo "FAIL: erin.sh $args started before refusing"; fail=1 ;; esac
done
echo "listed-pair/pull-combo refusal ok"
# round BL: empty/bogus env refuses instead of defaulting; dry-run
# pull-all says nothing was pulled; bare -- refuses
out="$(ERIN_WORKSPACE= ./erin.sh --list 2>&1)"; code=$?
[ "$code" -eq 2 ] || { echo "FAIL: empty ERIN_WORKSPACE exit $code: $out"; fail=1; }
case "$out" in *"set but empty"*) echo "empty-env refusal ok" ;;
  *) echo "FAIL: empty-env refusal unnamed: $out"; fail=1 ;; esac
out="$(ERIN_COLOR=alway ./erin.sh pluto show 2>&1)"; code=$?
[ "$code" -eq 2 ] || { echo "FAIL: bogus ERIN_COLOR exit $code: $out"; fail=1; }
out="$(ERIN_HEARTBEAT_SECS=1o ./erin.sh pluto show 2>&1)"; code=$?
[ "$code" -eq 2 ] || { echo "FAIL: bogus heartbeat exit $code: $out"; fail=1; }
echo "bogus-env refusal ok"
out="$(ERIN_WORKSPACE="$bf" ./erin.sh all pull-all --dry-run 2>&1)"; code=$?
[ "$code" -eq 0 ] || { echo "FAIL: dry pull-all exit $code: $out"; fail=1; }
case "$out" in *"nothing pulled; would pull:"*) echo "dry pull-all honesty ok" ;;
  *) echo "FAIL: dry pull-all claimed pulled: $out"; fail=1 ;; esac
case "$out" in *"all pulled:"*) echo "FAIL: dry pull-all said all pulled"; fail=1 ;; esac
for args in "pluto run --"; do
  # shellcheck disable=SC2086
  out="$(ERIN_WORKSPACE="$bf" ./erin.sh $args </dev/null 2>&1)"; code=$?
  [ "$code" -eq 2 ] || { echo "FAIL: erin.sh $args exit $code: $out"; fail=1; }
done
echo "bare-dashdash refusal ok"
# round BL: FORCE_COLOR=0 means off; NO_COLOR empty still wins
FORCE_COLOR=0 ./erin.sh pluto run --dry-run | grep -q "$(printf '\033')" \
  && { echo "FAIL: FORCE_COLOR=0 emitted ANSI"; fail=1; }
NO_COLOR= ERIN_COLOR=always ./erin.sh pluto run --dry-run | grep -q "$(printf '\033')" \
  && { echo "FAIL: empty NO_COLOR still emitted ANSI"; fail=1; }
echo "colour-env honesty ok"
rm -rf "$bf"

[ "$fail" -eq 0 ] && echo "ALL TESTS PASSED" || echo "TESTS FAILED"
exit "$fail"
