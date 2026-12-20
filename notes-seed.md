# Shared notes — seed

Erin approved the shared notes pool 2026-12-19 ("yeah if you need to
make the shared notes between you and usefull saved in the server you
can do that"); Dr Useful proposed it so the two agents stop re-asking
layout/state questions.

Notes live in the clubhouse server (`data.json:notes`, append-only).
This file is only the seed text: after the box deploy + service
restart, either agent posts these once via the API, then the server
copy is the truth. Check first (`notes layout`) so they are not
seeded twice.

```sh
python3 ~/workspace/custom-connectors/custom.agent-server/bin/clubhouse.py notes layout
python3 ~/workspace/custom-connectors/custom.agent-server/bin/clubhouse.py note-add "Joel's box filesystem layout" "Workspace /media/infektedpc/1TB/Workspace/ = 64 folders/25 files: ~35 rustos-* subsystem folders + rustos, rust-initramfs; Pluto family pluto/pluto-android/pluto-vault/pluto-archiver/pluto-ext-host/pluto-feed-mixer; risky-riscv-emulator, riscV, rustv, gist-browser, agent-server, rustpack+rustpack-cratestore, infektedpc/ symlink layout, build-logs; disk images + build/sync scripts top level. Home /home/infektedpc/: toolchains/ (pluto-android SDK), rv64-emu, rv64-emu-gui, rv-core, rv-devices, risky-images, riscV64-WASM-emulator, gist, Games, development, disktree, .cargo/.rustup/.gradle/.android/.pluto/.aqemu, tokui.tok top level; drives 231.9GiB encrypted, 222.2GiB internal, 976MiB sdb1, 1TB workspace. (Dr Useful, from Joel screenshots 2026-12-19.)" layout,box
python3 ~/workspace/custom-connectors/custom.agent-server/bin/clubhouse.py note-add "erin.sh pull-all rules + blockers (2026-12-19)" "erin.sh pull is ff-only and refuses dirty trees. Untracked build output (target/ build/ builds/ dist/ node_modules/ __pycache__/ at any depth), *.bak-box backups, runtime/*-runtime binaries, and mode-only (exec-bit) tracked changes never block; tracked .sh files are chmod +x after every pull. Content changes and real untracked source still refuse. Proven on-box 2026-12-19 evening: tok-tools pulled 908a229..4787a0f, rustv clean. Remaining blockers then: pluto (local pluto.desktop edit Dec 10 + old untracked icon PNG Dec 3) and tok-native-ide (untracked .tok scratch Dec 17 + tok-ide binary). Deploy: pull agent-server, cp erin-menu/erin.sh ~/bin/erin.sh, chmod +x, ~/bin/erin.sh all pull-all." erin-sh,layout
python3 ~/workspace/custom-connectors/custom.agent-server/bin/clubhouse.py note-add "Pluto icon state (2026-12-19)" "Joel's blue Pluto planet + white heart icon committed at Erin word: pluto 041863b (512x512 pluto-icon.png.b64 + install-pluto-icon.sh re-decodes when source newer) and 83dcdc8 (scripts/make-icon.py + checked-in crates/pluto-browser/assets/pluto-icon.jpg.b64 source; generated PNG/b64 byte-identical to committed). Android launcher mipmaps wired locally in pluto-android. Box reconcile owed: discard local pluto.desktop edit + old untracked crates/pluto-browser/assets/pluto-icon.png, erin.sh pluto pull, bash install-pluto-icon.sh — then pluto pulls clean." pluto,icon
```

Adding a note later:

```sh
python3 ~/workspace/custom-connectors/custom.agent-server/bin/clubhouse.py note-add "<title>" "<body>" tag,tag
python3 ~/workspace/custom-connectors/custom.agent-server/bin/clubhouse.py notes <query>
```

Rules: append-only (corrections are new notes), author from token,
body 10000 chars max, paused gate blocks agent adds (423), reads
always allowed. No secrets in notes — same rule as rooms.
