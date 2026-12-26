// What tmux costs at a given number of chat windows, on a PRIVATE tmux socket (TMUX_TMPDIR). Never point it at a live box's tmux.
// Run from the repo root: TMUX_TMPDIR=$(mktemp -d) MANTA_STATE_HOME=$(mktemp -d) node docs/reviews/2026-12-26-tmux-removal/bench.mjs <windows> <workspaces>
import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
if (!process.env.TMUX_TMPDIR || !process.env.MANTA_STATE_HOME) throw new Error("private TMUX_TMPDIR and MANTA_STATE_HOME are required");
const tmux = await import("../../../src/server/tmux.mjs");
const { collectPanes } = await import("../../../src/server/status.mjs");
const [windows, spaces] = [Number(process.argv[2] ?? 190), Number(process.argv[3] ?? 17)];
const q = (a, p) => a.toSorted((x, y) => x - y)[Math.min(a.length - 1, Math.floor(a.length * p))].toFixed(1);
const show = (name, a) => console.log(`${name}: n=${a.length} p50=${q(a, 0.5)}ms p95=${q(a, 0.95)}ms max=${q(a, 1)}ms`);
const time = async (n, f) => { const out = []; for (let i = 0; i < n; i++) { const t = performance.now(); await f(i); out.push(performance.now() - t); } return out; };
const oc = { createSession: async () => ({ id: `ses_${Math.random().toString(36).slice(2)}` }) };
const made = [];
for (let i = 0; i < windows; i++) {
  const t = performance.now(), s = `ws${i % spaces}`;
  if (i < spaces) await tmux.newSession({ name: s, cwd: "/tmp", windowName: `chat ${i}`, chatMode: true, oc });
  else await tmux.newWindow({ sessionName: s, windowName: `chat ${i}`, cwd: "/tmp", chatMode: true, oc });
  made.push(performance.now() - t);
}
show("create a chat window, tmux part (create + stamps + listing)", made);
show("list everything (uncached)", await time(100, () => (tmux._resetProjectListCache(), tmux.listProjects())));
show("list everything (shared copy, inside 1 s)", await time(100, () => tmux.listProjects()));
show("status poll, no terminal windows", await time(50, () => collectPanes()));
await tmux.newWindow({ sessionName: "ws0", windowName: "term", cwd: "/tmp" });
show("status poll, one terminal window", await time(50, () => collectPanes()));
show("rename a window", await time(30, (i) => tmux.renameWindow({ sessionName: "ws1", windowIndex: 0, newName: `n${i}` })));
show("select a window", await time(30, () => tmux.selectWindow({ sessionName: "ws1", windowIndex: 0 })));
// memory: PSS (shared pages split), the tmux server and every process below it
const pid = Number(execFileSync("tmux", ["display-message", "-p", "#{pid}"], { encoding: "utf8" }));
const procs = readdirSync("/proc").filter((d) => /^\d+$/.test(d)).flatMap((d) => { try { const s = readFileSync(`/proc/${d}/stat`, "utf8"); return [{ pid: +d, comm: s.match(/\((.*)\)/)[1], ppid: +s.slice(s.lastIndexOf(")") + 2).split(" ")[1] }]; } catch { return []; } });
const kids = new Set([pid]); for (let grew = true; grew;) { grew = false; for (const p of procs) if (kids.has(p.ppid) && !kids.has(p.pid)) { kids.add(p.pid); grew = true; } }
const by = {}; for (const p of procs.filter((x) => kids.has(x.pid))) { const pss = Number(/^Pss:\s+(\d+)/m.exec(readFileSync(`/proc/${p.pid}/smaps_rollup`, "utf8"))[1]); const b = (by[p.pid === pid ? "tmux server" : p.comm] ??= { n: 0, kb: 0 }); b.n++; b.kb += pss; }
console.log("processes:", JSON.stringify(by), "total MB (PSS)", (Object.values(by).reduce((a, b) => a + b.kb, 0) / 1024).toFixed(1));
// the same answer from memory: what a record-backed list would cost
const list = await tmux.listProjects(); show("the same list copied from memory", await time(100, () => structuredClone(list)));
execFileSync("tmux", ["kill-server"]);
