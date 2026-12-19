# Runbook: dev box data volume filling up (#92)

Design and measurements: `docs/reviews/2026-12-18-fix-design-data-volume.md` (branch `needs-tech-check-dev-box-data`).
This file is what was built from it, what was found different when it was built (2026-12-19), and what is left.
Scope: the dev box volume `/dev/sdb` at `/mnt/HC_Volume_105783934`. Not product code; nothing here ships to users.

## State on 2026-12-19 (01:40 CET, measured read-only)

| | Review, 12-18 | Now |
|---|---|---|
| Free to the dev user | 19.1 GiB | **17.4 GiB** (first watch line: 17 879 MiB) |
| Free to root | 27.6 GiB | 26.0 GiB |
| ext4 root reserve | 8.5 GiB | **8.5 GiB** (step A not done) |
| opencode history DB | 13.4 GB (review's unit is decimal GB) | 13.4 GB = 12.5 GiB, WAL 0.2 GiB: the same file, not smaller |
| agentsview copy | 5.6 GB | 5.7 GB (5748 MiB per the watch) |

## What each step turned out to be

| Step | Result |
|---|---|
| **A** reserve 5% → 1% | **Not done: needs root.** `sudo` is broken for the dev user (`/etc/sudo.conf is owned by uid 65534`), so no agent can run `tune2fs`. Command for a human with root: `tune2fs -m 1 /dev/sdb`. Check: `stat -f -c %a /mnt/HC_Volume_105783934` (free blocks to the dev user) rises by ~1.7 M blocks (+6.5 GiB). Rollback: `tune2fs -m 5 /dev/sdb`. |
| **B** rebuildable caches | **Not done: deletes data, needs the user's go-ahead. And smaller than the review said (~3 GiB, not 8–12).** Real sizes: yarn 3.1 GiB (`~/.cache/yarn`), npm 3.1 GiB (`dev-cache/npm`, already purged by `manta-disk-cleanup.sh` whenever it passes 4 GiB), pip: none, pnpm: nothing to prune (`pnpm store prune` already runs every 15 min). **Do NOT delete `relocated/offload/pnpm-store-v3` (6.1 GiB): it is the live pnpm store** (`~/.config/pnpm/rc` has `store-dir=/home/dev/.pnpm-store-v3`, a symlink to it). The review's condition "only if no pnpm config points at it" is not met. Only step left, if approved: `yarn cache clean` (≈3 GiB). |
| **C** scratch older than 14 days, then a daily rule | **Already in place, nothing to build.** Item #43's `manta-disk-retention.sh` is live (`~/.local/state/manta-disk-retention/LIVE`, since 12-16), called by `manta-disk-cleanup.timer` every 15 min (heavy part hourly) and by the 20-min `manta-disk-guard.timer`. It covers `dev-cache` scratch (14 d), `opencode-tmp` (3 d) and old worktrees (3 d), keeps a salvage copy, and skips anything holding a git checkout. The ~9 GiB the review counted is gone: what is left older than 14 days and skipped is 1.4 GiB, all dirs containing a git checkout (`last-run.tsv`). `fsrun-tmp` (0.9 GiB) is not covered by it; too small to matter, not added. A second trash-dir rule would duplicate this, so none was built. |
| **D** log disk free | **Done.** `manta-disk-watch.timer` (every 15 min) appends one line to `~/.manta/disk-watch/disk-free.log`. Files in this folder; installed copies: `~/.local/bin/manta-disk-watch.sh`, `~/.config/systemd/user/manta-disk-watch.{service,timer}`. |

## The disk watch (step D)

Line: `<time> vol_size_mb= vol_used_mb= vol_avail_mb= root_avail_mb= oc_db_mb= oc_wal_mb= av_db_mb=`.
`vol_avail_mb` is what the dev user can use (the root reserve is not in it). `oc_*` is the opencode history DB and its
write-ahead log, `av_db_mb` is agentsview's copy: the two files that are the steady grower. A file that does not exist
is written as `missing`, never 0. A `df` failure makes the run fail (journal: `journalctl --user -u manta-disk-watch`).
The log is bounded: above 40 000 lines (~1 year) it is cut to the newest 30 000.

Read the growth rate (MiB per day of free space over the log; needs at least two lines; negative = shrinking):

```
awk '{for(i=1;i<=NF;i++) if($i ~ /^vol_avail_mb=/){split($i,a,"="); v=a[2]}
      if(!f){f=$1; fv=v} l=$1; lv=v}
     END{cmd="date -d " f " +%s"; cmd | getline s; close(cmd); cmd="date -d " l " +%s"; cmd | getline e; close(cmd);
         d=(e-s)/86400; printf "%.2f days, free %d -> %d MiB, %.0f MiB/day\n", d, fv, lv, (lv-fv)/d}' ~/.manta/disk-watch/disk-free.log
```

Free space also moves with the retention sweep (sawtooth), so read at least 3 days.

Install on another box / reinstall: copy the script to `~/.local/bin/`, the two unit files to `~/.config/systemd/user/`,
then `systemctl --user daemon-reload && systemctl --user enable --now manta-disk-watch.timer`.
Rollback: `systemctl --user disable --now manta-disk-watch.timer` and delete the log.
Test: `bash docs/ops/dev-box-data-volume/manta-disk-watch.test.sh`.

## Left for the user

1. **Root:** run `tune2fs -m 1 /dev/sdb` (A, +6.5 GiB, reversible).
2. **Approve or refuse** `yarn cache clean` (B, ≈3 GiB, caches refill on the next install).
3. **After a week of watch data** (about 2026-12-26): if the volume loses more than 0.6 GiB/day net, or free is under 40 GiB
   after A and B, grow it by 100 GiB (EUR 5.72/month excl. VAT, one-way, online, `resize2fs` needs root).
4. Cold archives (~45 GiB: `relocated/offload` 29, `archive` 5.8, `f10-build-evidence-archive` 4.8, cantina ~5) and
   pilot1 (27 GiB): delete or move, only the user can say what still matters.
5. The steady grower (conversation history, ~12.5 GiB + 5.6 GiB copy) is #93 (retention); the volume cannot be kept
   level without it.
