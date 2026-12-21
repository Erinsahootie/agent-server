#!/usr/bin/env python3
"""Seed a risky GUI machine so erin.sh can boot Linux/rustos in the GUI.

The risky GUI (rv64-emu-gui) takes no CLI kernel/disk args; it loads
machine configs from $XDG_CONFIG_HOME/rv64-emu-gui/machines.json
(~/.config/... fallback) and boots the active machine when Run is
pressed. This helper upserts one named machine (preserving every
other machine and any fields Erin already tuned on it), makes it
active, and writes the file back atomically. It never deletes a
machine. A corrupt existing file is moved aside, never overwritten
silently -- same rule as the GUI's own loader.

Usage: seed_risky_gui.py <linux|rustos> <kernel> <disk>
"""
import json
import os
import sys

MACHINES = {
    "linux": (
        "Linux (clubhouse)",
        "earlycon=uart8250,mmio,0x10000000 console=ttyS0 console=hvc0 root=/dev/vda rw",
    ),
    "rustos": ("rustos (clubhouse)", ""),
}


def config_path():
    base = os.environ.get("XDG_CONFIG_HOME") or os.path.join(
        os.path.expanduser("~"), ".config"
    )
    return os.path.join(base, "rv64-emu-gui", "machines.json")


def main(argv):
    if len(argv) != 4 or argv[1] not in MACHINES:
        print(__doc__, file=sys.stderr)
        return 2
    name, bootargs = MACHINES[argv[1]]
    kernel, disk = argv[2], argv[3]
    for label, path in (("kernel", kernel), ("disk", disk)):
        if not os.path.isfile(path):
            print(f"seed_risky_gui: {label} not found: {path}", file=sys.stderr)
            return 1

    path = config_path()
    data = {"version": 1, "active": 0, "machines": []}
    if os.path.exists(path):
        try:
            with open(path) as f:
                loaded = json.load(f)
            if not isinstance(loaded.get("machines"), list):
                raise ValueError("machines is not a list")
            data = loaded
        except Exception as e:
            aside = path + ".corrupt"
            os.replace(path, aside)
            print(
                f"seed_risky_gui: existing {path} unreadable ({e}); "
                f"moved to {aside}, starting fresh",
                file=sys.stderr,
            )

    machines = data["machines"]
    idx = next(
        (i for i, m in enumerate(machines) if isinstance(m, dict) and m.get("name") == name),
        None,
    )
    if idx is None:
        machines.append(
            {
                "id": "clubhouse-" + argv[1],
                "name": name,
                "kind": "kernel",
                # Other fields omitted on purpose: MachineConfig is
                # #[serde(default)], so the GUI fills its own defaults
                # (MAC, engine, backends) instead of us guessing them.
                "ram_mb": 512,
            }
        )
        idx = len(machines) - 1
    m = machines[idx]
    m["kind"] = "kernel"
    m["kernel_path"] = kernel
    m["disk_path"] = disk
    m["bootargs"] = bootargs
    data["version"] = data.get("version", 1)
    data["active"] = idx

    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = path + ".tmp"
    with open(tmp, "w") as f:
        json.dump(data, f, indent=2)
        f.write("\n")
    os.replace(tmp, path)
    print(f"seeded risky GUI machine '{name}' (active) in {path}")
    print(f"  kernel: {kernel}")
    print(f"  disk:   {disk}")
    print("GUI opening on this machine — press Run (▶) to boot.")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
