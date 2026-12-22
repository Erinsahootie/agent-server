#!/usr/bin/env bash
# erin.sh — one script for every repo on Joel's box.
#
# Interactive:      ./erin.sh                 pick a repo, it pulls, pick an action
# Non-interactive:  ./erin.sh <repo> <action> [--pull] [--dry-run] [-- extra args]
#                   ./erin.sh --list          JSON repo/action table (clubhouse)
#                   ./erin.sh --help
#
# Safety rules baked in:
#   - never pushes, never deletes
#   - pull is fast-forward only; dirty tree or diverged branch = refuse + report
#     (untracked build output — target/, build/, builds/, dist/, node_modules/,
#     __pycache__/ at any depth, *.bak-box backups, and built
#     runtime/*-runtime binaries — never blocks; mode-only tracked
#     changes (executable bit, content identical) never block either;
#     content changes and real untracked source files still do)
#   - after a pull/clone, tracked *.sh files are made executable, so
#     scripts that land 644 never need a manual chmod
#   - every command is echoed before it runs; --dry-run only echoes
#   - every run starts with RUNNING and ends, as the LAST line, with
#     COMPLETED SUCCESS!!! or COMPLETELY FAILED!!! + exit code + elapsed
#     (Erin 2026-12-20: no guessing whether it hung, is building, or is
#     done). --list stays pure JSON for the clubhouse, no banner.
#   - Ctrl-C stops the current action, nothing is left half-scripted
#
# Paths: repos live under $ERIN_WORKSPACE (default /media/infektedpc/1TB/Workspace).
# gist-browser lives at $ERIN_GIST (default $WORKSPACE/gist-browser;
# ~/gist on the box is not a git checkout, so it never pulled).
# Every command below was verified against the repo's README/build scripts
# on 2026-12-19; see README.md beside this script for the source of each.
set -u

WORKSPACE="${ERIN_WORKSPACE:-/media/infektedpc/1TB/Workspace}"
GIST_DIR="${ERIN_GIST:-$WORKSPACE/gist-browser}"
MUSL_BIN="/opt/riscv64-linux-musl-cross/bin"
KERNEL_IMAGE="$WORKSPACE/riscvlinux/linux/arch/riscv/boot/Image"

# id|relative-dir|label|actions (space separated, first = default-ish order)
REPOS=(
  "pluto|pluto|Pluto web browser|pull build run test gate show"
  "tok-js|tok-js|tok-js JS engine + CLI|pull build run test bench show"
  "tok-lang|tok-lang|Tok language + tokc compiler|pull hello test selfhost show"
  "tok-ui|tok-ui|tok-ui UI framework|pull build demo test runtime runtime-riscv show"
  "tok-native-ide|tok-native-ide|Tok native IDE|pull build run selftest show"
  "tok-web-ide|tok-web-ide|Tok web IDE|pull build open show"
  "tok-tools|tok-tools|Tok AI tools (tokpack etc)|pull build test show"
  "risky|risky-riscv-emulator|risky RISC-V emulator|pull build gui boot-linux boot-linux-gui boot-rustos boot-rustos-gui test show"
  "rustv|rustv|RustV pure Rust OS|pull build boot test show"
  "rustos|rustos|rustos Rust+Linux agentic OS|pull build-launcher boot-launcher build-desktop boot-desktop test show"
  "rustyide|RustyIDE|RustyIDE Gambas-style IDE|pull build run test show"
  "gist|@GIST@|gist browser (Workspace/gist-browser)|pull build run test show"
  "agent-server|agent-server|agent clubhouse server|pull run health status test show"
  "all|.|All repos (pull everything, ff-only)|pull-all show"
)

# Clone-if-missing (tok-* may not be on the box yet). Only these known
# remotes; anything else refuses rather than guessing a URL.
clone_url() {
  case "$1" in
    pluto) echo "https://github.com/infektedpc/pluto.git";;
    risky) echo "https://github.com/infektedpc/risky-riscv-emulator.git";;
    rustv) echo "https://github.com/infektedpc/rustv.git";;
    rustos) echo "https://github.com/infektedpc/rustos.git";;
    rustyide) echo "https://github.com/infektedpc/RustyIDE.git";;
    gist) echo "https://github.com/infektedpc/gist-browser.git";;
    tok-lang) echo "https://github.com/Erinsahootie/tok-lang.git";;
    tok-js) echo "https://github.com/Erinsahootie/tok-js.git";;
    tok-ui) echo "https://github.com/Erinsahootie/tok-ui.git";;
    tok-tools) echo "https://github.com/Erinsahootie/tok-tools.git";;
    tok-native-ide) echo "https://github.com/Erinsahootie/tok-native-ide.git";;
    tok-web-ide) echo "https://github.com/Erinsahootie/tok-web-ide.git";;
    agent-server) echo "https://github.com/Erinsahootie/agent-server.git";;
    *) return 1;;
  esac
}

repo_field() { # id field-index(2=dir 3=label 4=actions)
  local row
  for row in "${REPOS[@]}"; do
    if [ "${row%%|*}" = "$1" ]; then
      echo "$row" | cut -d'|' -f"$2"
      return 0
    fi
  done
  return 1
}

repo_dir() {
  local rel
  rel="$(repo_field "$1" 2)" || return 1
  if [ "$rel" = "@GIST@" ]; then echo "$GIST_DIR"; else echo "$WORKSPACE/$rel"; fi
}

# ---------------------------------------------------------------- commands
# Each cmd_<repo>_<action> prints the exact shell lines to run, one per line,
# already cd'd. The runner echoes each line, then evals it (unless dry-run).
# Extra args after `--` land in $EXTRA and are appended where noted.

cmd_pluto_build() { cat <<EOF
cd "$WORKSPACE/pluto"
cargo build --release -p pluto-browser
EOF
}
cmd_pluto_run() { cat <<EOF
cd "$WORKSPACE/pluto"
cargo run --release -p pluto-browser $EXTRA
EOF
}
cmd_pluto_test() { cat <<EOF
cd "$WORKSPACE/pluto"
cargo test --workspace $EXTRA
EOF
}
cmd_pluto_gate() { cat <<EOF
cd "$WORKSPACE/pluto"
sh scripts/run-gate.sh $EXTRA
EOF
}

cmd_tok_js_build() { cat <<EOF
cd "$WORKSPACE/tok-js"
sh build.sh
EOF
}
cmd_tok_js_run() { cat <<EOF
cd "$WORKSPACE/tok-js"
./tok-js.elf $EXTRA
EOF
}
cmd_tok_js_test() { cat <<EOF
cd "$WORKSPACE/tok-js"
python3 tests/run.py
python3 tests/runtime/run.py
EOF
}
cmd_tok_js_bench() { cat <<EOF
cd "$WORKSPACE/tok-js"
python3 bench/run.py
EOF
}

cmd_tok_lang_hello() { cat <<EOF
cd "$WORKSPACE/tok-lang"
python3 "$WORKSPACE/tok-lang/tokc.py" examples/hello.tok --target x86_64 --elf -o /tmp/tok-hello.elf
/tmp/tok-hello.elf
EOF
}
cmd_tok_lang_test() { cat <<EOF
cd "$WORKSPACE/tok-lang"
python3 tests/run_tests.py
EOF
}
cmd_tok_lang_selfhost() { cat <<EOF
cd "$WORKSPACE/tok-lang"
python3 tests/run_selfhost.py
EOF
}

cmd_tok_ui_build() { cat <<EOF
cd "$WORKSPACE/tok-ui"
bash build.sh
EOF
}
cmd_tok_ui_demo() { cat <<EOF
cd "$WORKSPACE/tok-ui"
./tokui demo.tui --html demo.html --scene demo.json --ppm demo.ppm --w 960 --h 640
EOF
}
cmd_tok_ui_test() { cat <<EOF
cd "$WORKSPACE/tok-ui"
python3 tests/run_tests.py
EOF
}
cmd_tok_ui_runtime() { cat <<EOF
cd "$WORKSPACE/tok-ui/runtime"
bash build.sh
EOF
}
cmd_tok_ui_runtime_riscv() { cat <<EOF
export PATH="$MUSL_BIN:\$PATH"
cd "$WORKSPACE/tok-ui/runtime"
sh build-riscv.sh
EOF
}

cmd_tok_native_ide_build() { cat <<EOF
cd "$WORKSPACE/tok-native-ide"
sh build.sh
EOF
}
cmd_tok_native_ide_run() { cat <<EOF
cd "$WORKSPACE/tok-native-ide"
./tok-ide $EXTRA
EOF
}
cmd_tok_native_ide_selftest() { cat <<EOF
cd "$WORKSPACE/tok-native-ide"
./tok-ide --selftest
EOF
}

cmd_tok_web_ide_build() { cat <<EOF
cd "$WORKSPACE/tok-web-ide"
python3 build.py
EOF
}
cmd_tok_web_ide_open() { cat <<EOF
cd "$WORKSPACE/tok-web-ide"
xdg-open index.html
EOF
}

cmd_tok_tools_build() { cat <<EOF
cd "$WORKSPACE/tok-tools"
sh build.sh
EOF
}
cmd_tok_tools_test() { cat <<EOF
cd "$WORKSPACE/tok-tools"
python3 tests/run_tests.py
EOF
}

cmd_risky_build() { cat <<EOF
cd "$WORKSPACE/risky-riscv-emulator"
cargo build --release
EOF
}
cmd_risky_gui() { cat <<EOF
cd "$WORKSPACE/risky-riscv-emulator"
cargo run --release -p rv64-emu-gui
EOF
}
cmd_risky_boot_linux() { cat <<EOF
cd "$WORKSPACE/risky-riscv-emulator"
./target/release/rv64-emu --kernel --bootargs "console=ttyS0 root=/dev/vda rw" --disk "\${RISKY_DISK:-$WORKSPACE/riscV/disk-riscv.img}" --max-instructions 2000000000 "$KERNEL_IMAGE"
EOF
}
cmd_risky_boot_rustos() { cat <<EOF
cd "$WORKSPACE/risky-riscv-emulator"
./target/release/rv64-emu --kernel --disk "\${RISKY_DISK:-$WORKSPACE/riscV/disk-riscv.img}" --max-instructions 2000000000 "\${RISKY_KERNEL:-$WORKSPACE/riscV/rustos-kernel}"
EOF
}
# GUI variants (Erin 2026-12-21): the risky GUI takes no kernel/disk
# CLI args, so seed a named machine into its machines.json (other
# machines preserved), make it active, then open the GUI on it.
# Press Run in the GUI to boot.
cmd_risky_boot_linux_gui() { cat <<EOF
python3 "$WORKSPACE/agent-server/erin-menu/seed_risky_gui.py" linux "$KERNEL_IMAGE" "\${RISKY_DISK:-$WORKSPACE/riscV/disk-riscv.img}"
cd "$WORKSPACE/risky-riscv-emulator"
cargo run --release -p rv64-emu-gui
EOF
}
cmd_risky_boot_rustos_gui() { cat <<EOF
python3 "$WORKSPACE/agent-server/erin-menu/seed_risky_gui.py" rustos "\${RISKY_KERNEL:-$WORKSPACE/riscV/rustos-kernel}" "\${RISKY_DISK:-$WORKSPACE/riscV/disk-riscv.img}"
cd "$WORKSPACE/risky-riscv-emulator"
cargo run --release -p rv64-emu-gui
EOF
}
cmd_risky_test() { cat <<EOF
cd "$WORKSPACE/risky-riscv-emulator"
cargo test --workspace $EXTRA
EOF
}

cmd_rustv_build() { cat <<EOF
cd "$WORKSPACE/rustv"
sh scripts/build-ordered.sh
EOF
}
cmd_rustv_boot() { cat <<EOF
cd "$WORKSPACE/rustv"
sh run-qemu.sh
EOF
}
cmd_rustv_test() { cat <<EOF
cd "$WORKSPACE/rustv"
cargo test --workspace $EXTRA
EOF
}

RUSTOS_STATIC='CARGO_TARGET_RISCV64GC_UNKNOWN_LINUX_MUSL_LINKER=riscv64-linux-musl-gcc RUSTFLAGS="-C target-feature=+crt-static" cargo build --release --target riscv64gc-unknown-linux-musl'
cmd_rustos_build_launcher() { cat <<EOF
export PATH="$MUSL_BIN:\$PATH"
cd "$WORKSPACE/rustos"
for c in rust-init rust-compositor rust-shell rust-terminal; do echo "== \$c"; (cd \$c && $RUSTOS_STATIC) || break; done; echo BUILD_DONE
sh rust-initramfs/scripts/new-rootfs.sh /tmp/rustos-rootfs
cp rust-initramfs/rootfs/etc/rust-init/services-launcher.toml /tmp/rustos-rootfs/etc/rust-init/services.toml
cp rust-init/target/riscv64gc-unknown-linux-musl/release/rust-init rust-init/target/riscv64gc-unknown-linux-musl/release/rust-seat rust-init/target/riscv64gc-unknown-linux-musl/release/initctl /tmp/rustos-rootfs/bin/
cp rust-compositor/target/riscv64gc-unknown-linux-musl/release/rust-compositor rust-shell/target/riscv64gc-unknown-linux-musl/release/rust-shell rust-terminal/target/riscv64gc-unknown-linux-musl/release/rust-terminal /tmp/rustos-rootfs/bin/
sh rust-initramfs/scripts/fetch-busybox.sh --target riscv64 --out /tmp/rustos-rootfs/bin/busybox
cd rust-initramfs && cargo run --release -- check --rootfs /tmp/rustos-rootfs && cargo run --release -- build --rootfs /tmp/rustos-rootfs --out /tmp/initramfs.cpio && cargo run --release -- list --archive /tmp/initramfs.cpio; echo PACK_DONE
EOF
}
cmd_rustos_boot_launcher() { cat <<EOF
qemu-system-riscv64 -machine virt -m 512M -kernel "$KERNEL_IMAGE" -initrd /tmp/initramfs.cpio -append "console=ttyS0" -device virtio-gpu-pci -device virtio-keyboard-pci -device virtio-mouse-pci -display gtk -serial stdio
EOF
}
cmd_rustos_build_desktop() { cat <<EOF
export PATH="$MUSL_BIN:\$PATH"
cd "$WORKSPACE/rustos"
for c in rust-init rust-services rust-shell-host; do echo "== \$c"; (cd \$c && $RUSTOS_STATIC) || break; done; echo BUILD_DONE
cd "$WORKSPACE/tok-ui/runtime" && sh build-riscv.sh
cd "$WORKSPACE/rustos"
sh rust-initramfs/scripts/new-rootfs.sh /tmp/rustos-rootfs "$WORKSPACE/tok-ui/runtime"
cp rust-init/target/riscv64gc-unknown-linux-musl/release/rust-init rust-init/target/riscv64gc-unknown-linux-musl/release/rust-seat rust-init/target/riscv64gc-unknown-linux-musl/release/initctl /tmp/rustos-rootfs/bin/
cp rust-services/target/riscv64gc-unknown-linux-musl/release/rust-services rust-shell-host/target/riscv64gc-unknown-linux-musl/release/rust-shell-host /tmp/rustos-rootfs/bin/
cp "$WORKSPACE/tok-ui/runtime/tok-ui-runtime" /tmp/rustos-rootfs/bin/tok-ui-runtime
sh rust-initramfs/scripts/fetch-busybox.sh --target riscv64 --out /tmp/rustos-rootfs/bin/busybox
cd rust-initramfs && cargo run --release -- check --rootfs /tmp/rustos-rootfs && cargo run --release -- build --rootfs /tmp/rustos-rootfs --out /tmp/initramfs.cpio && cargo run --release -- list --archive /tmp/initramfs.cpio; echo PACK_DONE
EOF
}
cmd_rustos_boot_desktop() { cat <<EOF
qemu-system-riscv64 -machine virt -m 2G -kernel "$KERNEL_IMAGE" -initrd /tmp/initramfs.cpio -append "console=ttyS0" -device virtio-gpu-pci -device virtio-keyboard-pci -device virtio-mouse-pci -display gtk -serial stdio
EOF
}
cmd_rustos_test() { cat <<EOF
cd "$WORKSPACE/rustos"
for c in rust-init rust-compositor rust-shell rust-terminal rust-initramfs rust-services rust-shell-host; do echo "== \$c"; (cd \$c && cargo test) || break; done
EOF
}

cmd_rustyide_build() { cat <<EOF
cd "$WORKSPACE/RustyIDE"
cargo build --release -p rustide
EOF
}
cmd_rustyide_run() { cat <<EOF
cd "$WORKSPACE/RustyIDE"
cargo run --release -p rustide $EXTRA
EOF
}
cmd_rustyide_test() { cat <<EOF
cd "$WORKSPACE/RustyIDE"
cargo test --workspace $EXTRA
EOF
}

cmd_gist_build() { cat <<EOF
cd "$GIST_DIR"
mkdir -p build
wayland-scanner client-header /usr/share/wayland-protocols/stable/xdg-shell/xdg-shell.xml build/xdg-shell-client-protocol.h
wayland-scanner private-code /usr/share/wayland-protocols/stable/xdg-shell/xdg-shell.xml build/xdg-shell-protocol.c
python3 "$WORKSPACE/tok-lang/tokc.py" main.tok --target x86_64 -o build/browser.s
clang -I build build/browser.s build/xdg-shell-protocol.c wayland_shm_shim.c curl_shim.c image_shim.c -o build/browser \$(pkg-config --cflags --libs wayland-client xkbcommon libcurl) -lm
EOF
}
cmd_gist_run() { cat <<EOF
cd "$GIST_DIR"
./build/browser $EXTRA
EOF
}
cmd_gist_test() { cat <<EOF
cd "$GIST_DIR"
python3 "$WORKSPACE/tok-lang/tokc.py" tests/render_harness.tok --target x86_64 --exe -o /tmp/harness && /tmp/harness.elf
EOF
}

cmd_agent_server_run() { cat <<EOF
cd "$WORKSPACE/agent-server"
node server.js
EOF
}
cmd_agent_server_health() { cat <<EOF
curl -s http://\$(tailscale ip -4):8766/health; echo
EOF
}
cmd_agent_server_status() { cat <<EOF
systemctl --user status agent-server --no-pager
EOF
}
cmd_agent_server_test() { cat <<EOF
cd "$WORKSPACE/agent-server"
for t in tests/test_*.js; do echo "== \$t"; node --test "\$t" || break; done
EOF
}

# ---------------------------------------------------------------- machinery

EXTRA=""
DRY_RUN=0

# ---- verdict banners (Erin 2026-12-20) --------------------------------
# Colours when stdout is a terminal, or when forced (clubhouse Run panel
# sets ERIN_COLOR=always and renders the ANSI safely). NO_COLOR wins.
ERIN_START=$SECONDS
ERIN_LABEL="erin.sh"
ERIN_HEARTBEAT_PID=""
if [ -n "${NO_COLOR:-}" ] || [ "${ERIN_COLOR:-}" = "never" ]; then
  C_OK=""; C_BAD=""; C_RUN=""; C_CMD=""; C_OFF=""
elif [ -t 1 ] || [ "${ERIN_COLOR:-}" = "always" ] || [ -n "${FORCE_COLOR:-}" ]; then
  C_OK=$'\033[1;32m'; C_BAD=$'\033[1;31m'; C_RUN=$'\033[1;36m'
  C_CMD=$'\033[36m'; C_OFF=$'\033[0m'
else
  C_OK=""; C_BAD=""; C_RUN=""; C_CMD=""; C_OFF=""
fi
# Ask child tools for their own terminal colours too (cargo/git/etc
# normally switch colour off when piped into the Run panel).
if [ -n "$C_OFF" ]; then
  export FORCE_COLOR="${FORCE_COLOR:-1}" CLICOLOR_FORCE="${CLICOLOR_FORCE:-1}"
  export CARGO_TERM_COLOR="${CARGO_TERM_COLOR:-always}"
  export TERM="${TERM:-xterm-256color}"
fi

fmt_elapsed() { # seconds -> 3s / 1m05s / 1h02m03s
  local t="$1"
  if [ "$t" -lt 60 ]; then printf '%ss' "$t"
  elif [ "$t" -lt 3600 ]; then printf '%dm%02ds' $((t/60)) $((t%60))
  else printf '%dh%02dm%02ds' $((t/3600)) $(((t%3600)/60)) $((t%60)); fi
}

print_running() { # label
  printf '%s▶ RUNNING: %s — started %s (Ctrl-C to stop)%s\n' \
    "$C_RUN" "$1" "$(date +%H:%M:%S)" "$C_OFF"
}

print_verdict() { # exit-code label [elapsed-seconds]
  local code="$1" label="$2" elapsed="${3:-$((SECONDS-ERIN_START))}"
  if [ "$code" -eq 0 ]; then
    printf '%s✅ COMPLETED SUCCESS!!! — %s (exit 0, %s)%s\n' \
      "$C_OK" "$label" "$(fmt_elapsed "$elapsed")" "$C_OFF"
  else
    printf '%s❌ COMPLETELY FAILED!!! — %s (exit %s, %s)%s\n' \
      "$C_BAD" "$label" "$code" "$(fmt_elapsed "$elapsed")" "$C_OFF"
  fi
}

# A silent build must not look hung: a heartbeat line every
# ERIN_HEARTBEAT_SECS (default 30, 0 disables) while a non-interactive
# action runs. Killed and waited before the verdict, so the verdict
# is always the last line.
start_heartbeat() { # label
  local every="${ERIN_HEARTBEAT_SECS:-30}"
  case "$every" in ''|*[!0-9]*) every=30 ;; esac
  [ "$every" -gt 0 ] || return 0
  (
    trap 'kill $! 2>/dev/null; exit 0' TERM INT
    while true; do
      sleep "$every" & wait $!
      printf '%s⏳ still running: %s — %s elapsed, not hung (Ctrl-C to stop)%s\n' \
        "$C_RUN" "$1" "$(fmt_elapsed $((SECONDS-ERIN_START)))" "$C_OFF" >&2
    done
  ) &
  ERIN_HEARTBEAT_PID=$!
}
stop_heartbeat() {
  if [ -n "$ERIN_HEARTBEAT_PID" ]; then
    kill "$ERIN_HEARTBEAT_PID" 2>/dev/null
    wait "$ERIN_HEARTBEAT_PID" 2>/dev/null
    ERIN_HEARTBEAT_PID=""
  fi
}

fn_name() { echo "cmd_$(echo "$1" | tr '-' '_')_$(echo "$2" | tr '-' '_')"; }

action_commands() { # repo action -> command lines on stdout
  local fn
  fn="$(fn_name "$1" "$2")"
  if declare -F "$fn" >/dev/null; then "$fn"; else return 1; fi
}

run_action() { # repo action
  local repo="$1" action="$2" dir line
  dir="$(repo_dir "$repo")" || { echo "erin.sh: unknown repo '$repo'" >&2; return 2; }
  if [ "$action" = "show" ]; then
    local a
    for a in $(repo_field "$repo" 4); do
      [ "$a" = "show" ] && continue
      echo "# $repo $a"
      if [ "$a" = "pull" ]; then echo "git -C \"$dir\" pull --ff-only"
      elif [ "$a" = "pull-all" ]; then echo "# ff-only pull of every repo above; dirty/diverged/missing skipped + reported"
      else action_commands "$repo" "$a"; fi
      echo
    done
    return 0
  fi
  if [ "$action" = "pull" ]; then do_pull "$repo"; return $?; fi
  if [ "$action" = "pull-all" ]; then
    # Joel has sync-all-repos.sh on the box (unverified here); this is the
    # safe equivalent: ff-only per repo, dirty/diverged/missing reported
    # and skipped, never forced. Exit 1 if anything was skipped.
    local row rid failed=0
    for row in "${REPOS[@]}"; do
      rid="${row%%|*}"
      [ "$rid" = "all" ] && continue
      echo "== $rid"
      local pull_start=$SECONDS
      if do_pull "$rid"; then
        print_verdict 0 "$rid pull" $((SECONDS-pull_start))
      else
        print_verdict 1 "$rid pull" $((SECONDS-pull_start)); failed=1
      fi
    done
    [ "$failed" -eq 0 ] && echo "erin.sh: pull-all clean" || echo "erin.sh: pull-all done, some repos skipped (see above)" >&2
    return "$failed"
  fi
  if ! action_commands "$repo" "$action" >/dev/null; then
    echo "erin.sh: repo '$repo' has no action '$action' (have: $(repo_field "$repo" 4))" >&2
    return 2
  fi
  if [ "$DRY_RUN" -eq 0 ] && [ ! -d "$dir" ]; then
    echo "erin.sh: $dir does not exist — clone it first (see README)" >&2
    return 1
  fi
  while IFS= read -r line; do
    [ -n "$line" ] || continue
    printf '%s+ %s%s\n' "$C_CMD" "$line" "$C_OFF"
    if [ "$DRY_RUN" -eq 0 ]; then
      eval "$line" || { echo "erin.sh: command failed (exit $?), stopping" >&2; return 1; }
    fi
  done <<EOF2
$(action_commands "$repo" "$action")
EOF2
}

# Untracked build output never blocks a pull: target/ & friends at any
# depth (pluto's target/ refused a pull on-box 2026-12-19; builds/
# added for rustv's built kernel in builds/), *.bak-box
# backups (rustos initramfs .bak-box copies blocked pull-all the same
# day), and built runtime/*-runtime binaries (tok-ui's
# runtime/tok-ui-runtime). Deliberately narrow: arbitrary untracked
# binaries still block, as do modified tracked files and real
# untracked source files.
is_build_artifact() { # path
  case "/$1" in
    */target|*/target/*|*/build|*/build/*|*/builds|*/builds/*|\
    */dist|*/dist/*|\
    */node_modules|*/node_modules/*|*/__pycache__|*/__pycache__/*) return 0 ;;
    *.bak-box|*.bak-box/*) return 0 ;;
    */runtime/*-runtime)
      # direct child of runtime/ only, not nested deeper
      case "/$1" in
        */runtime/*/*) return 1 ;;
        *) return 0 ;;
      esac ;;
    *) return 1 ;;
  esac
}

# Mode-only tracked change: content identical to HEAD in both index
# and worktree, only the executable bit differs. Scripts land 644 via
# snapshot pushes, Erin chmods +x on the box, and git then counts
# them modified forever (pluto/tok-tools/rustv pull-all blockers
# 2026-12-19). Those never block. Any content difference — even one
# line, even with a mode change too — still blocks. Verified by blob
# hash, not line counts, so binary files are handled too.
is_mode_only() { # dir path
  local head_blob index_blob work_hash
  [ -f "$1/$2" ] && [ ! -L "$1/$2" ] || return 1
  head_blob="$(git -C "$1" rev-parse -q --verify "HEAD:$2" 2>/dev/null)" || return 1
  index_blob="$(git -C "$1" rev-parse -q --verify ":$2" 2>/dev/null)" || return 1
  [ "$index_blob" = "$head_blob" ] || return 1
  work_hash="$(git -C "$1" hash-object --path="$2" -- "$2" 2>/dev/null)" || return 1
  [ "$work_hash" = "$head_blob" ]
}

mode_only_paths() { # dir -> tracked paths with mode-only changes
  local line path
  git -C "$1" status --porcelain --untracked-files=no | while IFS= read -r line; do
    case "${line:0:2}" in
      " M"|"M "|"MM") ;;
      *) continue ;;
    esac
    path="${line:3}"
    path="${path%\"}"; path="${path#\"}"
    if is_mode_only "$1" "$path"; then printf '%s\n' "$path"; fi
  done
}

# Tracked but gitignored = declared build output that got committed
# anyway (gist build/browser + build/browser.s, .gitignore has
# build/ — every rebuild modified them and pull refused twice
# 2026-12-21). The repo itself says these are generated, so a local
# modification/deletion never blocks; do_pull discards it before
# pulling (git alone would refuse if upstream touched the file).
# A tracked file the repo does NOT ignore still blocks, even inside
# target/ or builds/ — that safety choice stands.
is_ignored_tracked() { # dir path
  git -C "$1" check-ignore -q --no-index -- "$2" 2>/dev/null
}

ignored_tracked_paths() { # dir -> modified/deleted tracked-but-ignored paths
  local line path
  git -C "$1" status --porcelain --untracked-files=no | while IFS= read -r line; do
    case "${line:0:2}" in
      " M"|"M "|"MM"|" D"|"D "|"MD") ;;
      *) continue ;;
    esac
    path="${line:3}"
    path="${path%\"}"; path="${path#\"}"
    if is_ignored_tracked "$1" "$path"; then printf '%s\n' "$path"; fi
  done
}

blocking_status() { # dir -> porcelain lines that block a pull
  local line path
  # Two passes, so git skips artifact trees during the scan instead of
  # listing every file in them: the old single -uall pass enumerated
  # pluto's whole target/ (100k+ files, then a bash loop over each)
  # and pull-all appeared hung on-box 2026-12-19.
  # Pass 1: tracked changes only, NO excludes — a modified tracked
  # file blocks even inside target/ & friends, unless the repo
  # gitignores it (declared build output, see is_ignored_tracked).
  # Pass 2: untracked only (-uall so crates/x/target/ doesn't collapse
  # to "?? crates/"), with pathspec excludes so git never descends
  # into artifact dirs. is_build_artifact stays as belt-and-braces for
  # shapes the globs miss (e.g. a plain file named "target").
  {
    git -C "$1" status --porcelain --untracked-files=no
    git -C "$1" status --porcelain --untracked-files=all -- . \
      ':(exclude,glob)**/target/**' ':(exclude,glob)**/build/**' \
      ':(exclude,glob)**/builds/**' ':(exclude,glob)**/dist/**' \
      ':(exclude,glob)**/node_modules/**' \
      ':(exclude,glob)**/__pycache__/**' \
      ':(exclude,glob)**/*.bak-box' ':(exclude,glob)**/*.bak-box/**' \
      ':(exclude,glob)**/runtime/*-runtime' \
      | grep '^??' || true
  } | while IFS= read -r line; do
    path="${line:3}"
    path="${path##* -> }"
    path="${path%\"}"; path="${path#\"}"
    if [ "${line:0:2}" = "??" ] && is_build_artifact "$path"; then
      continue
    fi
    case "${line:0:2}" in
      " M"|"M "|"MM")
        if is_mode_only "$1" "$path"; then continue; fi
        if is_ignored_tracked "$1" "$path"; then continue; fi ;;
      " D"|"D "|"MD")
        if is_ignored_tracked "$1" "$path"; then continue; fi ;;
    esac
    printf '%s\n' "$line"
  done
}

# Tracked shell scripts land 644 via snapshot pushes; make them
# executable after every pull/clone so Erin never chmods by hand
# ("yeah if u dont make em excutable then i gotta do it", 2026-12-19).
# Only tracked *.sh; failures are reported, never fatal. The mode
# diff this creates vs upstream is mode-only, so it never blocks the
# next pull (see is_mode_only / do_pull).
make_scripts_executable() { # repo dir
  local f n=0 failed=0
  while IFS= read -r -d '' f; do
    if chmod +x "$2/$f" 2>/dev/null; then n=$((n+1)); else failed=$((failed+1)); fi
  done < <(git -C "$2" ls-files -z -- '*.sh')
  [ "$n" -gt 0 ] && echo "+ chmod +x $n tracked .sh files in $1"
  [ "$failed" -gt 0 ] && echo "erin.sh: warning: chmod +x failed on $failed tracked .sh files in $1" >&2
  return 0
}

do_pull() { # repo — fast-forward only, refuse dirty/diverged
  local repo="$1" dir
  dir="$(repo_dir "$repo")" || return 2
  printf '%s+ git -C "%s" pull --ff-only%s\n' "$C_CMD" "$dir" "$C_OFF"
  [ "$DRY_RUN" -eq 1 ] && return 0
  if [ ! -d "$dir/.git" ]; then
    local url
    if [ ! -e "$dir" ] && url="$(clone_url "$repo")"; then
      echo "+ git clone $url \"$dir\""
      git clone "$url" "$dir" || return 1
      echo "erin.sh: $repo cloned at $(git -C "$dir" log --oneline -1)"
      make_scripts_executable "$repo" "$dir"
      return 0
    fi
    echo "erin.sh: $dir is not a git checkout — not pulling" >&2
    return 1
  fi
  local blockers
  blockers="$(blocking_status "$dir")"
  if [ -n "$blockers" ]; then
    echo "erin.sh: $repo has uncommitted changes — refusing to pull. Commit/stash first, or just run the action." >&2
    printf '%s\n' "$blockers" | head -10 >&2
    return 1
  fi
  # Mode-only changes don't block us, but git itself refuses an ff
  # pull that would overwrite them (verified: local +x + upstream
  # edit to same file = "local changes would be overwritten").
  # Content is identical to HEAD, so resetting them loses nothing:
  # record which were executable, reset, pull, re-apply.
  local mode_paths=() exec_paths=() p
  while IFS= read -r p; do
    [ -n "$p" ] || continue
    mode_paths+=("$p")
    [ -x "$dir/$p" ] && exec_paths+=("$p")
  done <<EOF
$(mode_only_paths "$dir")
EOF
  if [ "${#mode_paths[@]}" -gt 0 ]; then
    echo "+ git -C \"$dir\" restore --staged --worktree -- ${mode_paths[*]} (mode-only, content identical)"
    git -C "$dir" restore --staged --worktree -- "${mode_paths[@]}" || {
      echo "erin.sh: warning: could not reset mode-only files in $repo; pull may refuse" >&2
    }
  fi
  # Tracked-but-gitignored build output (gist build/browser*):
  # discard local rebuilds before pulling, or git refuses the ff
  # when upstream touched the same generated file. Printed, never
  # silent — Erin sees exactly what was thrown away.
  local ignored_paths=()
  while IFS= read -r p; do
    [ -n "$p" ] || continue
    ignored_paths+=("$p")
  done <<EOF
$(ignored_tracked_paths "$dir")
EOF
  if [ "${#ignored_paths[@]}" -gt 0 ]; then
    echo "+ git -C \"$dir\" restore --staged --worktree -- ${ignored_paths[*]} (gitignored build output, local rebuild discarded)"
    git -C "$dir" restore --staged --worktree -- "${ignored_paths[@]}" || {
      echo "erin.sh: warning: could not discard gitignored build output in $repo; pull may refuse" >&2
    }
  fi
  if ! git -C "$dir" pull --ff-only; then
    # put the executable bits back the way we found them
    for p in "${exec_paths[@]}"; do [ -e "$dir/$p" ] && chmod +x "$dir/$p" 2>/dev/null; done
    echo "erin.sh: pull refused (diverged or no upstream) — no commits pulled." >&2
    return 1
  fi
  echo "erin.sh: $repo now at $(git -C "$dir" log --oneline -1)"
  for p in "${exec_paths[@]}"; do [ -e "$dir/$p" ] && chmod +x "$dir/$p" 2>/dev/null; done
  make_scripts_executable "$repo" "$dir"
}

list_json() {
  local row id dir label actions a first_repo=1 first_action
  printf '{\n  "workspace": "%s",\n  "repos": [\n' "$WORKSPACE"
  for row in "${REPOS[@]}"; do
    id="$(echo "$row" | cut -d'|' -f1)"
    dir="$(repo_dir "$id")"
    label="$(repo_field "$id" 3)"
    actions="$(repo_field "$id" 4)"
    [ "$first_repo" -eq 1 ] || printf ',\n'
    first_repo=0
    printf '    {"id": "%s", "dir": "%s", "label": "%s", "actions": [' "$id" "$dir" "$label"
    first_action=1
    for a in $actions; do
      [ "$first_action" -eq 1 ] || printf ', '
      first_action=0
      printf '{"name": "%s", "invoke": "erin.sh %s %s", "dry_run": "erin.sh %s %s --dry-run"}' "$a" "$id" "$a" "$id" "$a"
    done
    printf ']}'
  done
  printf '\n  ]\n}\n'
}

usage() {
  cat <<'EOF'
erin.sh — one script for every repo on Joel's box

  ./erin.sh                              interactive menu (pick repo -> pull -> pick action)
  ./erin.sh <repo> <action> [--pull] [--dry-run] [-- extra args...]
  ./erin.sh <repo> show                  print every command for a repo, run nothing
  ./erin.sh --list                       JSON repo/action table (for the clubhouse)
  ./erin.sh --help

Examples:
  ./erin.sh rustos boot-desktop          boot the mockup desktop in QEMU (2G)
  ./erin.sh pluto run --pull             pull pluto, then run it
  ./erin.sh tok-js run -- file.js        run a JS file
  ./erin.sh risky gui                    risky GUI
  ./erin.sh gist run -- https://news.ycombinator.com

Never pushes, never deletes. Pull is fast-forward only and refuses
a dirty tree. Every command echoes before it runs.
EOF
}

interactive() {
  local i=1 row id choice action dir
  echo "Which repo?"
  for row in "${REPOS[@]}"; do
    printf '  %2d) %-16s %s\n' "$i" "$(echo "$row" | cut -d'|' -f1)" "$(echo "$row" | cut -d'|' -f3)"
    i=$((i + 1))
  done
  printf 'Number (q to quit): '
  read -r choice || return 0
  [ "$choice" = "q" ] && return 0
  id="$(printf '%s\n' "${REPOS[@]}" | sed -n "${choice}p" | cut -d'|' -f1)"
  [ -n "$id" ] || { echo "erin.sh: no repo #$choice" >&2; return 2; }
  dir="$(repo_dir "$id")"
  echo "== $id  ($dir)"
  do_pull "$id" || echo "(pull skipped/refused — continuing to actions anyway)"
  echo "What do you want to do?"
  i=1
  for action in $(repo_field "$id" 4); do
    printf '  %2d) %s\n' "$i" "$action"
    i=$((i + 1))
  done
  printf 'Number (q to quit): '
  read -r choice || return 0
  [ "$choice" = "q" ] && return 0
  action="$(repo_field "$id" 4 | tr ' ' '\n' | sed -n "${choice}p")"
  [ -n "$action" ] || { echo "erin.sh: no action #$choice" >&2; return 2; }
  run_action "$id" "$action"
}

main() {
  local repo="" action="" do_pull_first=0
  while [ $# -gt 0 ]; do
    case "$1" in
      --help|-h) usage; return 0 ;;
      --list) list_json; return 0 ;;
      --dry-run) DRY_RUN=1; shift ;;
      --pull) do_pull_first=1; shift ;;
      --) shift; EXTRA="$*"; break ;;
      -*) echo "erin.sh: unknown flag $1" >&2; usage >&2; return 2 ;;
      *)
        if [ -z "$repo" ]; then repo="$1";
        elif [ -z "$action" ]; then action="$1";
        else echo "erin.sh: extra argument '$1' (put run args after --)" >&2; return 2; fi
        shift ;;
    esac
  done
  if [ -z "$repo" ]; then
    ERIN_LABEL="erin.sh menu"
    interactive; return $?
  fi
  if [ -z "$action" ]; then
    echo "erin.sh: $repo actions: $(repo_field "$repo" 4)" >&2
    return 2
  fi
  ERIN_LABEL="$repo $action"
  [ "$DRY_RUN" -eq 1 ] && ERIN_LABEL="$ERIN_LABEL (dry-run)"
  print_running "$ERIN_LABEL"
  start_heartbeat "$ERIN_LABEL"
  if [ "$do_pull_first" -eq 1 ] && [ "$action" != "pull" ]; then
    local pull_start=$SECONDS
    if do_pull "$repo"; then
      print_verdict 0 "$repo pull" $((SECONDS-pull_start))
    else
      print_verdict 1 "$repo pull" $((SECONDS-pull_start))
      return 1
    fi
  fi
  run_action "$repo" "$action"
}

# Top-level wrapper: the verdict is ALWAYS the last line (except
# --list, which must stay machine-readable JSON, and --help).
case " $* " in
  *" --list "*) main "$@"; exit $? ;;
esac
trap 'stop_heartbeat; print_verdict 130 "$ERIN_LABEL (interrupted)"; exit 130' INT
trap 'stop_heartbeat; print_verdict 143 "$ERIN_LABEL (terminated)"; exit 143' TERM
main "$@"
_erin_code=$?
stop_heartbeat
print_verdict "$_erin_code" "$ERIN_LABEL"
exit "$_erin_code"
