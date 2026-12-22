# Set-up of a throwaway VM: a repo of realistic size, the engines, and a certificate so that api.anthropic.com is the scripted model on this VM. Sourced by every job.
set -u; export PATH=$PATH:/usr/local/bin; mkdir -p /tmp/eng /tmp/wt /tmp/tls /work/out; V=22.22.2
case "$(node -v)" in v22.2[2-9]*|v2[4-9]*) ;; *) curl -fsSL https://nodejs.org/dist/v$V/node-v$V-linux-x64.tar.xz | tar -xJ -C /opt && export PATH=/opt/node-v$V-linux-x64/bin:$PATH;; esac
node -v; nproc; free -m | sed -n 2p
cp -r /work /tmp/repo; cd /tmp/repo; git config --global user.email a@b.c; git config --global user.name b; git config --global safe.directory '*'; [ -d .git ] || git init -q; git add -A >/dev/null 2>&1; git commit -qm base >/dev/null
cat /work/src/server/*.mjs | head -c 200000 > /tmp/bench-src.txt
(cd /tmp/eng; npm init -y >/dev/null; npm i --no-audit --no-fund --ignore-scripts @earendil-works/pi-coding-agent@1.11.0 @earendil-works/pi-durable@1.11.0 @earendil-works/chord@1.11.0 2>&1 | tail -2)
openssl req -x509 -newkey rsa:2048 -nodes -days 3 -subj /CN=api.anthropic.com -addext subjectAltName=DNS:api.anthropic.com -keyout /tmp/tls/key.pem -out /tmp/tls/cert.pem 2>/dev/null
echo "127.0.0.1 api.anthropic.com" >> /etc/hosts; cp /tmp/tls/cert.pem /usr/local/share/ca-certificates/mock.crt; update-ca-certificates >/dev/null 2>&1; export NODE_EXTRA_CA_CERTS=/tmp/tls/cert.pem
D=/work/docs/reviews/2026-12-22-engine-switch; B="node $D/bench.mjs"; ulimit -n 65535
