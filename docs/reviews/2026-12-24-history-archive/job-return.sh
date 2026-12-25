# fs-run job (BENCH=1 for the reader timings; return-time.mjs needs docs/reviews/2026-12-24-history-retention/ from branch 93-tech-check-conversation-histo): hard round-trip cases, reader timings gzip against zstd, then return time into a 15 GB history at the dev box's disk speed.
set -u; touch /tmp/THROWAWAY_VM; mkdir -p out; D=docs/reviews/2026-12-24-history-archive; which tmux >/dev/null || (apt-get update -qq; apt-get install -y -qq tmux) >/dev/null 2>&1; ulimit -n 65535
node $D/hardcases.mjs 2>&1 | tee out/hardcases.txt
[ -n "${BENCH:-}" ] && { echo "== gzip"; node $D/bench.mjs 2>&1 | grep -v "^  " | tee out/bench-gzip.txt; echo "== zstd"; ZSTD=1 node $D/bench.mjs 2>&1 | grep -v "^  " | tee out/bench-zstd.txt; rm -f /var/tmp/*.db*; }
RIOPS=1000 timeout 3000 node $D/return-time.mjs 2>&1 | tail -20 | cut -c1-600
