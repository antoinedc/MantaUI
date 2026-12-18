# Runbook: move containerd's store from `/` to the volume (#90)

Root only. Agents on this box have no sudo, so the user runs it once, in a quiet moment.
Why and what was measured: `docs/reviews/2026-12-18-fix-design-containerd-root.md`.

**What it does:** Docker uses the containerd image store, so image layers and every container's
writable layer live in `/var/lib/containerd` on `/` (4.0 GB; Docker's `data-root` move did not
cover it). The runbook points containerd's `root` at the volume, copies the store, and makes
containerd wait for the volume at boot (Docker already does).

**Effect:** frees about 4 GB on `/` once the old copy is deleted (step 7); all future image and
container-layer bytes land on the volume.

**Downtime:** a few minutes. Stopping Docker stops all 18 running containers, including the two
public chevigne `cloudflared` tunnels. 16 of the 18 have restart policy `no` and do not come back on
their own; step 5 restarts them from a list saved in step 1. Only `leasebot-redis-1` and
`leasebot-postgres-1` (`unless-stopped`) restart by themselves.

**Space:** the copy needs ~4 GB on the volume. On 2026-12-18 the volume had 17 GB free (92 % used),
so it ends near 13 GB free (~94 %). `/` gains nothing until step 7 deletes the old copy.

## Steps

Run as root. Save this block as `/root/move-containerd.sh` and run `bash -x /root/move-containerd.sh`
(not pasted into a login shell: its `set -e` would close the shell on the first failure). It stops at
the first failing command; then go to Rollback.

```bash
set -euo pipefail
V=/mnt/HC_Volume_105783934

# 0. Preflight: the volume is mounted, has room, and the target is new
mountpoint -q "$V"
test "$(df --output=avail -BG "$V" | tail -1 | tr -dc 0-9)" -ge 8      # at least 8 GB free
test ! -e "$V/containerd"
test ! -e /var/lib/containerd.old
grep -q '^root *=' /etc/containerd/config.toml && { echo "root already set"; exit 1; } || true

# 1. Record what is running and which containers have no restart policy
docker ps --format '{{.Names}}' | tac > /root/running-before-containerd-move.txt   # oldest first
wc -l /root/running-before-containerd-move.txt                                      # expect 18
docker images --format '{{.Repository}}:{{.Tag}} {{.ID}}' | sort > /root/images-before-containerd-move.txt

# 2. Stop everything that uses the store (stopping Docker stops the containers)
systemctl stop docker.socket docker containerd
! mount | grep -q ' /var/lib/containerd'        # no leftover overlay mounts, else stop and investigate

# 3. Copy (-H hard links, -A ACLs, -X xattrs: overlay whiteouts need them)
rsync -aHAX --numeric-ids /var/lib/containerd/ "$V/containerd/"
diff <(cd /var/lib/containerd && find . | sort | wc -l) <(cd "$V/containerd" && find . | sort | wc -l)   # no output = same entry count

# 4. Point containerd at the volume and make it wait for the volume at boot
cp -a /etc/containerd/config.toml /etc/containerd/config.toml.before-root-move
sed -i '1i root = "'"$V"'/containerd"' /etc/containerd/config.toml
mkdir -p /etc/systemd/system/containerd.service.d
printf '[Unit]\nRequiresMountsFor=%s\nAfter=mnt-HC_Volume_105783934.mount\n' "$V" \
  > /etc/systemd/system/containerd.service.d/wait-for-volume.conf
mv /var/lib/containerd /var/lib/containerd.old
systemctl daemon-reload
systemctl start containerd
ctr version | tail -3                                   # server answers
systemctl start docker

# 5. Bring back what was running
xargs -r docker start < /root/running-before-containerd-move.txt
```

## Verify (all must hold before step 7)

```bash
V=/mnt/HC_Volume_105783934
# a) same images and same containers as before
diff <(docker images --format '{{.Repository}}:{{.Tag}} {{.ID}}' | sort) /root/images-before-containerd-move.txt && echo images-ok
diff <(docker ps --format '{{.Names}}' | sort) <(sort /root/running-before-containerd-move.txt) && echo containers-ok

# b) every overlay mount reads from the volume, none from the old path (expect 0)
mount | grep overlay | grep -c '/var/lib/containerd' || true
mount | grep overlay | grep -c "$V/containerd"                 # expect one per running container

# c) containerd really uses the new root (expect the volume path)
containerd config dump | grep -E "^root"

# d) boot ordering took effect
systemctl show containerd -p RequiresMountsFor

# e) services answer: the two chevigne tunnels serve, airtranscript and leasebot respond,
#    a database container accepts a connection (e.g. docker exec leasebot-postgres-1 pg_isready)
```

If (b) still shows `/var/lib/containerd`, the `root` key was not picked up: Rollback.

## 7. Free the space (only after Verify passes, ideally after a day of normal use)

```bash
rm -rf /var/lib/containerd.old
df -h /          # expect about 4 GB more free
```

## Rollback

Any time before step 7:

```bash
systemctl stop docker.socket docker containerd
cp -a /etc/containerd/config.toml.before-root-move /etc/containerd/config.toml
rm -f /etc/systemd/system/containerd.service.d/wait-for-volume.conf
systemctl daemon-reload
rm -rf /var/lib/containerd            # only if it was re-created empty by a failed start
mv /var/lib/containerd.old /var/lib/containerd
systemctl start containerd docker
xargs -r docker start < /root/running-before-containerd-move.txt
```

Rollback restores the state at step 2. Images pulled or containers created after the move live only
in `$V/containerd` and are not in the old copy; re-pull or re-create them. Delete `$V/containerd`
once you are back on the old root and sure you do not need it.

## Notes

- `root` is a top-level key in containerd 2.2.3 (the box's config is the unversioned legacy form;
  containerd migrates it on load). This was not run with root by the agent; check (c) is the proof.
- Do not use a bind mount over `/var/lib/containerd` instead: it adds a second fstab line whose
  ordering against the `nofail` volume is easy to get wrong.
- Related: #87 (the rest of `/` is `/home/dev`, 50 GB) and #92 (the volume itself is at 92 %).
