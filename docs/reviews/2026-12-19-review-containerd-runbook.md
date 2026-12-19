# Review: containerd root move runbook (#90), round 1 — 2026-12-19

Commit reviewed: 7dcd51c7 (branch needs-build-docker-image-layers), base d5fec20c. Docs only: 2 files, +198 lines, all read line by line.

**Verdict: CHANGES REQUESTED.** The plan is right and the box facts it relies on hold, but the Rollback block deletes the only copy of the image store when the script fails before the move.

## Facts re-checked on the box (read-only, as dev)
- `/etc/docker/daemon.json` sets only `data-root`; Docker reports `driver-type: io.containerd.snapshotter.v1`, `Live Restore Enabled: false` (so stopping Docker stops the containers, as the runbook assumes). Held.
- `/etc/containerd/config.toml` is unversioned, only `disabled_plugins = ["cri"]` live; `#root = "/var/lib/containerd"` is commented at top level. containerd 2.2.3. Held.
- Mount unit name `mnt-HC_Volume_105783934.mount` exists; Docker's drop-in uses the same two lines. Held.
- Volume now 16 G free (92 %); `/` 5.5 G free.

## Findings
1. **Blocking — Rollback wipes the store after a pre-move failure.** The script says "It stops at the first failing command; then go to Rollback". Rollback runs `rm -rf /var/lib/containerd` then `mv /var/lib/containerd.old …`. If the failure is anywhere before `mv /var/lib/containerd /var/lib/containerd.old` (preflight, e.g. volume under 8 GB free; rsync error; the entry-count diff), `/var/lib/containerd` is the only store and `.old` does not exist: the store is deleted and the `mv` fails. MEASURED in a /tmp simulation (rm succeeded, `mv: cannot stat …containerd.old`). Damage: every image and every container's writable layer, not recoverable. Weighing: realistic (preflight/rsync failures are the cases the guards exist for) / irreversible data loss / a one-line guard. What would pass: make the `rm -rf` conditional on `.old` existing (`test -d /var/lib/containerd.old && rm -rf /var/lib/containerd && mv …`), or split Rollback into "failed before the move: just restore config and start" and "failed after".
2. **Should — the step 2 leftover-mount guard never stops the script.** `! mount | grep -q ' /var/lib/containerd'` under `set -e`: bash ignores errexit for a `!`-negated pipeline. MEASURED: a matching line still reached the next command, exit 0. Also the pattern needs a leading space, while overlay lines carry the path as `lowerdir=/var/lib/containerd` (mount targets are under the volume's `docker/rootfs`), so it would not match anyway. What would pass: `if mount | grep -q '/var/lib/containerd'; then echo "leftover mounts"; exit 1; fi`.
3. **Note — two runnable versions.** The design doc still carries its own older runbook (no preflight, no config backup). What would pass: replace it with a pointer to the runbook.
4. **Nit — space figures disagree** (design: 22 G free, 89 %; runbook: 17 G, 92 %; now 16 G).

## Set aside
- `After=` next to `RequiresMountsFor=` is redundant but matches Docker's existing drop-in.
- No product code changed: typecheck and `npm test` not run (nothing they cover changed).
