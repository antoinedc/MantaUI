# Set-up of the throwaway VM (sourced by every job): Node 24 (as the live box), packages, tmux, a repo, the scripted model on api.anthropic.com's address.
set -u; [ "$(pwd)" = /work ] || { echo "refused: not the VM's /work"; exit 2; }; touch /tmp/THROWAWAY_VM
export PATH=$PATH:/usr/local/bin; mkdir -p /tmp/wt /tmp/tls /tmp/m /work/out; V=24.19.0
curl -fsSL https://nodejs.org/dist/v$V/node-v$V-linux-x64.tar.xz | tar -xJ -C /opt; export PATH=/opt/node-v$V-linux-x64/bin:$PATH; node -v; nproc
which tmux >/dev/null || (apt-get update -qq; apt-get install -y -qq tmux) >/dev/null 2>&1; tmux -V
cd /work; [ -d node_modules/ws ] && [ -d node_modules/yaml ] || npm ci --no-audit --no-fund 2>&1 | tail -3
mkdir -p /tmp/repo; tar -c --exclude=./node_modules --exclude=./.bench --exclude=./out --exclude=./.git . | tar -x -C /tmp/repo; cat /work/src/server/*.mjs | head -c 200000 > /tmp/repo/bench-src.txt
cd /tmp/repo; git config --global user.email a@b.c; git config --global user.name b; git config --global safe.directory '*'; git init -q -b main; git add -A >/dev/null 2>&1; git commit -qm base >/dev/null; git ls-files | wc -l
openssl req -x509 -newkey rsa:2048 -nodes -days 3 -subj /CN=api.anthropic.com -addext subjectAltName=DNS:api.anthropic.com -keyout /tmp/tls/key.pem -out /tmp/tls/cert.pem 2>/dev/null
printf "127.0.0.1 api.anthropic.com\n127.0.0.1 opencode.ai\n127.0.0.1 api.openai.com\n127.0.0.1 openrouter.ai\n" >> /etc/hosts; cp /tmp/tls/cert.pem /usr/local/share/ca-certificates/mock.crt; update-ca-certificates >/dev/null 2>&1; export NODE_EXTRA_CA_CERTS=/tmp/tls/cert.pem
sed 's#/tmp/bench-src.txt#bench-src.txt#g' /work/docs/reviews/2026-12-22-server-load/mock-model.mjs > /tmp/mock-model.mjs
sed -i 's/^export const MAX_RUNNING_JOBS = 10;/export const MAX_RUNNING_JOBS = 60;/' /work/src/server/delegate.mjs; ulimit -n 65535; B="node /work/docs/reviews/2026-12-22-server-load/run.mjs"
node /work/docs/reviews/2026-12-22-server-load/parse-speed.mjs /work/.bench/state/delegate-jobs.json
