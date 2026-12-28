// #93: the REAL mover (src/server/historyMover.mjs, inside the real manta-server) on a synthetic history. THROWAWAY VM ONLY (writes ~15 GB, drops caches).
// History as in docs/reviews/2026-12-24-history-retention/ (branch 93-tech-check-conversation-histo): tree shape, message counts, ages and size quantiles only.
// MODE=pace   unmodified mover, disk capped, 8 chats running. A random sample of the small trees may move, so every size and age is represented.
// MODE=large  disk capped, trees holding a conversation over 1,000 messages; only the wait between passes is shortened (5 min -> 15 s).
// MODE=bulk   no cap, no pauses: the whole backlog, for disk use and completeness; full text search before and after WITH the cap.
// What may move is chosen with webhooks.json, which the mover reads as "protected", so no code decides it but the mover's own.
import { spawn, execSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync, statfsSync, writeFileSync, appendFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { ensureBinary } from "../../../scripts/opencode-v2/fetch-binary.mjs";
import { writeMantaConfig } from "../../../scripts/opencode-v2/e2e-check.mjs";
if (!existsSync("/tmp/THROWAWAY_VM")) { console.error("refused: not a throwaway VM"); process.exit(2); }

const { MODE = "pace", RIOPS = "1000" } = process.env, SMALL = +(process.env.SMALL ?? 0), MINUTES = +(process.env.MINUTES ?? 90);
const HERE = new URL(".", import.meta.url).pathname, R = "/var/tmp/pace", DB = `${R}/oc.db`, ARCH = `${R}/opencode-archive.db`, OUT = "/work/out", DELS = `${OUT}/deletes.jsonl`;
const OC = "http://127.0.0.1:4096", MS = "http://127.0.0.1:8787", MOCK = "http://127.0.0.1:7001";
mkdirSync(`${R}/repo`, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clock = (t = Date.now()) => new Date(t).toISOString().slice(11, 19);
const say = (k, v) => { const l = `${clock()} ${k} ${typeof v === "string" ? v : JSON.stringify(v)}`; console.log(l); appendFileSync(`${OUT}/results.txt`, l + "\n"); };
const q = (v, p) => { const s = [...v].sort((a, b) => a - b); return s.length ? +s[Math.min(s.length - 1, Math.floor(s.length * p))].toFixed(1) : 0; };
const HOME = `${R}/home`, env = { PATH: process.env.PATH, HOME, LANG: "C.UTF-8", TERM: "xterm-256color", TMUX_TMPDIR: `${R}/tmux`, XDG_CONFIG_HOME: `${HOME}/.config`, OPENCODE_DB: DB, MANTA_OPENCODE_DB: DB,
  OPENCODE_PASSWORD: "p", MANTA_OPENCODE_PASSWORD: "p", ANTHROPIC_API_KEY: "mock", OPENCODE_DISABLE_AUTOUPDATE: "1", MANTA_AUTH_DISABLED: "1", MANTA_GATEWAY_BASE: "off", MANTA_MOBILE_HOST: "127.0.0.1", MANTA_MOBILE_PORT: "8787", DELETE_LOG: DELS };
for (const d of [`${HOME}/.config/opencode`, `${HOME}/.manta`, env.TMUX_TMPDIR]) mkdirSync(d, { recursive: true });
const kids = [];
const run = (name, cmd, args, o = {}) => { const p = spawn("bash", ["-c", `exec "$0" "$@" >> ${OUT}/${name}.log 2>&1`, cmd, ...args], { stdio: "ignore", env, ...o }); kids.push(p); return p; };
process.on("exit", () => kids.forEach((k) => k.kill("SIGKILL")));
const H = { authorization: "Basic " + Buffer.from("opencode:p").toString("base64"), "content-type": "application/json" };
const oc = async (m, p, b) => { const r = await fetch(OC + p, { method: m, headers: H, body: b && JSON.stringify(b) }); const t = await r.text(); if (!r.ok) throw Error(`${m} ${p} ${r.status} ${t.slice(0, 200)}`); return t ? JSON.parse(t) : null; };
const until = async (f, ms = 180000) => { const t = Date.now(); for (;;) { try { return await f(); } catch (e) { if (Date.now() - t > ms) throw e; await sleep(200); } } };
const sh = (c) => execSync(c, { shell: "/bin/bash" }).toString().trim();
sh(`cd ${R}/repo && git init -q -b main . && git config user.email a@b.c && git config user.name b && echo x > a && git add -A && git commit -qm x`);
writeFileSync("/tmp/bench-src.txt", readFileSync("/work/src/server/agents.mjs").subarray(0, 200000));
const bin = await ensureBinary();
writeMantaConfig(env, MOCK);
say("mode", { MODE, RIOPS, SMALL, MINUTES, opencode: sh(`${bin} --version`), node: process.version });
run("mock", "node", ["docs/reviews/2026-12-22-server-load/mock-model.mjs"], { cwd: "/work", env: { ...process.env, WARM: 3, WARM_KB: 12, TOKENS: 120, RATE: 40, SLEEP: 2 } });

// Each program gets its own cap: on the dev box four readers at once each still see 1.2 ms a read (2026-12-28), so the limit is per reader, not shared.
let disk = null;
const cap = (name, pid) => {
  if (!disk) { const dev = sh(`stat -c '%Hd:%Ld' ${DB}`); disk = existsSync(`/sys/dev/block/${dev}/partition`) ? sh(`cat /sys/dev/block/${dev}/../dev`) : dev; }
  const g = `/sys/fs/cgroup/${name}`;
  sh(`echo +io > /sys/fs/cgroup/cgroup.subtree_control; mkdir -p ${g}; echo "${disk} riops=${RIOPS}" > ${g}/io.max`);
  if (pid) sh(`echo ${pid} > ${g}/cgroup.procs`);
  say("disk cap", { name, max: sh(`cat ${g}/io.max`) });
};
const capped = MODE !== "bulk";
let ocp, srv;
const boot = async () => {
  const t = Date.now();
  ocp = run("opencode", bin, ["serve", "--hostname", "127.0.0.1", "--port", "4096"], { cwd: `${R}/repo` });
  if (capped && existsSync(`${R}/built`)) cap("ocpace", ocp.pid);
  await until(() => oc("GET", "/api/session?limit=5"));
  return Date.now() - t;
};
const kill = async (p, sig = "SIGTERM") => { const g = new Promise((r) => p.once("exit", r)); p.kill(sig); await Promise.race([g, sleep(20000).then(() => p.kill("SIGKILL"))]); };
await boot();
const newChat = async () => (await oc("POST", "/api/session", { location: { directory: `${R}/repo` }, model: { providerID: "anthropic", id: "claude-haiku-4-5" } })).data.id;
const seed = await newChat();
await oc("POST", `/api/session/${seed}/prompt`, { text: "hello" });
await sleep(6000);
await kill(ocp);

// ---- the history ----
let S = JSON.parse(readFileSync(`${HERE}/sessions.json`)); // [parent index, messages, first activity, last activity (minutes ago)]
if (SMALL) { // every nth tree, for a quick try of the script
  const root = (i) => (S[i][0] < 0 ? i : root(S[i][0])), keep = S.map((_, i) => root(i) % SMALL === 0 || S[root(i)][1] === 3011), at = new Map();
  let k = 0;
  keep.forEach((y, i) => y && at.set(i, k++));
  S = S.filter((_, i) => keep[i]).map(([p, ...x]) => [p < 0 ? -1 : at.get(p), ...x]);
}
const Q = JSON.parse(readFileSync(`${HERE}/sizes.json`)).slice(0, 500), T0 = Date.now(), bytes = new Float64Array(S.length);
// ids as OpenCode makes them: they begin with the time, so neighbours in time are neighbours in the id index
let c0 = 0;
const rnd = (n) => randomBytes(n).toString("base64url").replace(/[-_]/g, "0").slice(0, n);
const makeId = (p, t) => `${p}_${(BigInt(Math.round(t)) * 4096n + BigInt(c0++ % 4096)).toString(16).padStart(12, "0").slice(-12)}${rnd(14)}`;
const id = S.map(([, , a]) => makeId("ses", T0 - a * 6e4));
{
  Q[499] = Math.max(Q[498], 11971 * 500 - Q.slice(0, 499).reduce((a, b) => a + b, 0)); // mean = the measured 11,971 bytes
  const t = Date.now(), d = new DatabaseSync(DB);
  d.exec("PRAGMA synchronous=OFF; PRAGMA cache_size=-3000000; PRAGMA foreign_keys=OFF;");
  const sr = d.prepare("select * from session_v2 where id=?").get(seed), sc = Object.keys(sr);
  const mr = d.prepare("select * from session_message where session_id=? and type='assistant' limit 1").get(seed), ir = d.prepare("select * from instruction_state where session_id=?").get(seed);
  if (!mr) throw Error("no seed answer");
  say("id shape", { opencode: [seed.slice(0, 14), mr.id.slice(0, 14)], ours: [makeId("ses", T0).slice(0, 14), makeId("msg", T0).slice(0, 14)] });
  const is = d.prepare(`insert into session_v2 (${sc.join()}) values (${sc.map(() => "?")})`), im = d.prepare("insert into session_message (id,session_id,type,seq,time_created,time_updated,data) values (?,?,?,?,?,?,?)");
  const ie = d.prepare("insert into event_sequence (aggregate_id,seq) values (?,?)"), ic = ir && Object.keys(ir), ii = ir && d.prepare(`insert into instruction_state (${ic.join()}) values (${ic.map(() => "?")})`);
  d.exec("begin");
  S.forEach(([p, n, a, b], i) => {
    const v = { ...sr, id: id[i], parent_id: p < 0 ? null : id[p], slug: `s${i}`, title: `s${i}`, time_created: T0 - a * 6e4, time_updated: T0 - b * 6e4 };
    is.run(...sc.map((c) => v[c]));
    ie.run(id[i], n);
    if (ii) ii.run(...ic.map((c) => (c === "session_id" ? id[i] : ir[c])));
  });
  // in the order the messages arrived, so conversations are interleaved in the file as on a live box
  const N = S.reduce((x, s) => x + s[1], 0), at = new Float64Array(N), who = new Uint32Array(N), ord = new Uint32Array(N);
  let k = 0;
  S.forEach(([, n, a, b], i) => { for (let m = 0; m < n; m++, k++) { at[k] = T0 - (a - ((a - b) * m) / Math.max(1, n - 1)) * 6e4; who[k] = i; ord[k] = k; } });
  ord.sort((x, y) => at[x] - at[y]);
  const pool = randomBytes(4e6).toString("hex"), seq = new Uint32Array(S.length), base = JSON.parse(mr.data); // hex packs about 2x, as the real history does (2.1x)
  let c = 0;
  for (const j of ord) {
    const size = Math.round(Q[(Math.random() * 500) | 0]), o = (Math.random() * (pool.length - size)) | 0, s = who[j];
    const data = JSON.stringify({ ...base, content: [{ type: "text", text: pool.slice(o, o + Math.max(0, size - 400)) }] });
    bytes[s] += data.length;
    im.run(makeId("msg", at[j]), id[s], "assistant", seq[s]++, Math.round(at[j]), Math.round(at[j]), data);
    if (++c % 20000 === 0) d.exec("commit; begin");
  }
  d.exec("commit; PRAGMA wal_checkpoint(TRUNCATE);");
  d.close();
  writeFileSync(`${R}/built`, "");
  say("history", { conversations: S.length, messages: N, gb: +(statSync(DB).size / 1e9).toFixed(2), buildSec: Math.round((Date.now() - t) / 1000) });
}
const cold = () => sh("sync; echo 3 > /proc/sys/vm/drop_caches");
cold();
say("disk", sh(`python3 ${HERE}/lat.py ${DB}`));
if (!SMALL) { // leave the disk cache about what the dev box has (8-9 GB)
  run("hog", "python3", ["-c", "import time\nb=bytearray(5*10**9)\nfor i in range(0,len(b),4096): b[i]=1\ntime.sleep(10**6)"]);
  await sleep(8000);
  say("memory", sh("free -g | sed -n 2p"));
}
const kidsOf = S.map(() => []);
S.forEach(([p], i) => p >= 0 && kidsOf[p].push(i));
const tree = (r) => { const o = [r]; for (let i = 0; i < o.length; i++) o.push(...kidsOf[o[i]]); return o; };
const idx = new Map(id.map((x, i) => [x, i]));
const trees = S.map((s, i) => (s[0] < 0 ? i : -1)).filter((i) => i >= 0).map((r) => { const m = tree(r); return { r, m, n: m.reduce((a, i) => a + S[i][1], 0), big: Math.max(...m.map((i) => S[i][1])), idle: Math.min(...m.map((i) => S[i][3])) }; });
const old = trees.filter((t) => t.idle > 14 * 1440), count = (ts) => ({ trees: ts.length, conversations: ts.reduce((a, t) => a + t.m.length, 0), messages: ts.reduce((a, t) => a + t.n, 0), textGB: +(ts.reduce((a, t) => a + t.m.reduce((x, i) => x + bytes[i], 0), 0) / 1e9).toFixed(2) });
say("may move", { ...count(old), treesWithALargeOne: old.filter((t) => t.big > 1000).length });

// ---- search: one read of everything, and the app's own search over 40 conversations (20 that will move, 20 that stay) ----
const forty = [...old.filter((t) => t.n > 200).slice(0, 20), ...trees.filter((t) => t.idle <= 14 * 1440 && t.n > 200).slice(0, 20)].map((t) => id[t.r]);
writeFileSync(`${R}/forty.json`, JSON.stringify(forty));
const search = (label) => {
  cap("search");
  for (const part of ["all", "chats"]) {
    cold();
    const out = execSync(`echo $$ > /sys/fs/cgroup/search/cgroup.procs; exec node ${HERE}/search.mjs ${part} ${R}/forty.json`, { shell: "/bin/bash", cwd: "/work", env: { ...env, MANTA_STATE_HOME: `${R}/shome` } });
    say(`search ${label}`, out.toString().trim().split("\n").pop());
  }
};
if (MODE === "bulk") search("before");

// MODE=search: the backlog archived with the product's own copy code, straight from the stopped file (no mover); then the searches, and the memory of ONE query over everything
if (MODE === "search") {
  const sqlite = await import("node:sqlite"), { copyToArchive } = await import("../../../src/server/historyArchiveFile.mjs");
  const ids = old.flatMap((t) => t.m.map((i) => id[i])), t = Date.now();
  for (let i = 0; i < ids.length; i += 200) copyToArchive(sqlite, { livePath: DB, sessions: ids.slice(i, i + 200).map((x) => ({ id: x, info: { id: x } })) });
  const d = new DatabaseSync(DB);
  d.exec("PRAGMA foreign_keys=OFF; begin; create temp table gone(id text primary key)");
  const g = d.prepare("insert into gone values (?)");
  ids.forEach((x) => g.run(x));
  d.exec("delete from session_message where session_id in (select id from gone); delete from session_v2 where id in (select id from gone); commit; PRAGMA wal_checkpoint(TRUNCATE)");
  d.close();
  say("archived for the search", { conversations: ids.length, archiveGB: +(statSync(ARCH).size / 1e9).toFixed(2), min: Math.round((Date.now() - t) / 6e4) });
  kids.splice(0).forEach((k) => k.kill("SIGKILL")); // the memory hog too
  await sleep(3000);
  cap("search");
  for (const part of ["windows", "chats", "all"]) {
    cold();
    say("memory free before, MB", sh("free -m | awk 'NR==2{print $7}'"));
    let peak = 0, out = "";
    const c = spawn("bash", ["-c", `echo $$ > /sys/fs/cgroup/search/cgroup.procs; exec node ${HERE}/search.mjs ${part} ${R}/forty.json`], { cwd: "/work", env: { ...env, MANTA_STATE_HOME: `${R}/shome` }, stdio: ["ignore", "pipe", "inherit"] });
    c.stdout.on("data", (b) => (out += b));
    const w = setInterval(() => { try { peak = Math.max(peak, +/VmRSS:\s+(\d+)/.exec(readFileSync(`/proc/${c.pid}/status`, "utf8"))[1] / 1e6); } catch {} }, 200);
    const end = await new Promise((r) => c.once("exit", (code, signal) => r({ code, signal })));
    clearInterval(w);
    say(`search after, ${part}`, { ...end, peakMemoryGB: +peak.toFixed(2), out: out.trim().split("\n").pop() });
  }
  say("kernel", sh("dmesg | grep -i 'out of memory\\|oom-kill' | tail -2 | cut -c1-200 || true"));
  say("done", "ok");
  process.exit(0);
}

// ---- the box ----
const allow = (ts) => { const free = new Set(ts.flatMap((t) => t.m.map((i) => id[i]))); writeFileSync(`${HOME}/.manta/webhooks.json`, JSON.stringify({ hooks: id.filter((x) => !free.has(x)).map((x, i) => ({ id: `h${i}`, sessionID: x })) })); };
const setConst = (o) => {
  let f = readFileSync("/work/src/server/historyMover.mjs", "utf8");
  for (const [k, v] of Object.entries(o)) { const n = f.replace(new RegExp(`(export const ${k} = )[^;]+;`), `$1${v};`); if (n === f) throw Error(k); f = n; }
  writeFileSync("/work/src/server/historyMover.mjs", f);
  say("changed for this run", o);
};
// f1a98988 as built moves nothing: its server asks the topics engine for `threads` on the wrong object (results/unmodified-nothing-moves.txt). Corrected here, on the VM's copy only.
if (process.env.UNMODIFIED !== "1") {
  const f = "/work/src/server/index.mjs", s = readFileSync(f, "utf8"), n = s.replace("topicsEngine.live.threads().map", "topicsEngine.live.live.threads().map");
  if (n !== s) { writeFileSync(f, n); say("corrected on the VM", "the project chats are read from topicsEngine.live.live"); }
}
say("OpenCode's start, ms", String(await boot()));
sh(`HOME=${HOME} TMUX_TMPDIR=${env.TMUX_TMPDIR} tmux new-session -d -s repo -c ${R}/repo`);
writeFileSync(`${HOME}/.manta/config.json`, JSON.stringify({ chatAutoAllow: true, projects: [{ tmuxSession: "repo", defaultCwd: `${R}/repo` }] }));
const tzFor = (hour) => { const off = ((hour - new Date().getUTCHours() + 36) % 24) - 12; return off === 0 ? "Etc/GMT" : `Etc/GMT${off > 0 ? "-" : "+"}${Math.abs(off)}`; }; // makes the box's local time `hour`
let srvAt = 0;
const server = async (hour) => {
  const TZ = tzFor(hour);
  srv = run("manta", "node", ["--import", `${HERE}/delete-times.mjs`, "src/server/index.mjs"], { cwd: "/work", env: { ...env, TZ } });
  if (capped) cap("mspace", srv.pid);
  await until(async () => { const r = await fetch(`${MS}/api/version`); if (!r.ok) throw Error(r.status); });
  srvAt = Date.now();
  say("server up", { boxHour: hour, TZ });
};
const chats = async () => {
  for (let i = 0; i < 8; i++) { const s = await newChat(); await oc("POST", `/api/session/${s}/prompt`, { text: `BENCH-c${i} Do the scripted steps.` }); }
  await sleep(15000);
  await fetch(`${MOCK}/go`);
  await sleep(5000);
};

// ---- what is recorded ----
const lines = [], moved = { conv: 0, live: 0, arch: 0 }, unit = { B: 1, KB: 1e3, MB: 1e6, GB: 1e9 };
let seen = 0;
setInterval(() => { // the mover's own lines, stamped as they arrive
  let b;
  try { b = readFileSync(`${OUT}/manta.log`); } catch { return; }
  const nl = b.lastIndexOf(10) + 1;
  if (nl <= seen) return;
  for (const l of b.subarray(seen, nl).toString().split("\n")) {
    if (!l.includes("[history-archive]")) continue;
    lines.push([Date.now(), l]);
    appendFileSync(`${OUT}/mover.txt`, `${clock()} ${l}\n`);
    const m = /: (\d+) conversation\(s\), .* ([\d.]+) (\w+) → ([\d.]+) (\w+),/.exec(l);
    if (m) { moved.conv += +m[1]; moved.live += m[2] * (unit[m[3]] ?? 0); moved.arch += m[4] * (unit[m[5]] ?? 0); } else say("mover", l.slice(0, 200));
  }
  seen = nl;
}, 500);
const dels = () => { try { return readFileSync(DELS, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((d) => idx.has(d[3])).map(([at, ms, status, s]) => ({ at, ms, status, n: S[idx.get(s)][1], i: idx.get(s) })); } catch { return []; } };
const size = (f) => { try { return statSync(f).size; } catch { return 0; } }, free = () => { const s = statfsSync(R); return s.bavail * s.bsize; };
// Manta's own search index (at most 1 GB) is built from nothing here and exists already on a box: its size is taken out of the disk figures
const INDEX = `${HOME}/.manta/knowledge/search-index.sqlite`;
const samples = [];
const sample = () => samples.push([Date.now(), size(DB), size(`${DB}-wal`), size(ARCH), size(`${ARCH}-wal`) + size(`${ARCH}.partial`), free() + size(INDEX) + size(`${INDEX}-wal`), moved.conv]);
sample();
setInterval(sample, 1000);
const pr = [], pm = [];
const probe = async (arr, f) => { for (;;) { const t = performance.now(), at = Date.now(); try { await f(); } catch {} arr.push([at, performance.now() - t]); await sleep(25); } };
// what OpenCode's main thread waits for in the kernel while an answer is over 200 ms late (none: it is computing)
let askedAt = 0;
const stuck = [];
setInterval(() => { if (!askedAt || performance.now() - askedAt < 200) return; try { const p = `/proc/${ocp.pid}`, state = readFileSync(`${p}/stat`, "utf8").split(") ")[1][0]; stuck.push([Date.now(), `${state} ${readFileSync(`${p}/stack`, "utf8").trim().split("\n").slice(0, 9).map((l) => l.replace(/^\[<0>\] /, "").split("+")[0]).join(" < ")}`]); } catch {} }, 50);
const whyStuck = (from, to = Date.now()) => { const n = {}; for (const [t, w] of stuck) if (t >= from && t < to) n[w] = (n[w] ?? 0) + 1; return Object.entries(n).sort((a, b) => b[1] - a[1]).slice(0, 6).map(([w, c]) => [`${(c * 0.05).toFixed(1)} s`, w]); };
const probeOc = () => void probe(pr, async () => { askedAt = performance.now(); try { await oc("GET", "/api/session/active"); } finally { askedAt = 0; } }), probeManta = () => void probe(pm, async () => (await fetch(`${MS}/api/version`)).text());
const st = (v) => ({ count: v.length, p50: q(v, 0.5), p95: q(v, 0.95), p99: q(v, 0.99), max: q(v, 1) });
const waits = async (name, from, to = Date.now()) => {
  const w = (a) => a.filter((x) => x[0] >= from && x[0] < to), a = w(pr), D = dels().filter((d) => d.at >= from - 60000 && d.at < to);
  const gaps = (await (await fetch(`${MOCK}/stats`)).json()).log.filter((x) => x.load && x.at >= from && x.at < to).map((x) => x.gap);
  const slow = a.filter((x) => x[1] > 250), hit = slow.filter(([t, ms]) => D.some((d) => d.at < t + ms && d.at + d.ms > t));
  say(`waits: ${name}`, { min: +((to - from) / 6e4).toFixed(1), opencode: { ...st(a.map((x) => x[1])), over250ms: slow.length, over1s: slow.filter((x) => x[1] > 1000).length, over250msDuringADelete: hit.length }, manta: st(w(pm).map((x) => x[1])), chatStep: st(gaps) });
  const other = slow.filter((x) => !hit.includes(x)).sort((x, y) => y[1] - x[1]).slice(0, 5).map(([t, ms]) => [clock(t), Math.round(ms)]);
  if (other.length) say("  longest waits outside a delete", other);
  say("  OpenCode was stuck in", whyStuck(from, to));
};
const deletes = (name, D) => {
  const by = [[0, 100], [100, 500], [500, 1001], [1001, 1e9]];
  say(`deletes: ${name}`, { all: st(D.map((d) => d.ms)), over1s: D.filter((d) => d.ms > 1000).length, over2s: D.filter((d) => d.ms > 2000).length, notOk: D.filter((d) => d.status >= 300).length,
    byMessages: Object.fromEntries(by.map(([a, b]) => [b > 1e8 ? "over 1000" : `${a} to ${b - 1}`, st(D.filter((d) => d.n >= a && d.n < b).map((d) => d.ms))])), slowest: [...D].sort((a, b) => b.ms - a.ms).slice(0, 8).map((d) => [d.n, d.ms]) });
};
const diskUse = (name) => {
  sample();
  const a = samples[0], b = samples.at(-1), g = (n) => +(n / 1e9).toFixed(3), top = (i) => g(Math.max(...samples.map((s) => s[i])));
  say(`disk: ${name}`, { conversations: moved.conv, movedTextGB: g(moved.live), packedTextGB: g(moved.arch), archiveFileGB: g(b[3]), historyFileGB: [g(a[1]), g(b[1])], peakHistoryWalGB: top(2), peakArchiveWalGB: top(4), freeUsedAtEndGB: g(a[5] - b[5]), freeUsedAtPeakGB: g(a[5] - Math.min(...samples.map((s) => s[5]))) });
};
const passes = (from) => {
  const L = lines.filter((l) => l[0] >= from).map((l) => l[1]), g = [];
  for (const d of dels().filter((d) => d.at >= from)) { const p = g.at(-1); if (!p || d.at - p.end > 20000) g.push({ start: d.at, end: d.at + d.ms, n: 1 }); else { p.end = d.at + d.ms; p.n++; } }
  say("passes", { endedEarly: L.filter((l) => l.includes("pass ended")).length, skipped: L.filter((l) => l.includes("skipped")).length, failed: L.filter((l) => /couldn't|failed/.test(l)).length, changedWhileMoving: L.filter((l) => l.includes("changed while")).length, startDeletesSeconds: g.slice(0, 40).map((p) => [clock(p.start), p.n, Math.round((p.end - p.start) / 1000)]) });
};
setInterval(() => { const D = dels(); say("so far", { conversations: moved.conv, deletes: D.length, slowestMs: q(D.map((d) => d.ms), 1), archiveMB: Math.round(size(ARCH) / 1e6), historyWalMB: Math.round(size(`${DB}-wal`) / 1e6), freeGB: +(free() / 1e9).toFixed(1) }); }, 120000);
const waitFor = async (f, min) => { const end = Date.now() + min * 6e4; while (Date.now() < end) { if (await f()) return true; await sleep(500); } return false; };

// CONTROL=1: the same box with nothing allowed to move. NOINDEX=1: the search index is not built (a file that isn't Manta's sits in its place, which it leaves alone)
const CONTROL = process.env.CONTROL === "1";
if (process.env.NOINDEX === "1") { mkdirSync(`${HOME}/.manta/knowledge`, { recursive: true }); const d = new DatabaseSync(INDEX); d.exec("create table other(x)"); d.close(); }
if (MODE === "pace") {
  const pick = CONTROL ? [] : old.filter((t) => t.big <= 1000 && Math.random() < (SMALL ? 1 : 0.13));
  allow(CONTROL ? [] : [...pick, ...old.filter((t) => t.big > 1000)]);
  say("sample that may move", count(pick));
  cold();
  await server(14);
  await chats();
  probeOc();
  probeManta();
  const from = Date.now(), first = srvAt + 295000;
  await sleep(Math.max(0, first - from));
  await waits("8 chats, before the first pass", from + 2000, first);
  await sleep(MINUTES * 6e4);
  const end = Date.now(), D = dels();
  deletes("unmodified mover, daytime, 8 chats", D);
  await waits("8 chats, mover at work", first, end);
  passes(first);
  say("rate", { deletes: D.length, minutes: Math.round((end - first) / 6e4), perHour: Math.round(D.length / ((end - first) / 36e5)), largeMovedWhileChatsRan: D.filter((d) => d.n > 1000).length });
  diskUse("pace");
}

if (MODE === "large") {
  setConst({ PASS_INTERVAL_MS: 15000 });
  const byBig = (n) => old.find((t) => t.big === n), of = (t) => dels().filter((d) => t.m.includes(d.i));
  const done = (t) => new Set(of(t).map((d) => d.i)).size === t.m.length;
  const log1 = (ts) => ts.map((t) => ({ largest: t.big, conversations: t.m.length, messages: t.n, moved: done(t), largestDeleteMs: of(t).filter((d) => d.n === t.big).map((d) => Math.round(d.ms)), slowestDeleteMs: q(of(t).map((d) => d.ms), 1) }));
  // WARM=1 (VM copy only): the compare right before each delete also reads the conversation's index entries, as the 24 Dec test's read-ahead did
  if (process.env.WARM === "1") {
    const f = "/work/src/server/historyArchiveFile.mjs", src = readFileSync(f, "utf8"), at = "    const other = alone ? withOtherData(live, ids) : new Set();\n";
    if (src.split(at).length !== 2) throw Error("WARM: no such line");
    writeFileSync(f, src.replace(at, `${at}    if (alone) for (const sid of ids) {
      const byId = live.prepare("SELECT 1 FROM session_message WHERE id = ?"), byTime = live.prepare("SELECT count(*) FROM session_message WHERE time_created = ?");
      for (const m of live.prepare("SELECT id, time_created AS t FROM session_message WHERE session_id = ?").all(sid)) { byId.get(m.id); byTime.get(m.t); }
      live.prepare("SELECT count(type) FROM session_message INDEXED BY session_message_session_type_seq_idx WHERE session_id = ?").get(sid);
      live.prepare("SELECT count(id) FROM session_message INDEXED BY session_message_session_time_created_id_idx WHERE session_id = ?").get(sid);
    }\n`));
    say("changed for this run", "index entries are read ahead too");
  }
  probeOc();
  if (process.env.TREES) { // only these, nothing running; then what held each slow delete up
    const T = process.env.TREES.split(",").map((n) => byBig(+n)).filter(Boolean), t0 = Date.now();
    allow(T);
    cold();
    await server(14);
    probeManta();
    await waitFor(() => T.every(done), 30);
    say("these trees, nothing running", log1(T));
    await waits("these trees", t0);
    deletes("these trees", dels());
    for (const d of dels().filter((d) => d.ms > 500)) say(`  delete of ${d.n} messages, ${Math.round(d.ms)} ms, stuck in`, whyStuck(d.at, d.at + d.ms));
    say("done", "ok");
    process.exit(0);
  }
  // 1. nothing runs: large trees go one after another
  const A = (SMALL ? [3011] : [1014, 1508, 3011, 4588, 5441, 1085, 2022, 22908]).map(byBig).filter(Boolean);
  allow(A);
  cold();
  await server(14);
  probeManta();
  let t = Date.now();
  await waitFor(() => A.every(done), SMALL ? 5 : 45);
  say("large, nothing running", log1(A));
  await waits("large, nothing running", t);
  // 2. work starts while a large tree is under way: its largest conversation is deleted last
  const B = (SMALL ? null : byBig(1594)) ?? old.find((x) => x.m.length > 5 && !A.includes(x));
  allow([B]);
  cold();
  const n0 = dels().length;
  await waitFor(() => dels().length > n0 + 2, 5);
  say("work starts now, the tree is under way", { deletedSoFar: dels().length - n0, of: B.m.length });
  t = Date.now();
  await chats();
  await waitFor(() => done(B), 8);
  say("work started while the tree moved", log1([B]));
  await waits("work started while a large tree moved", t);
  // 3. at night with work running: five a night. Then by day with work running: none
  const C = (SMALL ? [] : [1189, 1293, 1669, 2318, 2695, 1853, 1027]).map(byBig).filter(Boolean);
  if (C.length) {
    await kill(srv);
    allow(C);
    cold();
    await server(2);
    t = Date.now();
    await waitFor(() => C.filter(done).length >= 5, 20);
    await sleep(90000);
    say("night, 8 chats", log1(C));
    await waits("night, 8 chats, large trees", t);
    await kill(srv);
    cold();
    await server(14);
    t = Date.now();
    await sleep(120000);
    say("day, 8 chats: large deletes in 2 minutes", String(dels().filter((d) => d.at > t && d.n > 1000).length));
  }
  deletes("large trees", dels());
  passes(0);
  diskUse("large");
}

if (MODE === "bulk") {
  setConst({ PASS_INTERVAL_MS: 1000, PAUSE_MS: 0, MAX_DELETES_PER_PASS: 1000 });
  allow(trees);
  await server(14);
  probeOc();
  const want = old.reduce((a, t) => a + t.m.length, 0), t = Date.now(), all = await waitFor(() => moved.conv >= want, MINUTES);
  say("backlog cleared", { all, moved: moved.conv, of: want, min: Math.round((Date.now() - t) / 6e4) });
  await kill(srv);
  await sleep(2000);
  deletes("no cap, no pauses", dels());
  passes(0);
  diskUse("whole backlog");
  await kill(ocp);
  diskUse("whole backlog, OpenCode stopped");
  const rows = (f, sql) => { const d = new DatabaseSync(f, { readOnly: true }); try { return d.prepare(sql).all(); } finally { d.close(); } };
  const n = (f) => new Map(rows(f, "select session_id s, count(*) n from session_message group by 1").map((r) => [r.s, r.n])), ids = (f) => new Set(rows(f, "select id from session_v2").map((r) => r.id));
  const ln = n(DB), an = n(ARCH), L = ids(DB), K = ids(ARCH), oldIds = new Set(old.flatMap((x) => x.m));
  say("complete?", { missing: id.filter((x) => !L.has(x) && !K.has(x)).length, inBoth: id.filter((x) => L.has(x) && K.has(x)).length, wrongMessageCount: S.filter((s, i) => (ln.get(id[i]) ?? 0) + (an.get(id[i]) ?? 0) !== s[1]).length, movedTooEarly: id.filter((x, i) => K.has(x) && !oldIds.has(i)).length, freeInsideHistoryFileGB: +((rows(DB, "pragma freelist_count")[0].freelist_count * 4096) / 1e9).toFixed(2) });
  search("after");
}
writeFileSync(`${OUT}/samples.json`, JSON.stringify(samples.filter((_, i) => i % 30 === 0)));
say("done", "ok");
process.exit(0);
