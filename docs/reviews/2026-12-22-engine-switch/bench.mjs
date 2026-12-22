// node bench.mjs <oc:version|pi|durable> <sessions> [opts json]: one load run, prints one RESULT line. Only on a throwaway VM prepared by setup.sh. All engines run WITH our add-ons and our Claude request shaping.
// opts: tag; model; thinking (Pi); record (folder: every request as sent); procs (engine processes); sharedDb; idle (folders loaded and left idle); unload (the idle ones are unloaded first); noReaders (opencode: without the per-folder event reader);
//       config (opencode.jsonc additions); crash (end the engine hard under load, then measure recovery); loadSec; mock (env of the scripted model); env (of the Pi host)
import { spawn, execSync } from "node:child_process"; import { readFileSync, readdirSync, mkdirSync, rmSync, writeFileSync, cpSync, existsSync } from "node:fs"; import { join } from "node:path";
import { startFakeMantaServer } from "/work/scripts/opencode-v2/fake-manta-server.mjs";
const [eng, nS, oS] = process.argv.slice(2), N = +nS, O = JSON.parse(oS ?? "{}"), P = O.procs ?? 1, HERE = import.meta.dirname, R = `/tmp/b/${process.pid}`, MOCK = "http://127.0.0.1:7001", LOADS = O.loadSec ?? 90, TOK = "ab12".repeat(8), isPi = eng !== "" && !eng.startsWith("oc:"), sleep = (ms) => new Promise((r) => setTimeout(r, ms));
mkdirSync(R, { recursive: true }); if (O.record) mkdirSync(O.record, { recursive: true }); let roots = []; const kids = [], out = { eng, N, tag: O.tag, procs: P, idle: O.idle ?? 0 };
const run = (cmd, args, o = {}) => { const p = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"], ...o }); kids.push(p); p.log = ""; for (const k of ["stdout", "stderr"]) p[k].on("data", (d) => { p.log = (p.log + d).slice(-5000); }); return p; };
const finish = (e) => { if (e) out.err = String(e?.stack ?? e).slice(0, 1000) + " LOG " + (roots[0]?.log ?? "").slice(-600); console.log("RESULT " + JSON.stringify(out)); for (const k of kids) k.kill("SIGKILL"); rmSync(R, { recursive: true, force: true }); process.exit(0); };
process.on("unhandledRejection", finish); process.on("uncaughtException", finish);
const wt = (d) => { rmSync(`/tmp/repo/.git/worktrees/${d.split('/').pop()}/index.lock`, { force: true }); if (!existsSync(d)) execSync(`git -C /tmp/repo worktree add -q --detach ${d}`); else execSync(`git -C ${d} checkout -q . && git -C ${d} clean -fdq`); return d; };
// ---- accounting from /proc: the engine's own processes (total, and their busiest thread), and everything they start
const parse = (f) => { try { const s = readFileSync(f, "utf8"), a = s.slice(s.lastIndexOf(")") + 2).split(" "); return { pp: +a[1], u: (+a[11] + +a[12]) / 100, c: (+a[13] + +a[14]) / 100 }; } catch { return null; } };
const pss = (p) => { try { return +/^Pss:\s+(\d+)/m.exec(readFileSync(`/proc/${p}/smaps_rollup`, "utf8"))[1] / 1024; } catch { return 0; } };
function sample() {
  const m = new Map(); for (const p of readdirSync("/proc")) if (/^\d+$/.test(p)) { const s = parse(`/proc/${p}/stat`); if (s) m.set(+p, s); }
  const isR = new Set(roots.map((r) => r.pid)), under = (p) => { for (let x = m.get(p)?.pp; x > 1; x = m.get(x)?.pp) if (isR.has(x)) return true; return false; }; let self = 0, tools = 0, mem = 0; const thr = {};
  for (const [p, s] of m) if (isR.has(p)) { self += s.u; tools += s.c; mem += pss(p); try { for (const t of readdirSync(`/proc/${p}/task`)) thr[t] = parse(`/proc/${p}/task/${t}/stat`)?.u ?? 0; } catch {} } else if (under(p)) tools += s.u + s.c;
  const f = readFileSync("/proc/stat", "utf8").split("\n")[0].trim().split(/\s+/).slice(1).map(Number); return { t: Date.now(), self, tools, mem, thr, idle: f[3] + f[4], tot: f.slice(0, 8).reduce((a, b) => a + b, 0) };
}
const q = (a, p) => { const s = [...a].sort((x, y) => x - y); return s.length ? Math.round(s[Math.min(s.length - 1, Math.floor(s.length * p))]) : null; };
// ---- surroundings: the scripted model, a stand-in manta-server that places conversations on two seats, made-up seat files
run("node", [join(HERE, "mock-model.mjs")], { env: { ...process.env, TLS: "/tmp/tls", ...(O.record ? { RECORD: O.record } : {}), ...(O.mock ?? {}) } }); const HOME = `${R}/home`, seatFile = (s) => `${HOME}/.manta-secrets/accounts/claude/seat-${s}/.credentials.json`;
for (const s of ["a", "b"]) { mkdirSync(join(seatFile(s), ".."), { recursive: true }); writeFileSync(seatFile(s), JSON.stringify({ claudeAiOauth: { accessToken: `fake-token-${s}`, expiresAt: Date.now() + 9e7 } })); }
let sn = 0; const placed = new Map(), fake = await startFakeMantaServer({ token: TOK, handle: ({ pathname, query }) => { if (pathname !== "/api/accounts/resolve") return; const id = query.get("parentSessionID") ?? query.get("sessionID"); if (!placed.has(id)) placed.set(id, sn++ % 2 ? "a" : "b"); return { status: 200, body: { seatId: `seat-${placed.get(id)}`, live: false, credentialFile: seatFile(placed.get(id)) } }; } });
const env0 = { PATH: process.env.PATH, HOME, LANG: "C.UTF-8", NODE_EXTRA_CA_CERTS: "/tmp/tls/cert.pem", MANTA_SERVER_URL: fake.url, MANTA_BOX_TOKEN: TOK }, auth = { authorization: "Basic " + Buffer.from("opencode:p").toString("base64"), "content-type": "application/json" };
const ports = Array.from({ length: P }, (_, i) => 20000 + (process.pid % 3000) * 8 + i), sids = [], owner = new Map(), seen = new Map(), ages = []; let events = 0, bytes = 0, polls = 0, ends = 0, closing = false;
const api = async (w, m, path, b) => { const r = await fetch(`http://127.0.0.1:${ports[w]}${path}`, { method: m, headers: auth, body: b && JSON.stringify(b) }), t = await r.text(); if (!r.ok) throw Error(`${m} ${path} ${r.status} ${t.slice(0, 200)}`); try { return JSON.parse(t); } catch { return t; } };
let boot;
if (isPi) boot = (w) => run("node", [join(HERE, eng === "pi" ? "pi-host/host.mjs" : "pi-host/durable-host.mjs")], { cwd: R, env: { ...env0, PI_DIR: "/tmp/eng", PI_HOME: `${R}/pi`, DB: `${R}/pi-history.db`, PLUGINS: "/work/docs/opencode-plugins-v2", PORT: ports[w], OWNER: `w${w}`, ...(O.env ?? {}) } });
else {
  process.env.XDG_CACHE_HOME ??= "/root/.cache"; const { ensureBinary } = await import("/work/scripts/opencode-v2/fetch-binary.mjs"), bin = await ensureBinary({ version: eng.slice(3) }), cfg = `${R}/xdg/config/opencode`; mkdirSync(`${cfg}/plugins`, { recursive: true }); writeFileSync(`${cfg}/opencode.jsonc`, JSON.stringify({ permission: { "*": "allow" }, ...(O.config ?? {}) }));
  for (const n of ["manta", "manta-claude-max", "manta-optimizer"]) cpSync(`/work/docs/opencode-plugins-v2/${n}`, `${cfg}/plugins/${n}`, { recursive: true });
  if (O.noReaders) { const f = `${cfg}/plugins/manta/lib/briefing.ts`, t = readFileSync(f, "utf8"), at = 'if (typeof subscribe === "function") {'; if (!t.includes(at)) throw Error("patch target gone"); writeFileSync(f, t.replace(at, "if (false) {")); }
  boot = (w) => { const D = `${R}/d${O.sharedDb ? 0 : w}`; return run(bin, ["serve", "--hostname", "127.0.0.1", "--port", String(ports[w])], { cwd: R, env: { ...env0, XDG_CONFIG_HOME: `${R}/xdg/config`, XDG_DATA_HOME: `${D}/data`, XDG_CACHE_HOME: `${R}/xdg/cache`, XDG_STATE_HOME: `${D}/state`, OPENCODE_PASSWORD: "p", OPENCODE_DISABLE_AUTOUPDATE: "1", OPENCODE_DISABLE_CLAUDE_CODE_SKILLS: "1" } }); };
}
const ready = async (w) => { for (let i = 0; i < 1200; i++) { try { await api(w, "GET", isPi ? "/health" : "/api/plugin"); return; } catch { await sleep(25); } } throw Error("not ready " + roots[w]?.log); };
const startAll = async () => { const t = Date.now(); roots = []; for (const w of ports.keys()) { roots.push(boot(w)); if (O.sharedDb) await ready(w); } await Promise.all(ports.map((_, w) => ready(w))); return Date.now() - t; };
// one client per engine process, as manta-server is today; how old each piece of text is when it arrives
const listen = async (w) => { while (!closing) { try { const r = await fetch(`http://127.0.0.1:${ports[w]}${isPi ? "/events" : "/api/event"}`, { headers: auth }); let buf = ""; const td = new TextDecoder();
  for await (const c of r.body) { bytes += c.length; buf += td.decode(c, { stream: true }); let k; while ((k = buf.indexOf("\n\n")) >= 0) { const e = buf.slice(0, k); buf = buf.slice(k + 2); events++; if (e.length < 1500 && /delta/.test(e)) { const x = /@(\d{13})@/.exec(e); if (x) ages.push(Date.now() - +x[1]); }
    if (!isPi && /"type":"session\.tool\.progress/.test(e)) { const id = /"shellID":"([^"]+)"/.exec(e)?.[1]; if (id && !seen.has(id)) { seen.set(id, 1); tail(w, id, /"directory":"([^"]+)"/.exec(e)?.[1]); } } } } ends++; } catch { ends++; } await sleep(200); } };
// manta-server reads a running command's output every 250 ms on opencode; Pi sends it as an event
async function tail(w, id, dir) { let cur = 0; for (let k = 0; k < 60; k++) { await sleep(250); polls++; const r = await api(w, "GET", `/api/shell/${id}/output?cursor=${cur}${dir ? `&location[directory]=${encodeURIComponent(dir)}` : ""}`).catch(() => null); if (r?.data?.cursor) cur = r.data.cursor; if (!r?.data || (r.data.status && r.data.status !== "running")) return; } }
const mk = async (w, dir, load) => { const s = isPi ? (await api(w, "POST", "/session", { dir, load, model: O.model, thinking: O.thinking })).id : (await api(w, "POST", "/api/session", { location: { directory: dir }, model: { providerID: "anthropic", id: O.model ?? "claude-haiku-4-5" } })).data.id; owner.set(s, w); return s; };
const say = (s, text) => api(owner.get(s), "POST", isPi ? `/prompt?id=${s}` : `/api/session/${s}/prompt`, { text }), read = (s) => api(owner.get(s), "GET", isPi ? `/messages?id=${s}&limit=20` : `/api/session/${s}/message?limit=20`), one = (s) => api(owner.get(s), "GET", isPi ? `/session?id=${s}` : `/api/session/${s}`);
const stats = async () => (await fetch(`${MOCK}/stats`)).json();
// ---- the run
out.startMs = await startAll(); await sleep(2500); out.idleMB = Math.round(sample().mem); ports.forEach((_, w) => listen(w));
if (O.idle) {
  const ds = []; for (let i = 0; i < O.idle; i++) { const d = wt(`/tmp/wt/i${i}`), w = i % P; if (isPi) ds.push([w, await mk(w, d, true)]); else { await api(w, "GET", `/api/permission/request?location[directory]=${encodeURIComponent(d)}`); ds.push([w, d]); } } await sleep(4000); out.idleLoadedMB = Math.round(sample().mem);
  if (O.unload) { for (const [w, x] of ds) await (isPi ? api(w, "POST", `/unload?id=${x}`) : api(w, "DELETE", `/api/debug/location?location[directory]=${encodeURIComponent(x)}`)); await sleep(4000); out.unloadedMB = Math.round(sample().mem); }
}
const dirs = Array.from({ length: N }, (_, i) => wt(`/tmp/wt/w${i}`)), WARM = +(O.mock?.WARM ?? 40), w0 = Date.now(), base = sample();
await Promise.race([(async () => { for (let i = 0; i < N; i++) { const s = await mk(i % P, dirs[i]); sids.push(s); await say(s, `BENCH-s${i} Do the scripted steps until told to stop.`); } })(), sleep(400000).then(() => { throw Error("prompts not accepted in 400 s"); })]);
for (;;) { const s = await stats(); if (s.sessions.length === N && s.sessions.every((x) => x.step > WARM)) break; if (Date.now() - w0 > 600000) throw Error("history not built in 600 s: " + s.sessions.map((x) => x.step).join()); await sleep(500); }
const w1 = sample(); out.warmSec = Math.round((w1.t - w0) / 1000); out.warmCpuPerStep = +((w1.self - base.self) / (N * WARM)).toFixed(3); await sleep(3000); await fetch(`${MOCK}/go`); await sleep(8000);
const lat = []; let on = true, peak = 0; (async () => { while (on) { const t = performance.now(); await read(sids[Math.floor(Math.random() * N)]).catch(() => {}); lat.push(performance.now() - t); await sleep(200); } })();
const rd = setInterval(() => { polls++; one(sids[Math.floor(Math.random() * N)]).catch(() => {}); }, 60000 / 950); if (isPi) await api(0, "GET", "/loop"); ages.length = 0;
const a = sample(), e0 = events, b0 = bytes, p0 = polls; for (let t = 0; t < LOADS; t += 5) { await sleep(5000); peak = Math.max(peak, sample().mem); }
const b = sample(), dt = (b.t - a.t) / 1000, L = (await stats()).log.filter((x) => x.load && x.at >= a.t && x.at <= b.t), hot = Object.keys(b.thr).map((t) => (b.thr[t] - (a.thr[t] ?? 0)) / dt).sort((x, y) => y - x), ag = ages.slice();
Object.assign(out, { stepsPerMin: +(L.length / dt * 60).toFixed(1), engCores: +((b.self - a.self) / dt).toFixed(3), hotThread: +hot[0].toFixed(3), engCpuPerStep: +((b.self - a.self) / L.length).toFixed(3), toolCores: +((b.tools - a.tools) / dt).toFixed(3), hostBusy: +((1 - (b.idle - a.idle) / (b.tot - a.tot)) * +execSync("nproc")).toFixed(2), memMB: Math.round(b.mem), peakMB: Math.round(peak),
  gapP50: q(L.map((x) => x.gap), .5), gapP95: q(L.map((x) => x.gap), .95), textAgeP50: q(ag, .5), textAgeP95: q(ag, .95), readP50: q(lat, .5), readP95: q(lat, .95), bodyKB: Math.round(q(L.map((x) => x.bytes), .5) / 1024), evPerS: +((events - e0) / dt).toFixed(0), evKBs: Math.round((bytes - b0) / dt / 1024), pollsPerS: +((polls - p0) / dt).toFixed(0), sseEnds: ends });
if (isPi) out.loop = await api(0, "GET", "/loop");
{ const d = wt("/tmp/wt/new"), t = Date.now(), s = await mk(0, d); await say(s, "BENCH-new go"); for (let i = 0; i < 400; i++) { const x = (await stats()).sessions.find((y) => y.id === "new"); if (x) { out.newChatMs = x.first - t; break; } await sleep(50); } }
if (O.crash) { // the engine dies under load: how long until it answers, and until every conversation is working again (by itself, or after a message)
  on = false; clearInterval(rd); const all = (await stats()).sessions.length; await sleep(1000); for (const r of roots) r.kill("SIGKILL"); const tk = Date.now(); await sleep(200); const restartMs = await startAll(), back = async () => (await stats()).sessions.filter((x) => x.at > tk + 200).length, T = {}; let n = 0;
  for (let i = 0; i < 400 && n < all; i++) { n = await back(); if (n && !T.firstMs) T.firstMs = Date.now() - tk; T.byItself = n; T.byItselfMs = Date.now() - tk; await sleep(100); }
  if (n < all) { const st = (await stats()).sessions.filter((x) => x.at <= tk + 200), t2 = Date.now(); T.nudged = st.length; for (const x of st) if (x.id !== "new") await say(sids[+x.id.slice(1)], "continue").catch((e) => { T.err = String(e).slice(0, 200); }); for (let i = 0; i < 300 && n < all; i++) { n = await back(); await sleep(100); } T.afterNudge = n; T.nudgeMs = Date.now() - t2; }
  let rows = 0; for (const s of sids.slice(0, 5)) rows += ((r) => (r.data ?? r).length)(await read(s)); out.crash = { restartMs, sessions: all, ...T, historyRows: rows };
}
closing = true; finish();
