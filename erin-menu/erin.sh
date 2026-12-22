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
#   - pull is fast-forward only; tracked content changes or a diverged
#     branch = refuse + report. Untracked files never block by
#     themselves (disk-riscv.img, Cargo.lock, new source — Erin
#     2026-12-22); the one exception is an untracked path the incoming
#     pull would overwrite, checked after fetch, which refuses with
#     the path named. Mode-only tracked changes (executable bit,
#     content identical) never block either.
#   - after a pull/clone, tracked *.sh files are made executable, so
#     scripts that land 644 never need a manual chmod
#   - every command is echoed before it runs; --dry-run only echoes
#   - every run starts with RUNNING and ends, as the LAST line, with
#     COMPLETED SUCCESS!!! or COMPLETELY FAILED!!! + exit code + elapsed
#     (round BF: no command line may mask its own failure behind a
#     trailing echo/loop-break — health, rustos build/test, and the
#     agent-server test loop all verdict-ed SUCCESS on failure)
#     (Erin 2026-12-20: no guessing whether it hung, is building, or is
#     done). --list stays pure JSON for the clubhouse, no banner.
#   - Ctrl-C stops the current action, nothing is left half-scripted
#   - extra args after -- and workspace paths are shell-quoted before
#     they reach the eval'd command lines (round BF): an arg like
#     '$(...)' or 'a b' is one literal argument, never code
#   - round BH: extra args an action cannot take refuse instead of
#     being silently dropped (pluto build -- --release built
#     without it, verdict SUCCESS); menu choices 08/09 no longer
#     die as bad octal; --list/--help/--dry-run/--pull with stray
#     or missing repo/action refuse; --list JSON escapes control
#     characters; pull restores use literal pathspecs
#   - round BL: set-but-empty/bogus env refuses instead of silently
#     defaulting (ERIN_WORKSPACE="" pulled the default workspace),
#     dry-run pull-all says nothing was pulled and a
#     stray bare -- refuses, relative workspace paths absolutise
#   - round BJ: repo/action must be a listed pair — pull/pull-all/
#     show used to bypass the action list (pluto pull-all pulled
#     EVERY repo, all pull pulled the workspace itself); --pull
#     refuses with show/pull/pull-all (show runs nothing, the
#     others already pull); duplicate --pull/--dry-run refuse;
#     the menu no longer pre-pulls the workspace for "all" so a tracked
#     file named '*' cannot discard other files
#
# Paths: repos live under $ERIN_WORKSPACE (default /media/infektedpc/1TB/Workspace).
# gist-browser lives at $ERIN_GIST (default $WORKSPACE/gist-browser;
# ~/gist on the box is not a git checkout, so it never pulled).
# Every command below was verified against the repo's README/build scripts
# on 2026-12-19; see README.md beside this script for the source of each.
set -u

# Round BL: set-but-empty env is a typo, not "use the default" —
# ERIN_WORKSPACE="" used to pull /media/... anyway. Refuse early;
# the verdict wrapper below still prints FAILED as the last line
# (ERIN_ENV_ERROR is checked in main, after the banner machinery).
ERIN_ENV_ERROR=""
for _v in ERIN_WORKSPACE ERIN_GIST RISKY_DISK RISKY_KERNEL; do
  if [ -n "${!_v+x}" ] && [ -z "${!_v}" ]; then
    ERIN_ENV_ERROR="$_v is set but empty — unset it or give a path"
  fi
done
case "${ERIN_COLOR:-}" in
  ''|always|never|auto) ;;
  *) ERIN_ENV_ERROR="ERIN_COLOR must be always, never or auto (not '$ERIN_COLOR')" ;;
esac
case "${ERIN_HEARTBEAT_SECS:-}" in
  ''|*[!0-9]*) [ -z "${ERIN_HEARTBEAT_SECS:-}" ] || \
    ERIN_ENV_ERROR="ERIN_HEARTBEAT_SECS must be seconds (digits, 0 disables)" ;;
esac
_hb="${ERIN_HEARTBEAT_SECS:-}"; [ "${#_hb}" -le 6 ] || \
  ERIN_ENV_ERROR="ERIN_HEARTBEAT_SECS is implausibly large"
WORKSPACE="${ERIN_WORKSPACE:-/media/infektedpc/1TB/Workspace}"
GIST_DIR="${ERIN_GIST:-$WORKSPACE/gist-browser}"
# Round BL: a relative workspace broke every later cd line (they
# re-cd from inside a repo). Absolutise once, strip trailing slash.
case "$WORKSPACE" in /*) ;; *) WORKSPACE="$PWD/$WORKSPACE" ;; esac
case "$GIST_DIR" in /*) ;; *) GIST_DIR="$PWD/$GIST_DIR" ;; esac
[ "$WORKSPACE" != "/" ] && WORKSPACE="${WORKSPACE%/}"
[ "$GIST_DIR" != "/" ] && GIST_DIR="${GIST_DIR%/}"
MUSL_BIN="/opt/riscv64-linux-musl-cross/bin"
KERNEL_IMAGE="$WORKSPACE/riscvlinux/linux/arch/riscv/boot/Image"
# Round BF: command lines below are eval'd, with $WORKSPACE baked in
# as literal text. A workspace path containing $(...), a quote, or a
# backtick would execute/break inside cd "...". Bake in %q-quoted
# forms instead; a legal-but-weird path stays a path.
QW="$(printf '%q' "$WORKSPACE")"
QG="$(printf '%q' "$GIST_DIR")"
QK="$(printf '%q' "$KERNEL_IMAGE")"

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
cd $QW/pluto
cargo build --release -p pluto-browser
EOF
}
cmd_pluto_run() { cat <<EOF
cd $QW/pluto
cargo run --release -p pluto-browser $EXTRA
EOF
}
cmd_pluto_test() { cat <<EOF
cd $QW/pluto
cargo test --workspace $EXTRA
EOF
}
cmd_pluto_gate() { cat <<EOF
cd $QW/pluto
sh scripts/run-gate.sh $EXTRA
EOF
}

cmd_tok_js_build() { cat <<EOF
cd $QW/tok-js
sh build.sh
EOF
}
cmd_tok_js_run() { cat <<EOF
cd $QW/tok-js
./tok-js.elf $EXTRA
EOF
}
cmd_tok_js_test() { cat <<EOF
cd $QW/tok-js
python3 tests/run.py
python3 tests/runtime/run.py
EOF
}
cmd_tok_js_bench() { cat <<EOF
cd $QW/tok-js
python3 bench/run.py
EOF
}

cmd_tok_lang_hello() { cat <<EOF
cd $QW/tok-lang
python3 $QW/tok-lang/tokc.py examples/hello.tok --target x86_64 --elf -o /tmp/tok-hello.elf
/tmp/tok-hello.elf
EOF
}
cmd_tok_lang_test() { cat <<EOF
cd $QW/tok-lang
python3 tests/run_tests.py
EOF
}
cmd_tok_lang_selfhost() { cat <<EOF
cd $QW/tok-lang
python3 tests/run_selfhost.py
EOF
}

cmd_tok_ui_build() { cat <<EOF
cd $QW/tok-ui
bash build.sh
EOF
}
cmd_tok_ui_demo() { cat <<EOF
cd $QW/tok-ui
./tokui demo.tui --html demo.html --scene demo.json --ppm demo.ppm --w 960 --h 640
EOF
}
cmd_tok_ui_test() { cat <<EOF
cd $QW/tok-ui
python3 tests/run_tests.py
EOF
}
cmd_tok_ui_runtime() { cat <<EOF
cd $QW/tok-ui/runtime
bash build.sh
EOF
}
cmd_tok_ui_runtime_riscv() { cat <<EOF
export PATH="$MUSL_BIN:\$PATH"
cd $QW/tok-ui/runtime
sh build-riscv.sh
EOF
}

cmd_tok_native_ide_build() { cat <<EOF
cd $QW/tok-native-ide
sh build.sh
EOF
}
cmd_tok_native_ide_run() { cat <<EOF
cd $QW/tok-native-ide
./tok-ide $EXTRA
EOF
}
cmd_tok_native_ide_selftest() { cat <<EOF
cd $QW/tok-native-ide
./tok-ide --selftest
EOF
}

cmd_tok_web_ide_build() { cat <<EOF
cd $QW/tok-web-ide
python3 build.py
EOF
}
cmd_tok_web_ide_open() { cat <<EOF
cd $QW/tok-web-ide
xdg-open index.html
EOF
}

cmd_tok_tools_build() { cat <<EOF
cd $QW/tok-tools
sh build.sh
EOF
}
cmd_tok_tools_test() { cat <<EOF
cd $QW/tok-tools
python3 tests/run_tests.py
EOF
}

cmd_risky_build() { cat <<EOF
cd $QW/risky-riscv-emulator
cargo build --release
EOF
}
cmd_risky_gui() { cat <<EOF
cd $QW/risky-riscv-emulator
cargo run --release -p rv64-emu-gui
EOF
}
cmd_risky_boot_linux() { cat <<EOF
cd $QW/risky-riscv-emulator
./target/release/rv64-emu --kernel --bootargs "console=ttyS0 root=/dev/vda rw" --disk $(printf '%q' "${RISKY_DISK:-$WORKSPACE/riscV/disk-riscv.img}") --max-instructions 2000000000 $QK
EOF
}
cmd_risky_boot_rustos() { cat <<EOF
cd $QW/risky-riscv-emulator
./target/release/rv64-emu --kernel --disk $(printf '%q' "${RISKY_DISK:-$WORKSPACE/riscV/disk-riscv.img}") --max-instructions 2000000000 $(printf '%q' "${RISKY_KERNEL:-$WORKSPACE/riscV/rustos-kernel}")
EOF
}
# GUI variants (Erin 2026-12-21): the risky GUI takes no kernel/disk
# CLI args, so seed a named machine into its machines.json (other
# machines preserved), make it active, then open the GUI on it.
# Press Run in the GUI to boot.
cmd_risky_boot_linux_gui() { cat <<EOF
python3 $QW/agent-server/erin-menu/seed_risky_gui.py linux $QK $(printf '%q' "${RISKY_DISK:-$WORKSPACE/riscV/disk-riscv.img}")
cd $QW/risky-riscv-emulator
cargo run --release -p rv64-emu-gui
EOF
}
cmd_risky_boot_rustos_gui() { cat <<EOF
python3 $QW/agent-server/erin-menu/seed_risky_gui.py rustos $(printf '%q' "${RISKY_KERNEL:-$WORKSPACE/riscV/rustos-kernel}") $(printf '%q' "${RISKY_DISK:-$WORKSPACE/riscV/disk-riscv.img}")
cd $QW/risky-riscv-emulator
cargo run --release -p rv64-emu-gui
EOF
}
cmd_risky_test() { cat <<EOF
cd $QW/risky-riscv-emulator
cargo test --workspace $EXTRA
EOF
}

cmd_rustv_build() { cat <<EOF
cd $QW/rustv
sh scripts/build-ordered.sh
EOF
}
cmd_rustv_boot() { cat <<EOF
cd $QW/rustv
sh run-qemu.sh
EOF
}
cmd_rustv_test() { cat <<EOF
cd $QW/rustv
cargo test --workspace $EXTRA
EOF
}

RUSTOS_STATIC='CARGO_TARGET_RISCV64GC_UNKNOWN_LINUX_MUSL_LINKER=riscv64-linux-musl-gcc RUSTFLAGS="-C target-feature=+crt-static" cargo build --release --target riscv64gc-unknown-linux-musl'
cmd_rustos_build_launcher() { cat <<EOF
export PATH="$MUSL_BIN:\$PATH"
cd $QW/rustos
failed=0; for c in rust-init rust-compositor rust-shell rust-terminal; do echo "== \$c"; (cd \$c && $RUSTOS_STATIC) || { failed=1; break; }; done; [ "\$failed" -eq 0 ] && echo BUILD_DONE
sh rust-initramfs/scripts/new-rootfs.sh /tmp/rustos-rootfs
cp rust-initramfs/rootfs/etc/rust-init/services-launcher.toml /tmp/rustos-rootfs/etc/rust-init/services.toml
cp rust-init/target/riscv64gc-unknown-linux-musl/release/rust-init rust-init/target/riscv64gc-unknown-linux-musl/release/rust-seat rust-init/target/riscv64gc-unknown-linux-musl/release/initctl /tmp/rustos-rootfs/bin/
cp rust-compositor/target/riscv64gc-unknown-linux-musl/release/rust-compositor rust-shell/target/riscv64gc-unknown-linux-musl/release/rust-shell rust-terminal/target/riscv64gc-unknown-linux-musl/release/rust-terminal /tmp/rustos-rootfs/bin/
sh rust-initramfs/scripts/fetch-busybox.sh --target riscv64 --out /tmp/rustos-rootfs/bin/busybox
cd rust-initramfs && cargo run --release -- check --rootfs /tmp/rustos-rootfs && cargo run --release -- build --rootfs /tmp/rustos-rootfs --out /tmp/initramfs.cpio && cargo run --release -- list --archive /tmp/initramfs.cpio && echo PACK_DONE
EOF
}
cmd_rustos_boot_launcher() { cat <<EOF
qemu-system-riscv64 -machine virt -m 512M -kernel $QK -initrd /tmp/initramfs.cpio -append "console=ttyS0" -device virtio-gpu-pci -device virtio-keyboard-pci -device virtio-mouse-pci -display gtk -serial stdio
EOF
}
cmd_rustos_build_desktop() { cat <<EOF
export PATH="$MUSL_BIN:\$PATH"
cd $QW/rustos
failed=0; for c in rust-init rust-services rust-shell-host; do echo "== \$c"; (cd \$c && $RUSTOS_STATIC) || { failed=1; break; }; done; [ "\$failed" -eq 0 ] && echo BUILD_DONE
cd $QW/tok-ui/runtime && sh build-riscv.sh
cd $QW/rustos
sh rust-initramfs/scripts/new-rootfs.sh /tmp/rustos-rootfs $QW/tok-ui/runtime
cp rust-init/target/riscv64gc-unknown-linux-musl/release/rust-init rust-init/target/riscv64gc-unknown-linux-musl/release/rust-seat rust-init/target/riscv64gc-unknown-linux-musl/release/initctl /tmp/rustos-rootfs/bin/
cp rust-services/target/riscv64gc-unknown-linux-musl/release/rust-services rust-shell-host/target/riscv64gc-unknown-linux-musl/release/rust-shell-host /tmp/rustos-rootfs/bin/
cp $QW/tok-ui/runtime/tok-ui-runtime /tmp/rustos-rootfs/bin/tok-ui-runtime
sh rust-initramfs/scripts/fetch-busybox.sh --target riscv64 --out /tmp/rustos-rootfs/bin/busybox
cd rust-initramfs && cargo run --release -- check --rootfs /tmp/rustos-rootfs && cargo run --release -- build --rootfs /tmp/rustos-rootfs --out /tmp/initramfs.cpio && cargo run --release -- list --archive /tmp/initramfs.cpio && echo PACK_DONE
EOF
}
cmd_rustos_boot_desktop() { cat <<EOF
qemu-system-riscv64 -machine virt -m 2G -kernel $QK -initrd /tmp/initramfs.cpio -append "console=ttyS0" -device virtio-gpu-pci -device virtio-keyboard-pci -device virtio-mouse-pci -display gtk -serial stdio
EOF
}
cmd_rustos_test() { cat <<EOF
cd $QW/rustos
failed=0; for c in rust-init rust-compositor rust-shell rust-terminal rust-initramfs rust-services rust-shell-host; do echo "== \$c"; (cd \$c && cargo test) || { failed=1; break; }; done; [ "\$failed" -eq 0 ]
EOF
}

cmd_rustyide_build() { cat <<EOF
cd $QW/RustyIDE
cargo build --release -p rustide
EOF
}
cmd_rustyide_run() { cat <<EOF
cd $QW/RustyIDE
cargo run --release -p rustide $EXTRA
EOF
}
cmd_rustyide_test() { cat <<EOF
cd $QW/RustyIDE
cargo test --workspace $EXTRA
EOF
}

cmd_gist_build() { cat <<EOF
cd $QG
mkdir -p build
wayland-scanner client-header /usr/share/wayland-protocols/stable/xdg-shell/xdg-shell.xml build/xdg-shell-client-protocol.h
wayland-scanner private-code /usr/share/wayland-protocols/stable/xdg-shell/xdg-shell.xml build/xdg-shell-protocol.c
python3 $QW/tok-lang/tokc.py main.tok --target x86_64 -o build/browser.s
clang -I build build/browser.s build/xdg-shell-protocol.c wayland_shm_shim.c curl_shim.c image_shim.c -o build/browser \$(pkg-config --cflags --libs wayland-client xkbcommon libcurl) -lm
EOF
}
cmd_gist_run() { cat <<EOF
cd $QG
./build/browser $EXTRA
EOF
}
cmd_gist_test() { cat <<EOF
cd $QG
python3 $QW/tok-lang/tokc.py tests/render_harness.tok --target x86_64 --exe -o /tmp/harness && /tmp/harness.elf
EOF
}

cmd_agent_server_run() { cat <<EOF
cd $QW/agent-server
node server.js
EOF
}
cmd_agent_server_health() { cat <<EOF
ip=\$(tailscale ip -4 | head -1); [ -n "\$ip" ] && curl -fsS "http://\$ip:8766/health" && echo
EOF
}
cmd_agent_server_status() { cat <<EOF
systemctl --user status agent-server --no-pager
EOF
}
cmd_agent_server_test() { cat <<EOF
cd $QW/agent-server
failed=0; for t in tests/test_*.js; do echo "== \$t"; node --test "\$t" || { failed=1; break; }; done; [ "\$failed" -eq 0 ]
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
# Set by main() only when --list/--help is parsed as a real flag
# (never for args after --, which belong to the action). The old
# top-level `case " $* "` string match treated e.g.
# `gist run -- --list` as machine mode: no verdict, and the
# heartbeat was never stopped, so it held the stdout pipe open
# forever and any capture (Run panel, $(), | tail) hung.
ERIN_NO_VERDICT=0
# Round BL: NO_COLOR presence (even empty) wins per its spec;
# FORCE_COLOR=0/false/no means off, not "set, therefore colour".
if [ -n "${NO_COLOR+x}" ] || [ "${ERIN_COLOR:-}" = "never" ]; then
  C_OK=""; C_BAD=""; C_RUN=""; C_CMD=""; C_OFF=""
elif [ -t 1 ] || [ "${ERIN_COLOR:-}" = "always" ] || \
     { [ -n "${FORCE_COLOR:-}" ] && [ "$FORCE_COLOR" != "0" ] && \
       [ "$FORCE_COLOR" != "false" ] && [ "$FORCE_COLOR" != "no" ]; }; then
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
  local every="${ERIN_HEARTBEAT_SECS:-30}" # round BL: bogus refused in main
  [ "${#every}" -le 6 ] || every=30 # round BJ overflow guard
  [ "$every" -gt 0 ] || return 0
  local parent=$$
  (
    trap 'kill $! 2>/dev/null; exit 0' TERM INT
    # Round BJ: if the main script dies without stop_heartbeat
    # (SIGPIPE from `erin.sh ... | grep -q`, kill -9), this loop
    # orphaned forever holding stdout/stderr open, so pipe
    # captures (tail, $(), Run panel) never saw EOF. Die with it.
    while kill -0 "$parent" 2>/dev/null; do
      sleep "$every" & wait $!
      kill -0 "$parent" 2>/dev/null || exit 0
      printf '%s⏳ still running: %s — %s elapsed, not hung (Ctrl-C to stop)%s\n' \
        "$C_RUN" "$1" "$(fmt_elapsed $((SECONDS-ERIN_START)))" "$C_OFF" >&2
    done
  ) >&2 &
  # >&2: the heartbeat (and its sleep) must never hold stdout open,
  # or pipe captures hang waiting for EOF after the verdict.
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
  # Round BJ: pull/pull-all/show short-circuited before the action
  # list was ever checked, so any repo could pull-all (or "all"
  # could pull the workspace). Listed pairs only, every caller.
  case " $(repo_field "$repo" 4) " in
    *" $action "*) ;;
    *) echo "erin.sh: repo '$repo' has no action '$action' (have: $(repo_field "$repo" 4))" >&2
       return 2 ;;
  esac
  if [ "$action" = "show" ]; then
    local a
    for a in $(repo_field "$repo" 4); do
      [ "$a" = "show" ] && continue
      echo "# $repo $a"
      if [ "$a" = "pull" ]; then echo "git -C $(printf '%q' "$dir") pull --ff-only"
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
    local row rid failed=0 ok_list="" skip_list=""
    for row in "${REPOS[@]}"; do
      rid="${row%%|*}"
      [ "$rid" = "all" ] && continue
      echo "== $rid"
      local pull_start=$SECONDS
      if do_pull "$rid"; then
        # Round BL: dry-run pulled nothing — verdict/summary say so.
        if [ "$DRY_RUN" -eq 1 ]; then print_verdict 0 "$rid pull (dry-run)" $((SECONDS-pull_start))
        else print_verdict 0 "$rid pull" $((SECONDS-pull_start)); fi
        ok_list="$ok_list $rid"
      else
        print_verdict 1 "$rid pull" $((SECONDS-pull_start)); failed=1
        skip_list="$skip_list $rid"
      fi
    done
    # One-line summary naming the skipped repos, so Erin never has
    # to scroll the whole run to find which ones need attention.
    if [ "$failed" -eq 0 ] && [ "$DRY_RUN" -eq 1 ]; then
      echo "erin.sh: pull-all dry-run — nothing pulled; would pull:${ok_list}"
    elif [ "$failed" -eq 0 ]; then
      echo "erin.sh: pull-all clean — all pulled:${ok_list}"
    else
      echo "erin.sh: pull-all summary — pulled:${ok_list:- none}; SKIPPED:${skip_list} (see above for why)" >&2
    fi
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
      # Preserve the command's real exit code in the verdict:
      # collapsing every failure to 1 hid *how* gist died on a
      # normal close (2026-12-21) -- 139/141 vs 1 is the clue.
      eval "$line" || { local code=$?; echo "erin.sh: command failed (exit $code), stopping" >&2; return "$code"; }
    fi
  done <<EOF2
$(action_commands "$repo" "$action")
EOF2
}

# Untracked files never block a pull by themselves (Erin
# 2026-12-22: rustv's disk-riscv.img and tok-ui's
# crates/tokui-wgpu/Cargo.lock refused pull-all though neither was
# in the way). Only tracked content changes refuse. The one
# untracked exception is a path the incoming pull would overwrite —
# git would refuse that too, but with a wall of text; do_pull
# fetches first and untracked_collisions names the exact paths.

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

blocking_status() { # dir -> tracked porcelain lines that block a pull
  local line path
  # Tracked changes only (--untracked-files=no, so a huge target/
  # is never enumerated — pluto pull-all appeared hung 2026-12-19).
  # A modified tracked file blocks even inside target/ & friends,
  # unless mode-only or the repo gitignores it (declared build
  # output, see is_ignored_tracked). Untracked files are not listed
  # here at all; untracked_collisions handles the one case where
  # they matter (incoming pull would overwrite them).
  git -C "$1" status --porcelain --untracked-files=no | while IFS= read -r line; do
    path="${line:3}"
    path="${path##* -> }"
    path="${path%\"}"; path="${path#\"}"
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

# Is path an entry (file or tree) in HEAD? Incoming changes to a
# tracked path are git's normal ff business; only paths HEAD does
# not know can be untracked collisions.
path_in_head() { # dir path
  git -C "$1" rev-parse -q --verify HEAD >/dev/null 2>&1 || return 1
  [ "$(git -C "$1" ls-tree --name-only HEAD -- ":(literal)$2" 2>/dev/null)" = "$2" ]
}

# Untracked paths the incoming ff pull (HEAD -> upstream, already
# fetched) would overwrite, one per line as "untracked<TAB>incoming".
# Checked per incoming destination instead of enumerating untracked
# files, so target/ & friends are never walked. Covers: exact path
# exists untracked (file, symlink, or a directory where a file must
# land — even an empty one, git cannot create the file through it),
# and an untracked file/symlink sitting where a directory must be
# created. Ignored untracked files count too — git refuses those
# overwrites as well, and the file on disk is Erin's either way.
untracked_collisions() { # dir upstream
  local dir="$1" upstream="$2" status path _old prefix rest
  local -A seen=()
  # Destination paths of incoming adds/modifies/renames/copies/
  # type-changes; deletions overwrite nothing. -z so spaces and
  # newlines in filenames survive. No HEAD yet (unborn branch):
  # everything upstream is incoming.
  {
    if git -C "$dir" rev-parse -q --verify HEAD >/dev/null 2>&1; then
      git -C "$dir" diff --name-status -z -M -C \
        --diff-filter=AMRTC HEAD "$upstream" 2>/dev/null
    else
      git -C "$dir" ls-tree -r -z --name-only "$upstream" 2>/dev/null \
        | while IFS= read -r -d '' path; do printf 'A\0%s\0' "$path"; done
    fi
  } | while IFS= read -r -d '' status; do
    IFS= read -r -d '' path || break
    case "$status" in
      R*|C*) _old="$path"; IFS= read -r -d '' path || break ;;
    esac
    # exact destination already on disk but unknown to HEAD
    if { [ -e "$dir/$path" ] || [ -L "$dir/$path" ]; } \
       && ! path_in_head "$dir" "$path"; then
      printf '%s\t%s\n' "$path" "$path"
    fi
    # an untracked file/symlink where a parent directory must go
    prefix=""; rest="$path"
    while case "$rest" in */*) true ;; *) false ;; esac; do
      prefix="${prefix:+$prefix/}${rest%%/*}"
      rest="${rest#*/}"
      if { [ -L "$dir/$prefix" ] \
           || { [ -e "$dir/$prefix" ] && [ ! -d "$dir/$prefix" ]; }; } \
         && ! path_in_head "$dir" "$prefix"; then
        printf '%s\t%s\n' "$prefix" "$path"
      fi
    done
  done | while IFS=$'\t' read -r path rest; do
    # de-dupe identical untracked paths (several incoming files can
    # share one blocking parent)
    [ -n "${seen[$path]:-}" ] && continue
    seen["$path"]=1
    printf '%s\t%s\n' "$path" "$rest"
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
    # Round BF: chmod follows symlinks — a tracked *.sh symlink to
    # outside the repo must not chmod its target. Skip, count neither.
    [ -L "$2/$f" ] && continue
    if chmod +x "$2/$f" 2>/dev/null; then n=$((n+1)); else failed=$((failed+1)); fi
  done < <(git -C "$2" ls-files -z -- '*.sh')
  [ "$n" -gt 0 ] && echo "+ chmod +x $n tracked .sh files in $1"
  [ "$failed" -gt 0 ] && echo "erin.sh: warning: chmod +x failed on $failed tracked .sh files in $1" >&2
  return 0
}

do_pull() { # repo — fast-forward only, refuse dirty/diverged
  local repo="$1" dir
  dir="$(repo_dir "$repo")" || return 2
  printf '%s+ git -C %s pull --ff-only%s\n' "$C_CMD" "$(printf '%q' "$dir")" "$C_OFF"
  [ "$DRY_RUN" -eq 1 ] && return 0
  if [ ! -e "$dir/.git" ]; then # round BL: .git file = linked worktree, valid
    local url
    if [ ! -e "$dir" ] && url="$(clone_url "$repo")"; then
      echo "+ git clone $url $(printf '%q' "$dir")"
      git clone "$url" "$dir" || return 1
      echo "erin.sh: $repo cloned at $(git -C "$dir" log --oneline -1)"
      make_scripts_executable "$repo" "$dir"
      return 0
    fi
    echo "erin.sh: $dir is not a git checkout — not pulling" >&2
    return 1
  fi
  # Round BL: a corrupt/foreign .git made git status fail empty,
  # which read as a clean tree. Verify it is a real checkout first.
  if ! git -C "$dir" rev-parse --git-dir >/dev/null 2>&1; then
    echo "erin.sh: $dir is not a usable git checkout — not pulling" >&2
    return 1
  fi
  local blockers
  blockers="$(blocking_status "$dir")"
  if [ -n "$blockers" ]; then
    echo "erin.sh: $repo has uncommitted tracked changes — refusing to pull. Commit/stash first, or just run the action." >&2
    printf '%s\n' "$blockers" | head -10 >&2
    return 1
  fi
  # Fetch before discarding anything (mode-only resets and
  # gitignored rebuilds below), so a refused pull — no upstream,
  # fetch failure, diverged, or an untracked file in the incoming
  # pull's way — leaves the tree exactly as found. Untracked files
  # otherwise never block: disk images, Cargo.lock, new source all
  # ride through a pull untouched (Erin 2026-12-22).
  local upstream branch remote collisions cpath cincoming
  upstream="$(git -C "$dir" rev-parse --abbrev-ref --symbolic-full-name '@{upstream}' 2>/dev/null)"
  if [ -z "$upstream" ]; then
    echo "erin.sh: $repo has no upstream branch — refusing to pull." >&2
    return 1
  fi
  branch="$(git -C "$dir" symbolic-ref --short -q HEAD 2>/dev/null)"
  remote=""
  [ -n "$branch" ] && remote="$(git -C "$dir" config --get "branch.$branch.remote" 2>/dev/null)"
  if [ "$remote" != "." ]; then
    echo "+ git -C \"$dir\" fetch (checking what the pull would bring in)"
    if ! git -C "$dir" fetch; then
      echo "erin.sh: fetch failed for $repo — refusing to pull, nothing discarded." >&2
      return 1
    fi
  fi
  if git -C "$dir" rev-parse -q --verify HEAD >/dev/null 2>&1 \
     && ! git -C "$dir" merge-base --is-ancestor HEAD "$upstream" 2>/dev/null \
     && ! git -C "$dir" merge-base --is-ancestor "$upstream" HEAD 2>/dev/null; then
    echo "erin.sh: $repo has diverged from $upstream — refusing to pull (ff-only), nothing discarded." >&2
    return 1
  fi
  collisions="$(untracked_collisions "$dir" "$upstream")"
  if [ -n "$collisions" ]; then
    echo "erin.sh: $repo pull would overwrite untracked file(s) — refusing to pull. Move or commit them first, then pull again:" >&2
    while IFS=$'\t' read -r cpath cincoming; do
      [ -n "$cpath" ] || continue
      if [ "$cpath" = "$cincoming" ]; then
        echo "  ?? $cpath (incoming pull adds this path)" >&2
      else
        echo "  ?? $cpath (incoming pull needs this as a directory for $cincoming)" >&2
      fi
    done <<EOF
$collisions
EOF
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
    git -C "$dir" restore --staged --worktree -- "${mode_paths[@]/#/:(literal)}" || {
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
    git -C "$dir" restore --staged --worktree -- "${ignored_paths[@]/#/:(literal)}" || {
      echo "erin.sh: warning: could not discard gitignored build output in $repo; pull may refuse" >&2
    }
  fi
  if ! git -C "$dir" pull --ff-only; then
    # put the executable bits back the way we found them
    for p in "${exec_paths[@]}"; do [ -e "$dir/$p" ] && chmod +x "$dir/$p" 2>/dev/null; done
    echo "erin.sh: pull refused — no commits pulled (see git output above)." >&2
    return 1
  fi
  echo "erin.sh: $repo now at $(git -C "$dir" log --oneline -1)"
  for p in "${exec_paths[@]}"; do [ -e "$dir/$p" ] && chmod +x "$dir/$p" 2>/dev/null; done
  make_scripts_executable "$repo" "$dir"
}

json_escape() { # round BF: workspace/dir may contain quotes/backslashes
  # Round BH: other control characters (\x01, \x0b, \x1f in a path)
  # made --list invalid JSON and the Run panel 500'd on parse.
  local v="$1" out="" c i code
  for ((i = 0; i < ${#v}; i++)); do
    c="${v:i:1}"
    case "$c" in
      '\') out+='\\' ;;
      '"') out+='\"' ;;
      $'\n') out+='\n' ;;
      $'\r') out+='\r' ;;
      $'\t') out+='\t' ;;
      *)
        code=$(printf '%d' "'$c" 2>/dev/null || echo 32)
        if [ "$code" -lt 32 ]; then printf -v c '\\u%04x' "$code"; fi
        out+="$c" ;;
    esac
  done
  printf '%s' "$out"
}
list_json() {
  local row id dir label actions a first_repo=1 first_action
  printf '{\n  "workspace": "%s",\n  "repos": [\n' "$(json_escape "$WORKSPACE")"
  for row in "${REPOS[@]}"; do
    id="$(echo "$row" | cut -d'|' -f1)"
    dir="$(repo_dir "$id")"
    label="$(repo_field "$id" 3)"
    actions="$(repo_field "$id" 4)"
    [ "$first_repo" -eq 1 ] || printf ',\n'
    first_repo=0
    printf '    {"id": "%s", "dir": "%s", "label": "%s", "actions": [' \
      "$(json_escape "$id")" "$(json_escape "$dir")" "$(json_escape "$label")"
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
  # Round BF: choice was interpolated into a sed script — GNU sed's
  # e command would execute it. Numbers in range only, array index.
  case "$choice" in ''|*[!0-9]*) echo "erin.sh: no repo #$choice" >&2; return 2 ;; esac
  # Round BH: 08/09 are decimal choices, not bad octal; cap length
  # so a huge number cannot overflow the comparison.
  [ "${#choice}" -le 2 ] || { echo "erin.sh: no repo #$choice" >&2; return 2; }
  choice=$((10#$choice))
  [ "$choice" -ge 1 ] && [ "$choice" -le "${#REPOS[@]}" ] \
    || { echo "erin.sh: no repo #$choice" >&2; return 2; }
  id="${REPOS[$((choice-1))]%%|*}"
  dir="$(repo_dir "$id")"
  echo "== $id  ($dir)"
  # Round BJ: "all" has no checkout of its own — pre-pulling it
  # pulled the workspace directory itself. pull-all is its action.
  if [ "$id" = "all" ]; then
    echo "(all repos: pick pull-all to pull everything)"
  else
    do_pull "$id" || echo "(pull skipped/refused — continuing to actions anyway)"
  fi
  echo "What do you want to do?"
  i=1
  for action in $(repo_field "$id" 4); do
    printf '  %2d) %s\n' "$i" "$action"
    i=$((i + 1))
  done
  printf 'Number (q to quit): '
  read -r choice || return 0
  [ "$choice" = "q" ] && return 0
  case "$choice" in ''|*[!0-9]*) echo "erin.sh: no action #$choice" >&2; return 2 ;; esac
  [ "${#choice}" -le 2 ] || { echo "erin.sh: no action #$choice" >&2; return 2; } # round BH
  choice=$((10#$choice))
  local -a action_list=($(repo_field "$id" 4)) # round BF, as above
  [ "$choice" -ge 1 ] && [ "$choice" -le "${#action_list[@]}" ] \
    || { echo "erin.sh: no action #$choice" >&2; return 2; }
  action="${action_list[$((choice-1))]}"
  run_action "$id" "$action"
}

main() {
  local repo="" action="" do_pull_first=0 a
  if [ -n "$ERIN_ENV_ERROR" ]; then # round BL, before anything runs
    echo "erin.sh: $ERIN_ENV_ERROR" >&2; return 2
  fi
  while [ $# -gt 0 ]; do
    case "$1" in
      --help|-h|--list)
        # Round BH: machine/help modes are the whole command —
        # `erin.sh pluto --list` / `--list extra` used to list and
        # silently drop the rest.
        if [ -n "$repo" ] || [ -n "$action" ] || [ $# -ne 1 ]; then
          echo "erin.sh: $1 takes no other arguments" >&2; return 2
        fi
        ERIN_NO_VERDICT=1
        if [ "$1" = "--list" ]; then list_json; else usage; fi
        return 0 ;;
      --dry-run)
        [ "$DRY_RUN" -eq 0 ] || { echo "erin.sh: --dry-run given twice" >&2; return 2; }
        DRY_RUN=1; shift ;;
      --pull)
        [ "$do_pull_first" -eq 0 ] || { echo "erin.sh: --pull given twice" >&2; return 2; }
        do_pull_first=1; shift ;;
      --) shift
          # Round BL: a bare trailing -- with no args vanished.
          [ $# -gt 0 ] || { echo "erin.sh: -- needs extra args after it" >&2; return 2; }
          # Round BF: EXTRA is spliced into eval'd command lines, so
          # quote each arg (%q): '$(...)' / 'a b' / '; rm' stay one
          # literal argument, never shell code.
          EXTRA=""
          for a in "$@"; do EXTRA="$EXTRA $(printf '%q' "$a")"; done
          break ;;
      -*) echo "erin.sh: unknown flag $1" >&2; usage >&2; return 2 ;;
      *)
        if [ -z "$repo" ]; then repo="$1";
        elif [ -z "$action" ]; then action="$1";
        else echo "erin.sh: extra argument '$1' (put run args after --)" >&2; return 2; fi
        shift ;;
    esac
  done
  if [ -z "$repo" ]; then
    # Round BH: --dry-run/--pull alone used to fall into the menu
    # with the flag silently dropped (or half-applied).
    if [ "$DRY_RUN" -eq 1 ] || [ "$do_pull_first" -eq 1 ] || [ -n "$EXTRA" ]; then
      echo "erin.sh: --pull/--dry-run/extra args need a repo and action" >&2
      return 2
    fi
    ERIN_LABEL="erin.sh menu"
    interactive; return $?
  fi
  if [ -z "$action" ]; then
    echo "erin.sh: $repo actions: $(repo_field "$repo" 4)" >&2
    return 2
  fi
  ERIN_LABEL="$repo $action" # verdict names the refused pair too
  # Round BJ: listed repo/action pairs only (run_action rechecks),
  # refused before any pull or RUNNING banner — pluto pull-all
  # must not start pulling every repo, then verdict.
  if ! repo_field "$repo" 4 >/dev/null; then
    echo "erin.sh: unknown repo '$repo'" >&2; return 2
  fi
  case " $(repo_field "$repo" 4) " in
    *" $action "*) ;;
    *) echo "erin.sh: repo '$repo' has no action '$action' (have: $(repo_field "$repo" 4))" >&2
       return 2 ;;
  esac
  if [ "$do_pull_first" -eq 1 ]; then
    case "$action" in
      show|pull|pull-all)
        echo "erin.sh: --pull does not combine with $action (show runs nothing; pull/pull-all already pull)" >&2
        return 2 ;;
    esac
  fi
  # Round BH: extra args only reach actions whose command lines
  # splice $EXTRA; anywhere else they refuse instead of vanishing.
  if [ -n "$EXTRA" ]; then
    case "$repo:$action" in
      pluto:run|pluto:test|pluto:gate|tok-js:run|tok-native-ide:run|\
      risky:test|rustv:test|rustyide:run|rustyide:test|gist:run) ;;
      *) echo "erin.sh: $repo $action takes no extra args (have:$EXTRA)" >&2
         return 2 ;;
    esac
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
# --list, which must stay machine-readable JSON, and --help; main()
# flags those via ERIN_NO_VERDICT when it parses them as flags).
# The heartbeat is stopped on EVERY path, verdict or not.
trap 'stop_heartbeat; print_verdict 130 "$ERIN_LABEL (interrupted)"; exit 130' INT
trap 'stop_heartbeat; print_verdict 143 "$ERIN_LABEL (terminated)"; exit 143' TERM
# Round BJ: a downstream grep -q/head closing the pipe must not
# orphan the heartbeat (see start_heartbeat). No verdict: the
# reader is gone, printing one would just SIGPIPE again.
trap 'stop_heartbeat; exit 141' PIPE
main "$@"
_erin_code=$?
stop_heartbeat
[ "$ERIN_NO_VERDICT" -eq 1 ] || print_verdict "$_erin_code" "$ERIN_LABEL"
exit "$_erin_code"
