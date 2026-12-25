// #93: how long does an archived conversation take to come back? Set-up copied from pace.mjs (branch 93-tech-check-conversation-histo, which holds the two .json files). THROWAWAY VM ONLY (writes ~15 GB, drops caches).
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
const S = JSON.parse(readFileSync(`${HERE}/../2026-12-24-history-retention/sessions.json`)), Q = JSON.parse(readFileSync(`${HERE}/../2026-12-24-history-retention/sizes.json`)).slice(0, 500), T0 = Date.now(), id = S.map(() => `ses_${randomUUID().replaceAll("-", "")}`);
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
cold(); say("disk", execSync(`python3 ${HERE}/../2026-12-24-history-retention/lat.py ${DB}`).toString().trim());

// ---- what goes: whole trees whose newest activity is over 30 days old ----
const kidsOf = S.map(() => []); S.forEach(([p], i) => p >= 0 && kidsOf[p].push(i));
const tree = (r) => { const o = [r]; for (let i = 0; i < o.length; i++) o.push(...kidsOf[o[i]]); return o; };
const trees = S.map((s, i) => (s[0] < 0 ? i : -1)).filter((i) => i >= 0).map((r) => { const m = tree(r); return { r, m, n: m.reduce((a, i) => a + S[i][1], 0), idle: Math.min(...m.map((i) => S[i][3])) }; });
const old = trees.filter((t) => t.idle > 30 * 1440).sort((a, b) => b.idle - a.idle), kept = trees.filter((t) => t.idle <= 30 * 1440);
// ---- return time (#93 archive): conversations of N messages imported into this ~15 GB history, OpenCode's reads capped at RIOPS ----
say("boot with history ms", String(await boot()));
const info = (await oc("GET", `/api/session/${seed}`)).data, src = readFileSync("/tmp/bench-src.txt", "utf8");
let worst = 0; (async () => { for (;;) { const t = performance.now(); try { await oc("GET", "/api/session/active"); } catch {} worst = Math.max(worst, performance.now() - t); await sleep(20); } })();
for (const n of [100, 1000, 5000]) { const sid = `ses_${randomUUID().replaceAll("-", "")}`, at = Date.now() - 20 * 864e5;
  const messages = Array.from({ length: n }, (_, i) => { const o = (Math.random() * 150000) | 0; return { id: `msg_${randomUUID().replaceAll("-", "").slice(0, 26)}`, type: "user", text: src.slice(o, o + 11000), time: { created: at + i * 1000 } }; });
  execSync("sync; echo 3 > /proc/sys/vm/drop_caches"); await sleep(1000); worst = 0; const t = performance.now(); await oc("POST", "/api/experimental/session/import", { info: { ...info, id: sid }, messages, location: info.location }); const ms = Math.round(performance.now() - t); await sleep(300); say(`return of ${n} messages`, { ms, othersWaitedUpToMs: Math.round(worst) }); }
process.exit(0);
