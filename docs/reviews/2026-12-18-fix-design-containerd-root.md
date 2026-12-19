# Fix design: Docker image layers on the root disk (containerd store) — #90 (2026-12-18)

Parent: #87 (root disk full). Sibling design: `2026-12-18-fix-design-root-disk-git-objects.md` (branch `needs-tech-check-dev-box-root-2`).

## Triage (measured 2026-12-18, read-only, as root through a throwaway `alpine` container with `/` mounted read-only)

| Where | Size | Note |
|---|---|---|
| `/` total used | 66.5 G of 75 G (5.0 G free) | |
| `/home/dev` | 50.2 G | bulk; #87 git-objects design covers most of it |
| `/var/lib/containerd` | **4.0 G** | 2.9 G unpacked layers (168 snapshots) + 1.0 G compressed blobs + 8 MB metadata |
| `/usr` | 5.2 G | OS, not movable |
| `/var/log` | 0.9 G | out of scope |
| `/root`, `/tmp` | 0.6 G, 0.7 G | out of scope |

- CONFIRMED cause: `/etc/docker/daemon.json` sets only `data-root` to the volume. Docker runs with the containerd image store (`driver-type: io.containerd.snapshotter.v1`), so images and every container's writable layer live under containerd's own root, which is still the default `/var/lib/containerd` on `/`. `/etc/containerd/config.toml` has no `root` setting (only `disabled_plugins = ["cri"]`). Every running container's overlay mount shows `lowerdir=/var/lib/containerd/...`.
- The filer's "~8 GB unreadable" is containerd 4.0 G plus `/var/log`, `/root`, `/tmp` and system dirs. Moving containerd recovers **~4.0 G** (≈5 % of the disk; nearly doubles today's free space). It also stops future pulls/builds and containers' writable layers from landing on `/`.
- Only 0.7 G of images is reclaimable by prune (Docker's own figure): pruning is not the fix.
- Target has room: the volume is 197 G; free space was 22 G (89 %) on 2026-12-18 and 16 G (92 %) on 2026-12-19. After the move: ~12 G free (≈94 %). See decision 2.
- Boot ordering: the volume is `nofail` in fstab. Docker already waits for it (`docker.service.d/wait-for-volume.conf`, `RequiresMountsFor=` the volume). containerd has no such drop-in; once its root is on the volume it needs one, or a boot where the volume is late would start containerd on an empty directory under the mount point on `/`.
- Downtime impact: 18 containers running; **16 have restart policy `no`** (only `leasebot-redis-1` and `leasebot-postgres-1` are `unless-stopped`). A Docker/containerd restart leaves those 16 stopped unless restarted explicitly. Two are public `cloudflared` tunnels (chevigne web/preview): seconds-to-minutes of outage.

No code in this repo is involved: this is a one-time root-only change on the dev box. Nobody with root is available to agents here (sudo is broken for `dev`).

## Options

1. **Set containerd's `root` to the volume, copy, restart** (chosen). One config line, mirrors what was done for Docker's `data-root`. Explicit and visible in config.
2. **Bind-mount a volume directory over `/var/lib/containerd`** (fstab bind entry). Transparent to tools that assume the default path, but adds a second fstab line whose ordering against the `nofail` volume is easy to get wrong, and hides the real location.
3. **Prune / switch Docker back to its classic graph driver.** Prune frees 0.7 G once. Switching drivers drops every image and container layer (re-pull, re-create 18 containers): more disruption, same end state as option 1.

## Choice and why

Option 1: same pattern as the existing `data-root` move, smallest change, fixes the class (all future image and container-layer bytes go to the volume), reversible (point `root` back, files kept until verified). Cost: one maintenance window of a few minutes.

## Runbook

The runnable runbook (preflight, guarded steps, verify list, rollback) is `docs/runbooks/move-containerd-root-to-volume.md`. It is the only runnable version; this doc keeps the measurements and the reasoning.

Verification it ends with (all must hold before deleting the old copy): same images and containers as before; every overlay mount reads from the volume; containerd reports the new root; the tunnels, airtranscript, leasebot and a database container answer.

## Build brief

No @dev build: nothing in the product changes and agents have no root. The "build" is the runbook above, run once by the user (root) in a quiet moment. When done, the lead reports the verification output on #90 and @tech-lead confirms the live check.

## Decisions for the user (recommendation first)

1. Run the runbook in a window where a few minutes of downtime of the dev containers and the two chevigne tunnels is acceptable. Recommended: yes, after #87's one-off git gc so both gains are measured separately.
2. The volume will sit at ~94 %. Recommended: no action now (≈12 G headroom); a separate item tracks it.

## Unverified

- `root` is a top-level key in this containerd (`containerd config default` on the box prints `root = '/var/lib/containerd'` right under `version = 3`); the box's file is unversioned and gets migrated on load. Not run with root here. The verification step catches a miss: if `mount` still shows `/var/lib/containerd`, roll back.
