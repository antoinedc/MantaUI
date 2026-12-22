# Set-up shared by every run: a repo of realistic size, the engines, the tool output.
set -u; export PATH=$PATH:/usr/local/bin; node -v; nproc; free -m | sed -n 2p
mkdir -p /tmp/eng /tmp/wt; cp -r /work /tmp/repo; cd /tmp/repo; git config --global user.email a@b.c; git config --global user.name b; git config --global safe.directory '*'; [ -d .git ] || git init -q; git add -A >/dev/null 2>&1; git commit -qm base >/dev/null; git ls-files | wc -l
cat /work/src/server/*.mjs | head -c 200000 > /tmp/bench-src.txt
(cd /tmp/eng; npm init -y >/dev/null; npm i --no-audit --no-fund @openai/codex@0.179.0 @earendil-works/pi-coding-agent@1.11.0 @anthropic-ai/claude-code@2.1.355 2>&1 | tail -3)
B="node /work/docs/reviews/2026-12-22-engine-bench/bench.mjs"
