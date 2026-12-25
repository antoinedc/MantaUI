#!/usr/bin/env bash
# Owner review of #486 PR 1: the real box routes and a real join, attack, update and remove, then the shipped machine test.
# It CHANGES the machine: only through `~/.local/bin/fs-run.sh mantaui <worktree> <this file> dev-manta-base`.
cd /work && [ -f /root/run.sh ] || exit 1; mkdir -p out
NODE=$(command -v node)
echo '{"git_sha":"r1"}' > RELEASE.json
cat > /root/box.mjs <<'JS'
import { createServer } from "node:http";
import { createOwnServers } from "/work/src/server/ownServers.mjs";
const own = createOwnServers({ releaseRoot: "/work", boxId: () => "box-1", file: "/root/boxstate/own.json", cacheDir: "/root/boxstate/rel", log: (l) => console.log("[own]", l), ...(process.env.BAD_NODE_SUM ? { nodeSum: async () => { throw new Error("nodejs.org down"); } } : {}) });
createServer((q, s) => { const p = q.url.split("?")[0]; const t = Date.now(); s.on("finish", () => p.endsWith("/result") || console.log(new Date().toISOString().slice(11, 19), q.method, p, s.statusCode, Date.now() - t + "ms")); own.handle(q, s, p) || (s.writeHead(404), s.end()); }).listen(8787, "0.0.0.0");
createServer(async (q, s) => {
  const u = new URL(q.url, "http://x"); let b = "";
  for await (const c of q) b += c;
  try {
    const r = u.pathname === "/mint" ? await own.mintCommand("http://100.64.0.1:8787") : u.pathname === "/list" ? own.list() : u.pathname === "/remove" ? await own.remove(u.searchParams.get("id")) : await own.send(u.searchParams.get("id"), u.searchParams.get("w").split(" "), b || undefined);
    s.end(typeof r === "object" && r.command ? r.command : JSON.stringify(r));
  } catch (e) { s.end(JSON.stringify({ thrown: e.message })); }
}).listen(8788, "127.0.0.1");
JS
mkdir -p /root/boxstate
ip link add mbox type dummy; ip addr add 100.64.0.1/32 dev mbox; ip link set mbox up
box() { pkill -f /root/box.mjs; sleep 1; env "$@" $NODE /root/box.mjs >>/root/box.log 2>&1 & sleep 2; }
A=http://127.0.0.1:8788
adm() { curl -s "$A$1"; }
id1() { adm /list | sed -n 's/.*"id":"\([^"]*\)".*/\1/p'; }
daemon() { pgrep -u mw-a -f 'worker run' | head -1; }
left() { echo "  left: units=[$(ls /etc/systemd/system | grep manta | tr '\n' ' ')] users=[$(getent passwd | grep -E '^(mw-|manta-login)' | cut -d: -f1 | tr '\n' ' ')] dirs=[$(ls -d /var/lib/manta-server /opt/manta-releases /run/manta-login /root/.manta-probe 2>/dev/null | tr '\n' ' ')] procs=[$(pgrep -af manta-releases | head -3)] rows=$(adm /list | grep -o '"id"' | wc -l)"; }
waitup() { for i in $(seq 60); do adm /list | grep -q '"walls":true' && return; sleep 1; done; echo "  never seen with walls"; }
. /etc/os-release; echo "## $PRETTY_NAME $(uname -r) $(systemctl --version | head -1) disk $(df -h /opt | tail -1)"
box X=1

echo "## 1 join refused when the network wall does not work"
mkdir -p "/etc/systemd/system/manta-ws@.service.d"; printf '[Service]\nIPAddressDeny=\n' > "/etc/systemd/system/manta-ws@.service.d/zz-nowall.conf"
C=$(adm /mint); time bash -c "$C"; echo "  exit $?"; left
rm -rf "/etc/systemd/system/manta-ws@.service.d"; systemctl daemon-reload

echo "## 2 join"
C=$(adm /mint); time bash -c "$C"; echo "  exit $?"; waitup; adm /list; echo; left
echo "## 2b same code again"; bash -c "$C"; echo "  exit $?"

I=$(id1)
echo "## 3 port attack while a workspace is being made"
S=/var/lib/manta-server
mkdir -p $S/images/big/project; for i in $(seq 1 60); do mkdir $S/images/big/project/d$i; for j in $(seq 1 700); do echo x > $S/images/big/project/d$i/f$j; done; done; head -c 1500M /dev/urandom > $S/images/big/project/blob
useradd -m attacker 2>/dev/null
cat > /tmp/att.mjs <<'JS'
import net from "node:net";
// connects without pause; the moment the port is free it takes it
const t0 = Date.now(); let conns = 0, refused = 0;
const grab = () => new Promise((r) => { const s = net.createServer((c) => { c.once("data", (d) => console.log("STOLEN request:", d.toString().split("\r\n")[0])); }); s.once("error", () => r(false)); s.listen(8800, "127.0.0.1", () => r(true)); });
while (Date.now() - t0 < Number(process.argv[2])) {
  const ok = await new Promise((r) => { const c = net.connect(8800, "127.0.0.1", () => { c.write("GET /x HTTP/1.1\r\n\r\n"); setTimeout(() => { c.destroy(); r(true); }, 20); }); c.once("error", () => r(false)); });
  ok ? conns++ : refused++;
  if (!ok && conns && await grab()) { console.log(`PORT 8800 TAKEN by ${process.getuid()} after ${Date.now() - t0} ms, ${conns} connections`); await new Promise((r) => setTimeout(r, 60000)); process.exit(); }
  await new Promise((r) => setTimeout(r, 5));
}
console.log(`port not taken: ${conns} connections, ${refused} refused`);
JS
cp $NODE /tmp/node; chmod 755 /tmp/node; chmod 644 /tmp/att.mjs
setpriv --reuid=attacker --regid=attacker --clear-groups /tmp/node /tmp/att.mjs 40000 > /tmp/att.log 2>&1 &
curl -s "$A/send?id=$I&w=make+a+--image+big+--limit-ms+3600000+--keep-ms+3600000"; echo
echo "  socket: $(systemctl is-active manta-ws@a.socket), service: $(systemctl is-active manta-ws@a.service)"
cat /tmp/att.log; journalctl -u 'manta-ws@a.socket' -o cat --no-pager | tail -5
printf '{"url":"http://100.64.0.1:8787","code":"abc","kind":"byo"}' | curl -s --data-binary @- "$A/send?id=$I&w=start+a"; echo
sleep 3; echo "  after start: port $(tail -1 /etc/systemd/system/manta-ws@a.socket.d/port.conf) socket $(systemctl is-active manta-ws@a.socket) service $(systemctl is-active manta-ws@a.service)"
echo "## 3b attack on a running workspace while its daemon is killed 15 times"
pkill -f att.mjs; sleep 1; P=$(sed -n 's/^ListenStream=.*:\([0-9]*\)$/\1/p' /etc/systemd/system/manta-ws@a.socket.d/port.conf); sed -i "s/8800/$P/g" /tmp/att.mjs
setpriv --reuid=attacker --regid=attacker --clear-groups /tmp/node /tmp/att.mjs 25000 > /tmp/att2.log 2>&1 & AP=$!
for i in $(seq 15); do D=$(daemon); [ -n "$D" ] && kill -9 $D; sleep 1.3; done
wait $AP; cat /tmp/att2.log; echo "  socket $(systemctl is-active manta-ws@a.socket) service $(systemctl is-active manta-ws@a.service)"

echo "## 4 update while a workspace runs"
echo '{"git_sha":"r2"}' > RELEASE.json
T=$(date +%s); for i in $(seq 200); do adm /list | grep -q '"release":"r2"' && break; sleep 1; done; echo "  on r2 after $(( $(date +%s) - T )) s"; waitup; ls /opt/manta-releases; echo "  service $(systemctl is-active manta-ws@a.service), $(adm /list)"
echo "## 5 a failed update: the box can't reach nodejs.org; can the server still be commanded?"
echo '{"git_sha":"r3"}' > RELEASE.json; box BAD_NODE_SUM=1; sleep 35
tail -4 /root/box.log; timeout 30 curl -s -m 25 "$A/send?id=$I&w=readings" || echo "  NO ANSWER to a command in 25 s"; echo
echo "## 6 run the command again (a repair)"
echo '{"git_sha":"r2"}' > RELEASE.json; box X=1; sleep 32
echo "  before: $(timeout 30 curl -s -m 25 "$A/send?id=$I&w=readings" || echo 'NO ANSWER')"
echo "  run again:"; C=$(adm /mint); bash -c "$C"; echo "  exit $?"; sleep 5; waitup; adm /list; echo
echo "## 7 remove while an update is under way"
echo '{"git_sha":"r4"}' > RELEASE.json
for i in $(seq 120); do [ -d /opt/manta-releases/r4.new/app/node_modules ] && break; sleep 0.5; done; ls /opt/manta-releases
time adm "/remove?id=$(id1)"; echo; sleep 60; left; journalctl -u manta-link -o cat --no-pager | tail -8; ls -la /opt/manta-releases /var/lib/manta-server 2>/dev/null | head -20
echo "## clean by hand"; systemctl stop manta-link 2>/dev/null; pkill -u mw-a; rm -rf /etc/systemd/system/manta* /opt/manta-releases /var/lib/manta-server /run/manta-login; systemctl daemon-reload; systemctl reset-failed; userdel mw-a 2>/dev/null; userdel manta-login 2>/dev/null
echo "## 8 join, plain remove"
echo '{"git_sha":"r5"}' > RELEASE.json; rm -rf /root/boxstate/*; box X=1
C=$(adm /mint); bash -c "$C"; echo "  exit $?"; waitup; time adm "/remove?id=$(id1)"; echo; sleep 4; left
echo "## 9 join, then the shipped machine test"
C=$(adm /mint); bash -c "$C" ; waitup; systemctl stop manta-link; rm -f /run/manta-login/walls-ok
MANTA_SERVER_E2E=1 timeout 1500 /opt/manta-releases/current/node/bin/node /opt/manta-releases/current/app/scripts/worker/server/vm.e2e.mjs 2>&1 | tail -150
