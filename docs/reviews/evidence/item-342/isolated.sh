# fs-run.sh mantaui <worktree> docs/reviews/evidence/item-342/isolated.sh dev-manta-base
# 1) shared profile: overlays then inline (does the first break the second?); 2) the same with a fresh profile each; 3) all eight at once on 4 cores, fresh profiles, 3 rounds.
command -v xdotool >/dev/null || { apt-get update -qq; apt-get install -y -qq xdotool openssl; } >/dev/null 2>&1
E=node_modules/electron/dist/electron; npm run build >/tmp/b 2>&1 || { tail /tmp/b; exit 8; }
mkdir -p /tmp/logs
one() { n=$(basename $1 .cjs); s=$(date +%s); XDG_CONFIG_HOME=$3 timeout 700 taskset -c 0-3 xvfb-run -a -s "-screen 0 1600x1000x24" $E --no-sandbox $1 >/tmp/logs/$n.$2.txt 2>&1; rc=$?
  echo "RESULT $n $2 exit=$rc secs=$(( $(date +%s)-s )) pass=$(grep -c 'PASS ' /tmp/logs/$n.$2.txt) fail=$(grep -c 'FAIL ' /tmp/logs/$n.$2.txt)"; }
S=$(mktemp -d); V=scripts/visual
one $V/wm-inline-electron.cjs alone $(mktemp -d)
one $V/wm-chrome-overlays-electron.cjs shared $S; one $V/wm-inline-electron.cjs shared $S
one $V/wm-chrome-overlays-electron.cjs fresh $(mktemp -d); one $V/wm-inline-electron.cjs fresh $(mktemp -d)
for r in 1 2 3; do for f in $V/*electron*.cjs; do one $f par$r $(mktemp -d) & done; wait; done
for r in $(seq 10); do one $V/wm-electron-probe.cjs solo$r $(mktemp -d); done
echo "--- FAIL lines"; grep 'FAIL ' /tmp/logs/*.txt | cut -c1-400 | sort | uniq -c
grep -L 'x' /dev/null; for f in /tmp/logs/wm-electron-probe.par*.txt; do echo "-- $f"; tail -4 $f | cut -c1-300; done
