// Read-only: turns manta-server's journal into the numbers of the backend speed check (#208, #272, #274). Usage, on the box:
//   journalctl --user -u manta-server --since "<deploy time>" -o cat --no-pager | node docs/reviews/evidence/speed-check/speed-check.mjs
// Uptime is counted from the one-a-minute [mem] lines, so hours when the server was down or hung don't dilute the rates.
import { createInterface } from "node:readline";

const median = (a) => (a.length ? a.slice().sort((x, y) => x - y)[Math.ceil(a.length / 2) - 1] : null);
const LIST = "agents:conversations";
let mem = 0, loopOver2s = 0, starts = 0, rpcMinutes = 0, folded = 0, askSession = 0, askWhole = 0, timedOut = 0;
const freezes = [], top = new Map(), list = [], ocReq = [];
const row = (line, name) => {
  const part = line.split(" | ").slice(1).find((p) => p.startsWith(`${name} n=`));
  if (!part) return null;
  const get = (k) => Number(part.match(new RegExp(` ${k}=([\\d.]+)`))?.[1]);
  return { n: get("n"), p50: get("p50"), max: get("max") };
};
for await (const line of createInterface({ input: process.stdin })) {
  if (line.includes("[mem] ")) {
    mem++;
    if (Number(line.match(/loopMax=(\d+)ms/)?.[1]) >= 2000) loopOver2s++;
  } else if (line.includes("[cpu-profile] main thread frozen ")) {
    freezes.push(Number(line.match(/frozen ([\d.]+)s/)?.[1]));
    const fn = line.match(/top self time: (.*?) [\d.]+%/)?.[1] ?? "?";
    top.set(fn, (top.get(fn) ?? 0) + 1);
  } else if (line.includes("[latency] rpc ")) {
    rpcMinutes++;
    const r = row(line, LIST);
    if (r) list.push(r);
    else if (line.includes("| (rest) ")) folded++;
  } else if (line.includes("[latency] oc-req ")) {
    const r = row(line, `rpc:${LIST}`);
    if (r) ocReq.push(r.n);
  } else if (line.includes("[pending-asks] couldn't read the asks of ")) askSession++;
  else if (line.includes("[pending-asks] couldn't read opencode's open questions")) askWhole++;
  else if (line.includes("manta listening on ") && !line.includes("(tailnet)")) starts++;
  if (line.includes("the read did not answer within 60 s")) timedOut++;
}
const hours = mem / 60;
const rate = (n) => (hours ? (n / hours).toFixed(1) : "n/a");
console.log(`uptime: ${hours.toFixed(1)} h (${mem} minutes with a [mem] line), server starts: ${starts}${hours < 20 ? "   ** under 20 h: not a full run **" : ""}`);
console.log(`freezes >= 2 s: ${freezes.length} = ${rate(freezes.length)}/h, ${rate(freezes.reduce((a, b) => a + b, 0))} s/h, longest ${freezes.length ? Math.max(...freezes) : 0} s   (target < 5/h)`);
console.log(`  cross-check, minutes with a pause >= 2 s: ${loopOver2s} = ${rate(loopOver2s)}/h`);
for (const [fn, n] of [...top].sort((a, b) => b[1] - a[1]).slice(0, 5)) console.log(`  ${n} x led by ${fn}`);
console.log(`conversation list: median of the minutes' p50 ${median(list.map((r) => r.p50)) ?? "n/a"} ms over ${list.length} minutes, ${list.filter((r) => r.max >= 5000).length} minutes with a call >= 5 s   (target < 300 ms)`);
console.log(`  not visible: up to ${folded} of ${rpcMinutes} minutes (absent, or cheap enough to be folded into "(rest)"), so the median leans high`);
console.log(`  opencode requests it made: ${ocReq.reduce((a, b) => a + b, 0)} in ${ocReq.length} minutes, most in one minute ${ocReq.length ? Math.max(...ocReq) : 0}`);
console.log(`pending-asks couldn't read: one chat ${askSession}, whole pass ${askWhole}, together ${rate(askSession + askWhole)}/h`);
console.log(`agent reads that hit the 60 s limit: ${timedOut} log lines`);
