#!/usr/bin/env bash
# Owner review of #486 PR 1: a join from other distributions (systemd in containers with full rights), then a repair that stops half way.
# Only through `~/.local/bin/fs-run.sh mantaui <worktree> <this file> dev-manta-base`.
cd /work && [ -f /root/run.sh ] || exit 1
echo '{"git_sha":"r1"}' > RELEASE.json
cat > /root/box.mjs <<'JS'
import { createServer } from "node:http";
import { createOwnServers } from "/work/src/server/ownServers.mjs";
const own = createOwnServers({ releaseRoot: "/work", boxId: () => "box-1", file: "/root/boxstate/own.json", cacheDir: "/root/boxstate/rel", log: (l) => console.log("[own]", l) });
createServer((q, s) => own.handle(q, s, q.url.split("?")[0]) || (s.writeHead(404), s.end())).listen(8787, "0.0.0.0");
createServer(async (q, s) => {
  const u = new URL(q.url, "http://x");
  try {
    const r = u.pathname === "/mint" ? await own.mintCommand("http://100.64.0.1:8787") : u.pathname === "/list" ? own.list() : await own.remove(u.searchParams.get("id"));
    s.end(typeof r === "object" && r.command ? r.command : JSON.stringify(r));
  } catch (e) { s.end(JSON.stringify({ thrown: e.message })); }
}).listen(8788, "127.0.0.1");
JS
mkdir -p /root/boxstate
ip link add mbox type dummy; ip addr add 100.64.0.1/32 dev mbox; ip link set mbox up
node /root/box.mjs > /root/box.log 2>&1 &
sleep 2
A=http://127.0.0.1:8788
try() { # name, image, package command, docker flags
  echo "## $1"
  mkdir -p /root/img/$1; printf 'FROM %s\nRUN %s\nCMD ["/sbin/init"]\n' "$2" "$3" > /root/img/$1/Dockerfile
  docker build -q -t t-$1 /root/img/$1 > /root/build.log 2>&1 || { tail -5 /root/build.log; return; }
  docker run -d --name $1 $4 --cgroupns=private --tmpfs /run --tmpfs /tmp:exec t-$1 >/dev/null; sleep 6
  docker exec $1 sh -c '. /etc/os-release; echo "$PRETTY_NAME, $(systemctl --version | head -1)"'
  C=$(curl -s $A/mint)
  docker exec $1 bash -c "${C/sudo /}" 2>&1 | tail -6
  sleep 20; docker exec $1 journalctl -u manta-ws@probe_ -o cat --no-pager 2>/dev/null | tail -4; echo "  box sees: $(curl -s $A/list)"
  I=$(curl -s $A/list | sed -n 's/.*"id":"\([^"]*\)".*/\1/p')
  [ -n "$I" ] && echo "  removed: $(curl -s "$A/remove?id=$I")" && sleep 4
  docker exec $1 bash -c 'echo "  left: $(ls -d /etc/systemd/system/manta* /opt/manta-releases /var/lib/manta-server /run/manta-login 2>/dev/null) $(getent passwd | grep -E "^(mw-|manta-)")"'
  docker rm -f $1 >/dev/null
}
try rocky9 rockylinux:9 'dnf install -y -q systemd git tar xz util-linux procps-ng shadow-utils curl-minimal findutils libatomic' '--privileged'
try debian12 debian:12 'apt-get update -qq && apt-get install -y -qq systemd systemd-sysv sudo git tar xz-utils util-linux procps curl' '--privileged'
try debian12atomic debian:12 'apt-get update -qq && apt-get install -y -qq systemd systemd-sysv git tar xz-utils util-linux procps curl libatomic1' '--privileged'
echo "## repair that stops half way: the old credential"
cat > /root/cred.mjs <<'JS'
import { createServer } from "node:http";
import { createOwnServers } from "/work/src/server/ownServers.mjs";
import { writeFileSync } from "node:fs";
const box = createOwnServers({ releaseRoot: "/work", boxId: () => "b", file: "/root/c/own.json", cacheDir: "/root/c/rel", release: async () => "r1", pack: async (_r, f) => writeFileSync(f, "x"), nodeSum: async () => "s", holdMs: 50 });
const h = createServer((q, s) => box.handle(q, s, q.url)); await new Promise((r) => h.listen(0, "127.0.0.1", r));
const post = async (n, b, c) => { const r = await fetch(`http://127.0.0.1:${h.address().port}/worker/v1/server/${n}`, { method: "POST", headers: c ? { authorization: `Server ${c}` } : {}, body: JSON.stringify(b) }); return [r.status, await r.json()]; };
const code = async () => (await box.mintCommand("https://b.example")).command.split("'").at(-2);
const [, one] = await post("join", { code: await code() });
console.log("poll before the repair", (await post("poll", { release: "r1" }, one.credential))[0]);
await post("join", { code: await code(), credential: one.credential });
for (let i = 0; i < 6; i++) console.log("running link polls, repair not finished:", (await post("poll", { release: "r1" }, one.credential))[0]);
const [st, other] = await post("join", { code: await code() }); console.log("another server joining from the same address", st, other.error ?? "");
process.exit();
JS
mkdir -p /root/c; node /root/cred.mjs
