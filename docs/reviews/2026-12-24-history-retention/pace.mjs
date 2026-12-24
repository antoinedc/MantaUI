// Tech check #93: how fast can old conversations be deleted through OpenCode while chats run? THROWAWAY VM ONLY (writes ~15 GB, drops caches).
// The history is SYNTHETIC: sessions.json holds only [parent index, message count, first activity, last activity (minutes ago)] of every conversation
// on the dev box, sizes.json 501 message-size quantiles. No text, id or title of a real conversation. Real OpenCode, real manta-server, scripted model.
// Usage: node pace.mjs   (cwd = the checkout; RIOPS=<n> caps OpenCode's disk reads per second to imitate a slower disk)
import { spawn, execSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync, appendFileSync } from "node:fs";
import { randomUUID, randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { Worker } from "node:worker_threads";
import { ensureBinary } from "../../../scripts/opencode-v2/fetch-binary.mjs";
import { writeMantaConfig } from "../../../scripts/opencode-v2/e2e-check.mjs";
if (!existsSync("/tmp/THROWAWAY_VM")) { console.error("refused: not a throwaway VM"); process.exit(2); }

const HERE = new URL(".", import.meta.url).pathname, R = "/var/tmp/pace", DB = `${R}/oc.db`, OC = "http://127.0.0.1:4096", MS = "http://127.0.0.1:8787", MOCK = "http://127.0.0.1:7001";
const OUT = "/work/out"; mkdirSync(OUT, { recursive: true }); mkdirSync(`${R}/repo`, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const say = (k, v) => { const l = `${new Date().toISOString().slice(11, 19)} ${k} ${typeof v === "string" ? v : JSON.stringify(v)}`; console.log(l); appendFileSync(`${OUT}/results.txt`, l + "\n"); };
const q = (v, p) => { const s = [...v].sort((a, b) => a - b); return s.length ? +s[Math.min(s.length - 1, Math.floor(s.length * p))].toFixed(1) : 0; };
const HOME = `${R}/home`, env = { PATH: process.env.PATH, HOME, LANG: "C.UTF-8", TERM: "xterm-256color", TMUX_TMPDIR: `${R}/tmux`, XDG_CONFIG_HOME: `${HOME}/.config`, OPENCODE_DB: DB, MANTA_OPENCODE_DB: DB,
  OPENCODE_PASSWORD: "p", MANTA_OPENCODE_PASSWORD: "p", ANTHROPIC_API_KEY: "mock", OPENCODE_DISABLE_AUTOUPDATE: "1", MANTA_AUTH_DISABLED: "1", MANTA_GATEWAY_BASE: "off", MANTA_MOBILE_HOST: "127.0.0.1", MANTA_MOBILE_PORT: "8787" };
for (const d of [`${HOME}/.config/opencode`, `${HOME}/.manta`, env.TMUX_TMPDIR]) mkdirSync(d, { recursive: true });
const kids = []; const run = (name, cmd, args, o = {}) => { const p = spawn("bash", ["-c", `exec "$0" "$@" >> ${OUT}/${name}.log 2>&1`, cmd, ...args], { stdio: "ignore", env, ...o }); kids.push(p); return p; };
process.on("exit", () => kids.forEach((k) => k.kill("SIGKILL")));
const H = { authorization: "Basic " + Buffer.from("opencode:p").toString("base64"), "content-type": "application/json" };
const oc = async (m, p, b, signal) => { const r = await fetch(OC + p, { method: m, headers: H, body: b && JSON.stringify(b), signal }); const t = await r.text(); if (!r.ok) throw Error(`${m} ${p} ${r.status} ${t.slice(0, 200)}`); return t ? JSON.parse(t) : null; };
const until = async (f, ms = 180000) => { const t = Date.now(); for (;;) { try { return await f(); } catch (e) { if (Date.now() - t > ms) throw e; await sleep(200); } } };
execSync("git init -q -b main . && git config user.email a@b.c && git config user.name b && echo x > a && git add -A && git commit -qm x", { cwd: `${R}/repo` });
writeFileSync("/tmp/bench-src.txt", readFileSync("/work/src/server/agents.mjs").subarray(0, 200000));

const bin = await ensureBinary();
writeMantaConfig(env, MOCK);
run("mock", "node", ["docs/reviews/2026-12-22-server-load/mock-model.mjs"], { cwd: "/work", env: { ...process.env, WARM: 3, WARM_KB: 12, TOKENS: 120, RATE: 40, SLEEP: 2 } });
let ocp; const CG = "/sys/fs/cgroup/ocpace";
const boot = async () => {
  ocp = run("opencode", bin, ["serve", "--hostname", "127.0.0.1", "--port", "4096"], { cwd: `${R}/repo` });
  if (process.env.RIOPS && existsSync(DB)) {
    const dev = execSync(`stat -c '%Hd:%Ld' ${DB}`).toString().trim(), disk = existsSync(`/sys/dev/block/${dev}/partition`) ? execSync(`cat /sys/dev/block/${dev}/../dev`).toString().trim() : dev;
    try { execSync(`echo +io > /sys/fs/cgroup/cgroup.subtree_control; mkdir -p ${CG}; echo "${disk} riops=${process.env.RIOPS}" > ${CG}/io.max; echo ${ocp.pid} > ${CG}/cgroup.procs`, { shell: "/bin/bash" }); say("throttle", `${disk} riops=${process.env.RIOPS}`); } catch (e) { say("throttle FAILED", String(e.message).slice(0, 200)); }
  }
  const t = Date.now(); await until(() => oc("GET", "/api/session?limit=5")); return Date.now() - t;
};
await boot();
const seed = (await oc("POST", "/api/session", { location: { directory: `${R}/repo` }, model: { providerID: "anthropic", id: "claude-haiku-4-5" } })).data.id;
await oc("POST", `/api/session/${seed}/prompt`, { text: "hello" }); await sleep(6000);
const kill = async (p, sig = "SIGTERM") => { const g = new Promise((r) => p.once("exit", r)); p.kill(sig); await g; };
await kill(ocp);

// ---- the history ----
const S = JSON.parse(readFileSync(`${HERE}/sessions.json`)), Q = JSON.parse(readFileSync(`${HERE}/sizes.json`)).slice(0, 500), T0 = Date.now(), id = S.map(() => `ses_${randomUUID().replaceAll("-", "")}`);
{ // the last bucket is set so that the mean is the measured 11,971 bytes
  Q[499] = Math.max(Q[498], 11971 * 500 - Q.slice(0, 499).reduce((a, b) => a + b, 0));
  const t = Date.now(), d = new DatabaseSync(DB); d.exec("PRAGMA synchronous=OFF; PRAGMA cache_size=-3000000; PRAGMA foreign_keys=OFF;");
  const sr = d.prepare("select * from session_v2 where id=?").get(seed), sc = Object.keys(sr), mr = d.prepare("select * from session_message where session_id=? and type='assistant' limit 1").get(seed), ir = d.prepare("select * from instruction_state where session_id=?").get(seed);
  if (!mr) throw Error("no seed answer");
  const is = d.prepare(`insert into session_v2 (${sc.join()}) values (${sc.map(() => "?")})`), im = d.prepare("insert into session_message (id,session_id,type,seq,time_created,time_updated,data) values (?,?,?,?,?,?,?)"), ie = d.prepare("insert into event_sequence (aggregate_id,seq) values (?,?)");
  const ic = ir && Object.keys(ir), ii = ir && d.prepare(`insert into instruction_state (${ic.join()}) values (${ic.map(() => "?")})`);
  d.exec("begin");
  S.forEach(([p, n, a, b], i) => { const v = { ...sr, id: id[i], parent_id: p < 0 ? null : id[p], slug: `s${i}`, title: `s${i}`, time_created: T0 - a * 6e4, time_updated: T0 - b * 6e4 }; is.run(...sc.map((c) => v[c])); ie.run(id[i], n); if (ii) ii.run(...ic.map((c) => (c === "session_id" ? id[i] : ir[c]))); });
  // written in the order the messages really arrived, so conversations are interleaved in the file as on a live box
  const N = S.reduce((x, s) => x + s[1], 0), at = new Float64Array(N), who = new Uint32Array(N), ord = new Uint32Array(N); let k = 0;
  S.forEach(([, n, a, b], i) => { for (let m = 0; m < n; m++, k++) { at[k] = T0 - (a - ((a - b) * m) / Math.max(1, n - 1)) * 6e4; who[k] = i; ord[k] = k; } });
  ord.sort((x, y) => at[x] - at[y]);
  const pool = randomBytes(6e6).toString("base64"), seq = new Uint32Array(S.length), base = JSON.parse(mr.data); let c = 0;
  for (const j of ord) { const size = Math.round(Q[(Math.random() * 500) | 0]), o = (Math.random() * (pool.length - size)) | 0, s = who[j]; im.run(`msg_${randomUUID().replaceAll("-", "")}`, id[s], "assistant", seq[s]++, Math.round(at[j]), Math.round(at[j]), JSON.stringify({ ...base, padding: pool.slice(o, o + Math.max(0, size - 400)) })); if (++c % 20000 === 0) d.exec("commit; begin"); }
  d.exec("commit; PRAGMA wal_checkpoint(TRUNCATE);"); d.close(); say("history", { sessions: S.length, messages: N, gb: +(statSync(DB).size / 1e9).toFixed(2), buildSec: Math.round((Date.now() - t) / 1000) });
}
const cold = () => execSync("sync; echo 3 > /proc/sys/vm/drop_caches", { shell: "/bin/bash" });
cold(); say("disk", execSync(`python3 ${HERE}/lat.py ${DB}`).toString().trim());

// ---- what goes: whole trees whose newest activity is over 30 days old ----
const kidsOf = S.map(() => []); S.forEach(([p], i) => p >= 0 && kidsOf[p].push(i));
const tree = (r) => { const o = [r]; for (let i = 0; i < o.length; i++) o.push(...kidsOf[o[i]]); return o; };
const trees = S.map((s, i) => (s[0] < 0 ? i : -1)).filter((i) => i >= 0).map((r) => { const m = tree(r); return { r, m, n: m.reduce((a, i) => a + S[i][1], 0), idle: Math.min(...m.map((i) => S[i][3])) }; });
const old = trees.filter((t) => t.idle > 30 * 1440).sort((a, b) => b.idle - a.idle), kept = trees.filter((t) => t.idle <= 30 * 1440);
say("removable", { trees: old.length, sessions: old.reduce((a, t) => a + t.m.length, 0), messages: old.reduce((a, t) => a + t.n, 0), keptTrees: kept.length });

say("boot with history ms", String(await boot()));
execSync(`tmux new-session -d -s repo -c ${R}/repo`, { env, stdio: "ignore" });
writeFileSync(`${HOME}/.manta/config.json`, JSON.stringify({ chatAutoAllow: true, projects: [{ tmuxSession: "repo", defaultCwd: `${R}/repo` }] }));
const srv = run("manta", "node", ["src/server/index.mjs"], { cwd: "/work" });
await until(async () => { const r = await fetch(`${MS}/api/version`); if (!r.ok) throw Error(r.status); });
await sleep(20000);
const CHATS = 8; for (let i = 0; i < CHATS; i++) { const s = (await oc("POST", "/api/session", { location: { directory: `${R}/repo` }, model: { providerID: "anthropic", id: "claude-haiku-4-5" } })).data.id; await oc("POST", `/api/session/${s}/prompt`, { text: `BENCH-c${i} Do the scripted steps.` }); }
await sleep(20000); await fetch(`${MOCK}/go`); await sleep(5000);

// ---- probes: how long OpenCode and manta-server take to answer a trivial call, all the time ----
const pr = [], pm = []; let peakWal = 0;
const probe = (arr, f) => (async () => { for (;;) { const t = performance.now(), at = Date.now(); try { await f(); } catch {} arr.push([at, performance.now() - t]); await sleep(25); } })();
probe(pr, () => oc("GET", "/api/session/active")); probe(pm, async () => (await fetch(`${MS}/api/version`)).text());
setInterval(() => { try { peakWal = Math.max(peakWal, statSync(`${DB}-wal`).size); } catch {} }, 250);
const cpu = (pid) => { const s = readFileSync(`/proc/${pid}/stat`, "utf8"), a = s.slice(s.lastIndexOf(")") + 2).split(" "); return (+a[11] + +a[12]) / 100; };
const phase = async (name, f) => {
  const t = Date.now(), c0 = cpu(ocp.pid), m0 = cpu(srv.pid); peakWal = 0; const extra = (await f()) ?? {}; await sleep(300);
  const sec = (Date.now() - t) / 1000, w = (a) => a.filter((x) => x[0] >= t).map((x) => x[1]), L = (await (await fetch(`${MOCK}/stats`)).json()).log.filter((x) => x.load && x.at >= t).map((x) => x.gap), a = w(pr), b = w(pm);
  say(name, { sec: Math.round(sec), oc: { p50: q(a, 0.5), p99: q(a, 0.99), max: q(a, 1), over250: a.filter((x) => x > 250).length }, manta: { p50: q(b, 0.5), p99: q(b, 0.99), max: q(b, 1) }, steps: L.length, stepGap: { p50: q(L, 0.5), p95: q(L, 0.95), max: q(L, 1) }, cpuOc: +((cpu(ocp.pid) - c0) / sec).toFixed(2), cpuManta: +((cpu(srv.pid) - m0) / sec).toFixed(2), walMB: Math.round(peakWal / 1e6), ...extra });
};
const del = async (i) => { const t = performance.now(); await oc("DELETE", `/api/session/${id[i]}`); return performance.now() - t; };
const gone = new Set(), native = async (t) => { t.m.forEach((i) => gone.add(i)); return del(t.r); };
const leafFirst = async (t, pause = 0) => { const L = []; for (const i of [...t.m].reverse()) { L.push(await del(i)); gone.add(i); if (pause) await sleep(pause); } return L; };

// Read a conversation (its rows and their index entries) through a separate read-only connection on another thread, so its pages are in the
// system's file cache when OpenCode deletes it on its only thread.
const worker = new Worker(`const { parentPort: p, workerData: w } = require("node:worker_threads"); const { DatabaseSync } = require("node:sqlite"); const d = new DatabaseSync(w, { readOnly: true });
  const a = d.prepare("select id, time_created t, length(data) n from session_message where session_id=? order by seq"), b = d.prepare("select 1 from session_message where id=?"), c = d.prepare("select count(*) from session_message where time_created=?"), e = d.prepare("select count(type) from session_message indexed by session_message_session_type_seq_idx where session_id=?"), f = d.prepare("select count(id) from session_message indexed by session_message_session_time_created_id_idx where session_id=?");
  p.on("message", (s) => { for (const r of a.all(s)) { b.get(r.id); c.get(r.t); } e.get(s); f.get(s); p.postMessage(0); });`, { eval: true, workerData: DB });
const warm = async (i) => { const t = performance.now(); await new Promise((r) => { worker.once("message", r); worker.postMessage(id[i]); }); return performance.now() - t; };
const warmFirst = async (t, pause = 0) => { const L = [], W = []; for (const i of [...t.m].reverse()) { W.push(await warm(i)); L.push(await del(i)); gone.add(i); if (pause) await sleep(pause); } return { L, W }; };
const rest = new Set(old), near = (n) => { const t = [...rest].reduce((a, b) => (Math.abs(b.n - n) < Math.abs(a.n - n) ? b : a)); rest.delete(t); return t; };

if (!process.env.RIOPS) {
await phase("baseline (chats only)", () => sleep(150000));
// large ones first, cold cache: the call that hurts is the biggest single conversation
for (const n of [100, 500, 1500, 5000, 7400, 16654, 40972]) { const t = near(n); cold(); await phase(`one tree, OpenCode's own cascade, ${t.n} messages, ${t.m.length} sessions, biggest ${Math.max(...t.m.map((i) => S[i][1]))}`, async () => ({ ms: Math.round(await native(t)) })); await sleep(3000); }
for (const n of [7400, 10600]) { const t = near(n); cold(); await phase(`one tree, subagents first, ${t.n} messages, ${t.m.length} sessions, biggest ${Math.max(...t.m.map((i) => S[i][1]))}`, async () => { const L = await leafFirst(t, 100); return { calls: L.length, callP50: q(L, 0.5), callMax: q(L, 1) }; }); await sleep(3000); }
// the pace: oldest first
const queue = old.filter((t) => rest.has(t)); let qi = 0;
for (const pause of [5000, 2000, 1000, 250, 0]) { cold(); await phase(`pace: subagents first, pause ${pause} ms per conversation call`, async () => { const L = [], end = Date.now() + 150000; let msgs = 0, n0 = qi; while (Date.now() < end && qi < queue.length) { const t = queue[qi++]; L.push(...(await leafFirst(t, pause))); msgs += t.n; } return { trees: qi - n0, calls: L.length, msgs, callP50: q(L, 0.5), callP95: q(L, 0.95), callMax: q(L, 1), callsPerHour: Math.round((L.length / 150) * 3600) }; }); }
await phase("rest of the backlog, no pause", async () => { const L = [], by = []; while (qi < queue.length) for (const i of [...queue[qi++].m].reverse()) { const x = await del(i); gone.add(i); L.push(x); by.push([S[i][1], x]); } writeFileSync(`${OUT}/calls.json`, JSON.stringify(by.map(([n, x]) => [n, +x.toFixed(1)]))); return { calls: L.length, callP50: q(L, 0.5), callP95: q(L, 0.95), callP99: q(L, 0.99), callMax: q(L, 1) }; });
} else {
await phase("baseline (chats only)", () => sleep(150000));
const label = (t) => `${t.n} messages, ${t.m.length} sessions, biggest ${Math.max(...t.m.map((i) => S[i][1]))}`;
for (const n of [500, 5000, 16654]) { const t = near(n); cold(); await phase(`one tree, OpenCode's own cascade, cold, ${label(t)}`, async () => ({ ms: Math.round(await native(t)) })); await sleep(3000); }
{ const t = near(7400); cold(); await phase(`one tree, subagents first, cold, ${label(t)}`, async () => { const L = await leafFirst(t, 100); return { callP50: q(L, 0.5), callMax: q(L, 1) }; }); await sleep(3000); }
for (const n of [7400, 40972]) { const t = near(n); cold(); await phase(`one tree, subagents first, read ahead, ${label(t)}`, async () => { const { L, W } = await warmFirst(t, 100); return { readMs: Math.round(W.reduce((x, y) => x + y, 0)), readMax: q(W, 1), callP50: q(L, 0.5), callMax: q(L, 1) }; }); await sleep(3000); }
const queue = old.filter((t) => rest.has(t)); let qi = 0;
for (const [pause, ahead] of [[2000, false], [2000, true], [1000, true], [250, true], [250, false]]) { cold(); await phase(`pace: subagents first, ${ahead ? "read ahead" : "cold"}, pause ${pause} ms per conversation`, async () => { const L = [], end = Date.now() + 180000; let msgs = 0, n0 = qi; while (Date.now() < end && qi < queue.length) { const t = queue[qi++]; L.push(...(ahead ? (await warmFirst(t, pause)).L : await leafFirst(t, pause))); msgs += t.n; } return { trees: qi - n0, calls: L.length, msgs, callP50: q(L, 0.5), callP95: q(L, 0.95), callMax: q(L, 1), callsPerHour: Math.round((L.length / 180) * 3600) }; }); }
await phase("rest of the backlog, read ahead, no pause", async () => { const L = [], by = []; while (qi < queue.length) for (const i of [...queue[qi++].m].reverse()) { const w = await warm(i), x = await del(i); gone.add(i); L.push(x); by.push([S[i][1], +w.toFixed(1), +x.toFixed(1)]); } writeFileSync(`${OUT}/calls.json`, JSON.stringify(by)); return { calls: L.length, callP50: q(L, 0.5), callP95: q(L, 0.95), callP99: q(L, 0.99), callMax: q(L, 1) }; });
}
await phase("after (chats only)", () => sleep(90000));

// ---- is it clean? ----
const verify = (name, want) => {
  const d = new DatabaseSync(DB, { readOnly: true }), one = (s, ...a) => Number(Object.values(d.prepare(s).get(...a))[0]), r = {};
  const has = new Set(d.prepare("select id from session_v2").all().map((x) => x.id)); r.goneStillThere = want.filter((i) => has.has(id[i])).length; r.keptMissing = S.filter((_, i) => !gone.has(i) && !has.has(id[i])).length;
  const cnt = new Map(d.prepare("select session_id s,count(*) n from session_message group by 1").all().map((x) => [x.s, x.n])); r.keptWithWrongCount = S.filter((s, i) => !gone.has(i) && (cnt.get(id[i]) ?? 0) !== s[1]).length;
  for (const t of ["session_message", "session_part", "instruction_state", "instruction_entry", "session_inbox", "session_asset"]) r[`orphan_${t}`] = one(`select count(*) from ${t} x where not exists (select 1 from session_v2 s where s.id=x.session_id)`);
  r.orphanEventSeq = one("select count(*) from event_sequence x where not exists (select 1 from session_v2 s where s.id=x.aggregate_id)"); r.parentGone = one("select count(*) from session_v2 c where parent_id is not null and not exists (select 1 from session_v2 s where s.id=c.parent_id)");
  r.pages = one("pragma page_count"); r.free = one("pragma freelist_count"); r.inUseGB = +(((r.pages - r.free) * 4096) / 1e9).toFixed(2); r.fileGB = +(statSync(DB).size / 1e9).toFixed(2); d.close(); say(name, r); return r;
};
verify("verify after the backlog", [...gone]);
// ---- the biggest single conversations of the box (still kept today): the freeze they will cause the day they are 30 days idle ----
if (process.env.RIOPS) for (const [i, ahead] of S.map((s, i) => i).filter((i) => !gone.has(i) && !kidsOf[i].length).sort((a, b) => S[b][1] - S[a][1]).slice(0, 3).map((i, k) => [i, k !== 1])) { cold(); await phase(`single conversation of ${S[i][1]} messages, ${ahead ? "read ahead" : "cold"}`, async () => { const w = ahead ? await warm(i) : 0, x = await del(i); gone.add(i); return { readMs: Math.round(w), callMs: Math.round(x) }; }); await sleep(5000); }
// ---- cut off in the middle: what is left behind? (on kept trees; the first by a dropped call, the second by a killed OpenCode) ----
const many = kept.filter((t) => t.m.length > 60 && !t.m.some((i) => gone.has(i))).sort((a, b) => b.m.length - a.m.length), left = (t) => { const d = new DatabaseSync(DB, { readOnly: true }), s = d.prepare("select count(*) n from session_v2 where id=?"); const o = { root: s.get(id[t.r]).n, sessions: t.m.filter((i) => s.get(id[i]).n).length, of: t.m.length }; d.close(); return o; };
if (many[0]) { cold(); const ac = new AbortController(), p = oc("DELETE", `/api/session/${id[many[0].r]}`, undefined, ac.signal).catch((e) => e.name); await sleep(150); ac.abort(); await p; await sleep(8000); say("caller gave up after 150 ms", left(many[0])); }
if (many[1]) { cold(); oc("DELETE", `/api/session/${id[many[1].r]}`).catch(() => {}); await sleep(150); await kill(ocp, "SIGKILL"); const l = left(many[1]); await boot(); say("OpenCode killed after 150 ms, then restarted", { ...l, retryRoot: await oc("DELETE", `/api/session/${id[many[1].r]}`).then(() => "ok", (e) => String(e.message).slice(0, 140)), after: left(many[1]) }); }
{ await kill(ocp); const d = new DatabaseSync(DB); say("quick_check", String(Object.values(d.prepare("pragma quick_check(1)").get())[0])); d.close(); }
say("done", "ok"); process.exit(0);
