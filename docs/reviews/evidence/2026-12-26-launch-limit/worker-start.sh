# Times the real worker's start on an image built by the real provision.sh. Runs on a throwaway machine.
set -uo pipefail
mkdir -p /work/out; exec > >(tee /work/out/log.txt) 2>&1
echo "cpu $(nproc) mem $(free -m | awk '/Mem/{print $2}')MB"
export IN=/root/manta-in; mkdir -p $IN
cp /work/scripts/worker/snapshot/{provision.sh,manta-worker.service} $IN/
tar -czf $IN/release.tgz -C /work src bin scripts docs package.json package-lock.json
git config --global user.name t; git config --global user.email t@t
git init -q -b main /root/p; echo x >/root/p/a; git -C /root/p add a; git -C /root/p commit -qm a
git -C /root/p bundle create -q $IN/project.bundle refs/heads/main; echo true > $IN/setup.sh
NODE_VERSION=$(cat /work/node-version)
t=$(date +%s); NODE_VERSION=$NODE_VERSION BASE_REF=refs/heads/main BRANCH=main bash $IN/provision.sh > /work/out/provision.txt 2>&1; echo "provision exit $? in $(( $(date +%s)-t )) s"
systemd-machine-id-setup >/dev/null 2>&1
ls -la /opt/opencode/opencode; du -sm /opt/manta /opt/node
rd() { awk '$3 ~ /^(vd[a-z]|sd[a-z]|nvme[0-9]+n[0-9]+)$/ {s+=$6} END{print int(s/2048)}' /proc/diskstats; }
D=/run/systemd/system/manta-worker.service.d; mkdir -p $D
n=0
one() { # name cold(0/1) no-network(0/1) read-limit
  n=$((n+1)); H=/home/w$n; P=$H/.manta-worker/default
  cp -a /home/manta-worker $H; install -d -m 700 -o manta-worker -g manta-worker $H/.manta-worker $P
  printf '%s' '{"url":"http://127.0.0.1:9","kind":"freestyle-task","workerId":"01JTESTWORKER0000000000000","credential":"x"}' > $P/credential.json
  chown manta-worker: $P/credential.json; chmod 600 $P/credential.json
  { echo '[Service]'; echo "Environment=HOME=$H"; echo 'KillMode=control-group'; [ $3 = 1 ] && echo 'PrivateNetwork=yes'; [ "$4" = 0 ] || echo "IOReadBandwidthMax=$(findmnt -no SOURCE /) $4"; } > $D/test.conf
  systemctl daemon-reload; sync; [ $2 = 1 ] && echo 3 > /proc/sys/vm/drop_caches
  b=$(rd); t0=$(date +%s%3N); systemctl start manta-worker
  for i in $(seq 1 450); do sleep 0.2; journalctl -u manta-worker -o cat --since "@$((t0/1000))" | grep -q 'link: ' && break; done
  e=$(rd)
  python3 - "$1" $t0 $((e-b)) "$P/state.json" <<'PY'
import sys,json,subprocess,datetime,re
n,t0,mb,f=sys.argv[1:5];t0=int(t0)
o=subprocess.run(['journalctl','-u','manta-worker','-o','cat','--since','@%d'%(t0//1000)],capture_output=True,text=True).stdout
d=None
for l in o.splitlines():
  m=re.match(r'(\d{4}-\S+Z) \w+ link: ',l)
  if m: d=datetime.datetime.fromisoformat(m[1].replace('Z','+00:00')).timestamp()*1000; break
s=json.load(open(f)); g=lambda k:(s.get(k,{}).get('since') or 0)
print(f"{n:12s} daemon {(s['startedAt']-t0)/1000:6.2f}  engine up {(g('engine')-t0)/1000:6.2f}  first dial {(d-t0)/1000 if d else None}  read {mb} MB",flush=True)
if not d: print(o[-1500:])
PY
  systemctl stop manta-worker
}
for i in 1 2 3; do one cold$i 1 0 0; one warm$i 0 0 0; done
one offline1 0 1 0; one offline2 0 1 0
one read40M 1 0 40M; one read20M 1 0 20M; one read10M 1 0 10M
cp $H/.manta-worker/default/engine.log /work/out/engine-read10M.log
echo "--- pieces, cold"
for c in "node -e 0" "/opt/opencode/opencode --version"; do sync; echo 3 > /proc/sys/vm/drop_caches; b=$(rd); s=$(date +%s%3N); runuser -u manta-worker -- env HOME=/home/w1 PATH=/usr/local/bin:/usr/bin:/bin $c >/dev/null 2>&1; echo "$c: $(( $(date +%s%3N)-s )) ms, $(( $(rd)-b )) MB"; done
