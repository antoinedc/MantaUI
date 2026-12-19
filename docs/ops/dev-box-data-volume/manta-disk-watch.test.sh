#!/usr/bin/env bash
# Test for manta-disk-watch.sh. Uses only a temp dir; never touches the box's real log or databases.
# Run: bash docs/ops/dev-box-data-volume/manta-disk-watch.test.sh
set -uo pipefail
here=$(cd "$(dirname "$0")" && pwd)
S="$here/manta-disk-watch.sh"
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
pass=0; failn=0
check() { if [ "$2" = "$3" ]; then pass=$((pass+1)); else failn=$((failn+1)); echo "FAIL: $1: expected '$3', got '$2'"; fi; }

# 1. one line per run with the sizes of the two history DBs (3 MiB db, 2 MiB wal, 1 MiB copy)
head -c $((3*1048576)) /dev/zero > "$T/oc.db"
head -c $((2*1048576)) /dev/zero > "$T/oc.db-wal"
head -c $((1*1048576)) /dev/zero > "$T/av.db"
run() { VOL="$T" ROOT_FS="$T" OC_DB="$T/oc.db" AV_DB="$T/av.db" WATCH_LOG="$T/log/disk.log" "$@" bash "$S"; }
run env; check "exit code" "$?" "0"
check "one line" "$(wc -l < "$T/log/disk.log")" "1"
line=$(cat "$T/log/disk.log")
check "oc_db" "$(grep -o 'oc_db_mb=[a-z0-9]*' <<<"$line")" "oc_db_mb=3"
check "oc_wal" "$(grep -o 'oc_wal_mb=[a-z0-9]*' <<<"$line")" "oc_wal_mb=2"
check "av_db" "$(grep -o 'av_db_mb=[a-z0-9]*' <<<"$line")" "av_db_mb=1"
# volume numbers equal what df says for that path (avail to user, MiB)
want=$(df -BM --output=avail "$T" | tail -1 | tr -dc 0-9)
got=$(grep -o 'vol_avail_mb=[0-9]*' <<<"$line" | cut -d= -f2)
diff=$(( want > got ? want - got : got - want ))
check "vol_avail close to df (within 50 MiB)" "$([ "$diff" -le 50 ] && echo ok || echo "off by $diff")" "ok"

# 2. a missing file is written as "missing", not 0, and the run still succeeds
rm "$T/av.db"
run env; check "exit with a missing file" "$?" "0"
check "missing is named" "$(tail -1 "$T/log/disk.log" | grep -o 'av_db_mb=[a-z0-9]*')" "av_db_mb=missing"

# 3. the log is bounded: above MAX lines it is cut to the newest KEEP lines (the new line is kept)
: > "$T/log/disk.log"
for i in $(seq 1 12); do echo "old line $i" >> "$T/log/disk.log"; done
run env WATCH_MAX_LINES=10 WATCH_KEEP_LINES=4; check "exit when trimming" "$?" "0"
check "trimmed to keep" "$(wc -l < "$T/log/disk.log")" "4"
check "newest line kept" "$(tail -1 "$T/log/disk.log" | grep -c 'vol_avail_mb=')" "1"
check "oldest dropped" "$(grep -c 'old line 1$' "$T/log/disk.log")" "0"

# 4. an unreadable volume path fails loudly (non-zero, message on stderr), and writes no line
msg=$(VOL="$T/nope" ROOT_FS="$T" WATCH_LOG="$T/log2/disk.log" bash "$S" 2>&1 >/dev/null); rc=$?
check "exit on bad volume" "$([ "$rc" -ne 0 ] && echo nonzero || echo zero)" "nonzero"
check "says why" "$(grep -c 'df failed' <<<"$msg")" "1"
check "no line written" "$([ -s "$T/log2/disk.log" ] && echo wrote || echo none)" "none"

echo "passed=$pass failed=$failn"
[ "$failn" -eq 0 ]
