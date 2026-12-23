# fs-run.sh mantaui <worktree> docs/reviews/evidence/item-342/job.sh dev-manta-base     (FSRUN_OUT=<dir> for logs)
# Runs every scripts/visual/*-electron*.cjs as it is on the checked-out commit; ROUNDS times each, one after the other. PAR=1 (edit below): all at once.
ROUNDS=2; PAR=0
command -v xdotool >/dev/null || { apt-get update -qq; apt-get install -y -qq xdotool openssl; } >/dev/null 2>&1
nproc; free -g | sed -n 2p; which xdotool openssl xvfb-run
E=node_modules/electron/dist/electron; ls -la $E || exit 9
s=$(date +%s); npm run build >/tmp/build.txt 2>&1 || { tail -20 /tmp/build.txt; exit 8; }; echo "build $(( $(date +%s)-s ))s"
rm -rf /tmp/logs; mkdir -p /tmp/logs
one() { n=$(basename $1 .cjs); s=$(date +%s); timeout 1200 xvfb-run -a -s "-screen 0 1600x1000x24" $E --no-sandbox $1 >/tmp/logs/$n.$2.txt 2>&1; rc=$?
  echo "RESULT $n round=$2 exit=$rc secs=$(( $(date +%s)-s )) pass=$(grep -c 'PASS ' /tmp/logs/$n.$2.txt) fail=$(grep -c 'FAIL ' /tmp/logs/$n.$2.txt)"; }
for r in $(seq $ROUNDS); do for f in scripts/visual/*electron*.cjs; do if [ $PAR = 1 ]; then one $f $r & else one $f $r; fi; done; wait; done
echo "--- FAIL lines"; grep -h 'FAIL ' /tmp/logs/*.txt | sort | uniq -c | cut -c1-600
for f in /tmp/logs/*.txt; do grep -q 'PASS ' $f || { echo "--- no PASS in $f"; tail -15 $f | cut -c1-400; }; done
rm -rf out; mkdir -p out; cp /tmp/logs/*.txt out/
