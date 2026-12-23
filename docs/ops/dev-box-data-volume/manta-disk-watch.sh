#!/usr/bin/env bash
# Dev-box disk watch (item #92, step D). Appends ONE line per run to a log so the next disk
# triage has a measured growth rate instead of a guess. Read-only: it never deletes or moves anything.
# Installed as ~/.local/bin/manta-disk-watch.sh, run by manta-disk-watch.timer (every 15 min).
# Runbook: docs/ops/dev-box-data-volume/RUNBOOK.md
#
# Line: <ISO time> vol_size_mb= vol_used_mb= vol_avail_mb= root_avail_mb= oc_db_mb= oc_wal_mb= av_db_mb=
#   vol_avail_mb  = space the dev user can use (ext4's root reserve is NOT in it)
#   oc_db_mb/oc_wal_mb = opencode history DB and its write-ahead log; av_db_mb = agentsview's copy
#   a file that does not exist is written as "missing", never as 0
# Log size is bounded: above WATCH_MAX_LINES lines it is cut to the newest WATCH_KEEP_LINES.
set -uo pipefail

VOL=${VOL:-/mnt/HC_Volume_105783934}
ROOT_FS=${ROOT_FS:-/}
OC_DB=${OC_DB:-$HOME/.local/share/opencode/opencode-v2.db}
AV_DB=${AV_DB:-$VOL/relocated/home-cache/.agentsview/sessions.db}
LOG=${WATCH_LOG:-$HOME/.manta/disk-watch/disk-free.log}
MAX_LINES=${WATCH_MAX_LINES:-40000}   # ~1 year at one line per 15 min (~90 bytes a line)
KEEP_LINES=${WATCH_KEEP_LINES:-30000}

fail() { echo "manta-disk-watch: $*" >&2; exit 1; }

# df numbers in MiB: size, used, avail-to-user. A failing df is an error, not a zero.
fs_mb() {  # $1 path -> "size used avail"
  local out
  out=$(df -BM --output=size,used,avail "$1" 2>/dev/null | tail -1 | tr -d 'M') || return 1
  set -- $out
  [ $# -eq 3 ] || return 1
  echo "$1 $2 $3"
}
file_mb() {  # $1 path -> MiB or "missing"
  local b
  [ -e "$1" ] || { echo missing; return; }
  b=$(stat -L -c %s "$1" 2>/dev/null) || { echo unreadable; return; }
  echo $((b / 1048576))
}

read -r vsize vused vavail < <(fs_mb "$VOL") || fail "df failed for $VOL"
read -r _ _ ravail < <(fs_mb "$ROOT_FS") || fail "df failed for $ROOT_FS"

mkdir -p "$(dirname "$LOG")" || fail "cannot create $(dirname "$LOG")"
line="$(date -Is) vol_size_mb=$vsize vol_used_mb=$vused vol_avail_mb=$vavail root_avail_mb=$ravail oc_db_mb=$(file_mb "$OC_DB") oc_wal_mb=$(file_mb "$OC_DB-wal") av_db_mb=$(file_mb "$AV_DB")"
echo "$line" >> "$LOG" || fail "cannot append to $LOG (disk full?)"

n=$(wc -l < "$LOG")
if [ "$n" -gt "$MAX_LINES" ]; then
  tail -n "$KEEP_LINES" "$LOG" > "$LOG.tmp" && mv -f "$LOG.tmp" "$LOG" || { rm -f "$LOG.tmp"; fail "cannot trim $LOG"; }
fi
