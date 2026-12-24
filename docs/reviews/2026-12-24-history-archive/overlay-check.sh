# fs-run job: 1) OpenCode's session routes; 2) every history-reader test of the repo with ALL its conversations moved to the archive (prototype overlay);
# 3) reader timings, all live against 75% archived.
set -u; mkdir -p /work/out; D=docs/reviews/2026-12-24-history-archive
node $D/routes.mjs > out/routes.txt 2>&1; tail -3 out/routes.txt
T=$(grep -lE "opencodeV2DbFixture|withFixtureDb" src/server/*.test.mjs src/server/**/*.test.mjs | sort -u)
node --import ./scripts/testSandbox.mjs --test $T > out/before.txt 2>&1; grep -E "^. (tests|pass|fail) " out/before.txt
node $D/patch-prototype.mjs
node --import ./scripts/testSandbox.mjs --test $T > out/after.txt 2>&1; grep -E "^. (tests|pass|fail) " out/after.txt
grep -E "^\s*not ok|^✖|^\s+✖" out/after.txt | sort -u | head -60
node $D/bench.mjs 2>&1 | tee out/bench.txt
