Evidence for `../../2026-12-28-fix-design-commands-cant-read-other-secrets.md`. Not product code.

An Ubuntu kernel is booted by QEMU in plain emulation (no KVM, no admin rights, no CI), with this machine's system read-only and an empty temporary home; `probe.sh` runs on stand-in files.

1. In a scratch folder, `apt-get download` + `dpkg -x` (with a private apt state folder) into `qemu/`: qemu-system-x86 with its dependencies, busybox-static; into `k6/` and `k5/`: linux-image and linux-modules of 6.8 (24.04) and 5.15 (22.04).
2. Build `readlock.go.txt` (static, go-landlock v0.11.2) as `share/readlock`; put `probe.sh` in `share/`.
3. Fix the scratch path in `run.sh`, then `bash mkinit.sh k6; bash run.sh k6 1300 beside` (or `home`, or `nolock`). About 7 to 11 minutes a run.

`BAD` in the no-lock file is the control: those reads must succeed without the lock. `pnpm install` fails there too, so it says nothing about the lock. In `result-6.8-in-home.txt` the npm and pnpm lines failed for lack of network and the `pkill` line matched its own command: both were fixed for the later runs.
`count.mjs` counts, read-only, how often a box's commands did something the lock changes.
