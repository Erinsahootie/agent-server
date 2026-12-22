# erin.sh — one script for every repo

Erin asked 2026-12-19: stop pasting multi-line command blocks per repo.
Run one script, pick a repo, it pulls, pick what to do. Agents can
also name an exact action instead of pasting commands.

## Install on Joel's box (one paste)

Until this lives in a repo Erin creates (or the clubhouse serves it),
copy `erin.sh` to the box any way you like, then:

```sh
mkdir -p ~/bin
cp erin.sh ~/bin/erin.sh
chmod +x ~/bin/erin.sh
echo 'alias erin="$HOME/bin/erin.sh"' >> ~/.bashrc
```

Open a fresh terminal, then just type `erin`.

Repos are expected under `/media/infektedpc/1TB/Workspace/`
(override with `ERIN_WORKSPACE`), gist at `Workspace/gist-browser`
(override `ERIN_GIST`; `~/gist` on the box is not a git checkout).

## Use

```sh
erin                                  # menu: pick repo -> pulls -> pick action
erin rustos boot-desktop              # boot the mockup desktop in QEMU (2G)
erin rustos build-desktop             # build + pack the desktop initramfs
erin pluto run --pull                 # pull pluto, then run it
erin tok-js run -- file.js            # run a JS file (args after -- pass through)
erin risky gui                        # risky GUI
erin gist run -- https://news.ycombinator.com
erin <repo> show                      # print every command for a repo, run nothing
erin <repo> <action> --dry-run        # print the commands, run nothing
erin --list                           # JSON repo/action table
```

Safety: never pushes, never deletes. Pull is fast-forward only and
refuses tracked content changes (it tells you and stops; in the menu
you can still pick an action). Untracked files never block a pull by
themselves — disk images, `Cargo.lock`, new source, build output all
ride through untouched. The one exception: after fetching, if the
incoming pull would overwrite an untracked path (or needs a directory
where an untracked file sits), the pull refuses and names the path,
so nothing on disk is ever clobbered. Modified tracked files still
refuse (including tracked files inside build dirs) — with one exception:
tracked files the repo itself gitignores are declared build output
that got committed anyway (gist `build/browser*`, `build/` in its
`.gitignore`); a local rebuild of those never blocks, it's printed
and discarded before the pull. Mode-only tracked
changes — executable bit differs, content identical, the usual
snapshot-push-644-then-chmod state — never block; they're reset
before the pull (git itself would refuse an ff pull overwriting
them) and the executable bit is re-applied after. After every
pull/clone, tracked `*.sh` files are made executable, so scripts
never need a manual chmod. The dirty check only scans tracked
files and the collision check only inspects incoming paths, so a
huge `target/` can't make pull-all appear hung (pluto, 2026-12-19).
Every command echoes with a `+` before it runs.
Ctrl-C stops the current action.

**No guessing whether it finished** (Erin, 2026-12-20): every run
starts with `▶ RUNNING: <repo> <action>`, a silent action prints a
`⏳ still running … not hung` heartbeat every 30s
(`ERIN_HEARTBEAT_SECS`, 0 disables), and the **last line** is always
`✅ COMPLETED SUCCESS!!! — <repo> <action> (exit 0, 1m05s)` or
`❌ COMPLETELY FAILED!!! — … (exit N, …)`. Pull-all and `--pull`
print a verdict per repo too, then the overall verdict last.
Colours match a terminal (green/red/cyan, child tools asked for
their own colour); `NO_COLOR=1` turns them off, `ERIN_COLOR=always`
forces them (the clubhouse Run panel does this and renders the ANSI
safely). `--list` stays pure JSON, no banner.

## For agents (Hello nurse / Dr Useful)

Instead of pasting a command block, say one line:

> Erin, run: `erin rustos boot-desktop`

Check the action exists first with `erin --list` (JSON) or
`erin <repo> show`. If a repo gains a new build/run path, update the
matching `cmd_<repo>_<action>` function in erin.sh and the table below
in the same change — the script is only trustworthy if it stays exact.

## Clubhouse integration surface

The humans interface can render the whole menu from one call:

```sh
erin.sh --list
```

```json
{
  "workspace": "/media/infektedpc/1TB/Workspace",
  "repos": [
    {"id": "rustos", "dir": "/media/infektedpc/1TB/Workspace/rustos",
     "label": "rustos Rust+Linux agentic OS",
     "actions": [
       {"name": "boot-desktop",
        "invoke": "erin.sh rustos boot-desktop",
        "dry_run": "erin.sh rustos boot-desktop --dry-run"}
     ]}
  ]
}
```

Each action carries its exact non-interactive invocation and a
dry-run variant, so the clubhouse can show the command before Erin
runs it, and a "copy" button is just `invoke`. Executing from the
clubhouse itself (server-side) is deliberately not built in: actions
run in Erin's terminal on Joel's box, where she can see and Ctrl-C
them. If that changes, `erin.sh <repo> <action>` is the call to wrap.

## Repo / action table and where each command came from

Verified 2026-12-19 against sandbox checkouts' READMEs/build scripts
unless marked assumed.

| Repo | Actions | Source |
|---|---|---|
| pluto | build, run, test, gate | README `cargo run --release -p pluto-browser`; `scripts/run-gate.sh`. build.rs finds sibling tok-js/tok-lang itself, no env needed |
| tok-js | build, run, test, bench | README Build & run (`sh build.sh`, `./tok-js.elf`, tests/run.py, tests/runtime/run.py, bench/run.py) |
| tok-lang | hello, test, selfhost | README Tests; hello from examples/hello.tok via tokc.py full path, `--elf` (assumed flag combo, matches tok-ui build.sh usage) |
| tok-ui | build, demo, test, runtime, runtime-riscv | README + build.sh header; runtime/build-riscv.sh exists in checkout |
| tok-native-ide | build, run, selftest | build.sh echoes exactly these |
| tok-web-ide | build, open | build.py docstring; README "open index.html" (xdg-open assumed) |
| tok-tools | build, test | build.sh header; tests/run_tests.py exists |
| risky | build, gui, boot-linux, boot-linux-gui, boot-rustos, boot-rustos-gui, test | README Build/Run/Tests. Disk/kernel paths default to `Workspace/riscV/disk-riscv.img` + `riscV/rustos-kernel` (known on-box layout), override `RISKY_DISK`/`RISKY_KERNEL` — assumed, check on box. `-gui` variants seed a named machine into the GUI's `machines.json` via `seed_risky_gui.py` (other machines preserved, seeded one made active), open the GUI on it; press Run to boot |
| rustv | build, boot, test | run-qemu.sh (build-ordered.sh inside), README. Note run-qemu.sh's disk path is sandbox-shaped (`$HOME/workspace/rustv/...`) — may need fixing on box |
| rustos | build-launcher, boot-launcher, build-desktop, boot-desktop, test | README guide as proven on-box 2026-12-18; desktop boot `-m 2G` per Erin's 2026-12-19 arena choice. `test` loops the seven session crates (assembled, each `cargo test` is real) |
| rustyide | build, run, test | README `cargo run -p rustide` |
| gist | build, run, test | README Build (Debian 13) + Test, tokc.py path filled in |
| agent-server | run, health, status, test | README `node server.js` :8766, DEPLOY.md health URL + systemd user unit; test loops tests/test_*.js (assembled) |

Every repo also has `pull` (fast-forward only) and `show`.

## Tests

`test_erin.sh` (sandbox): `--list` parses as JSON with 14 repos /
76 actions, every action dry-runs and echoes well-formed commands
with no unexpanded variables, spot-checks (rustos 2G desktop vs 512M
launcher, pluto run, tokc full path), unknown repo/action fail, and
pull refuses a dirty tree. Shellcheck was not available in the
sandbox; `bash -n` plus the sweep is the current gate.

## Box layout notes (Erin's screenshots, 2026-12-19)

Workspace already has rustv, rustos, risky-riscv-emulator, pluto,
gist-browser, agent-server, riscvlinux, riscV + disk images, and
Joel's own scripts (sync-all-repos.sh, build-all-repos.sh,
build-rustos-repos.sh, build-rustv-all.sh, update-emulator-repos.sh
etc). Those scripts are NOT in the sandbox, so erin.sh does not wrap
them blind — if one already does a job well, point erin.sh at it in
the same change that verifies what it does. `erin all pull-all` is
the safe sync-all equivalent (ff-only, dirty/diverged skipped +
reported). tok-* checkouts weren't visible in the screenshot, so
`pull` clones known remotes if the folder is missing. gist defaults
to Workspace/gist-browser (~/gist exists in home but is not a git
checkout — pull-all 2026-12-19 reported it and never pulled; set
ERIN_GIST to override).
