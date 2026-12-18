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
- Target has room: the volume is 197 G with 22 G free (89 %). After the move: ~18 G free (≈91 %). See decision 2.
- Boot ordering: the volume is `nofail` in fstab. Docker already waits for it (`docker.service.d/wait-for-volume.conf`, `RequiresMountsFor=` the volume). containerd has no such drop-in; once its root is on the volume it needs one, or a boot where the volume is late would start containerd on an empty directory under the mount point on `/`.
- Downtime impact: 18 containers running; **16 have restart policy `no`** (only `leasebot-redis-1` and `leasebot-postgres-1` are `unless-stopped`). A Docker/containerd restart leaves those 16 stopped unless restarted explicitly. Two are public `cloudflared` tunnels (chevigne web/preview): seconds-to-minutes of outage.

No code in this repo is involved: this is a one-time root-only change on the dev box. Nobody with root is available to agents here (sudo is broken for `dev`).

## Options

1. **Set containerd's `root` to the volume, copy, restart** (chosen). One config line, mirrors what was done for Docker's `data-root`. Explicit and visible in config.
2. **Bind-mount a volume directory over `/var/lib/containerd`** (fstab bind entry). Transparent to tools that assume the default path, but adds a second fstab line whose ordering against the `nofail` volume is easy to get wrong, and hides the real location.
3. **Prune / switch Docker back to its classic graph driver.** Prune frees 0.7 G once. Switching drivers drops every image and container layer (re-pull, re-create 18 containers): more disruption, same end state as option 1.

## Choice and why

Option 1: same pattern as the existing `data-root` move, smallest change, fixes the class (all future image and container-layer bytes go to the volume), reversible (point `root` back, files kept until verified). Cost: one maintenance window of a few minutes.

## Runbook (root, one window; keep the old copy until verified)

```bash
V=/mnt/HC_Volume_105783934
# 0. record what is running (16 of 18 won't come back on their own)
docker ps --format '{{.Names}}' > /root/running-before-containerd-move.txt
# 1. stop
systemctl stop docker docker.socket containerd
# 2. copy (hard links, ACLs, xattrs — overlay whiteouts need xattrs)
rsync -aHAX --numeric-ids /var/lib/containerd/ $V/containerd/
# 3. point containerd at it (top-level key, valid in containerd 2.2 config)
sed -i '1i root = "'$V'/containerd"' /etc/containerd/config.toml
mkdir -p /etc/systemd/system/containerd.service.d
printf '[Unit]\nRequiresMountsFor=%s\n' $V > /etc/systemd/system/containerd.service.d/wait-for-volume.conf
mv /var/lib/containerd /var/lib/containerd.old
systemctl daemon-reload && systemctl start containerd docker
# 4. bring back what was running
xargs -r docker start < /root/running-before-containerd-move.txt
```

Verification (must all hold before deleting the old copy):
- `docker images` lists the same 11 images; `docker ps` lists the same 18 names as the saved file.
- `mount | grep overlay` shows `lowerdir=/mnt/HC_Volume_105783934/containerd/...`, none under `/var/lib/containerd`.
- The tunnels serve, airtranscript/leasebot respond, a DB container accepts a connection.
- Then `rm -rf /var/lib/containerd.old`; `df -h /` shows ~4 G more free (≈9 G free before the #87 git gc).

Rollback: stop docker+containerd, remove the `root` line, `mv /var/lib/containerd.old /var/lib/containerd`, start.

## Build brief

No @dev build: nothing in the product changes and agents have no root. The "build" is the runbook above, run once by the user (root) in a quiet moment. When done, the lead reports the verification output on #90 and @tech-lead confirms the live check.

## Decisions for the user (recommendation first)

1. Run the runbook in a window where a few minutes of downtime of the dev containers and the two chevigne tunnels is acceptable. Recommended: yes, after #87's one-off git gc so both gains are measured separately.
2. The volume will sit at ~91 %. Recommended: no action now (≈18 G headroom); a separate item tracks it.

## Unverified

- `root` is a top-level key in this containerd (`containerd config default` on the box prints `root = '/var/lib/containerd'` right under `version = 3`); the box's file is unversioned and gets migrated on load. Not run with root here. The verification step catches a miss: if `mount` still shows `/var/lib/containerd`, roll back.
