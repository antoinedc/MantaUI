// Probe for the spec's Part B build check (docs/superpowers/specs/2026-12-05-honest-trials-job-ends-guidance.md §7):
// on the PINNED OpenCode, does GET /api/shell list a model-started BACKGROUND shell for the session's directory,
// keep listing it after the session goes idle, and what happens when it exits?
//
// Runs a real opencode serve in a throwaway sandbox (scripts/opencode-v2/sandbox.mjs: own HOME/XDG dirs, free port,
// random password). The MODEL is the repo's scripted Anthropic stand-in (mock-anthropic.mjs), so no credentials are
// needed; everything under test (the `shell` tool, its `background` flag, the shell registry, /api/shell, idle) is the
// real binary. Run on a Freestyle VM: node <this file>
import { startSandbox } from "../../../scripts/opencode-v2/sandbox.mjs";
import { ensureBinary } from "../../../scripts/opencode-v2/fetch-binary.mjs";
import { startMockAnthropic } from "../../../scripts/opencode-v2/mock-anthropic.mjs";
import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

const LONG_S = Number(process.env.LONG_S ?? 360);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const t0 = Date.now();
const T = () => `+${String(Math.round((Date.now() - t0) / 1000)).padStart(4, " ")}s`;
const log = (...a) => console.log(T(), ...a);

const hasToolResult = (m) => Array.isArray(m.content) && m.content.some((c) => c.type === "tool_result");
const textsOf = (m) => (typeof m.content === "string" ? [m.content] : (m.content ?? []).filter((c) => c.type === "text").map((c) => c.text));
const SCEN = {
  LONG: { command: `sleep ${LONG_S}; echo long-finished`, background: true },
  SHORT: { command: "echo short-start; sleep 4; echo short-end; exit 3", background: true },
  SUB: { command: "pwd; sleep 150", background: true, workdir: "SUBDIR" },
  OTHER: { command: "sleep 150", background: true },
};
let subdir = "";
const decideFn = (body) => {
  const msgs = body.messages ?? [];
  const last = msgs[msgs.length - 1];
  if (!last || hasToolResult(last)) return { kind: "text", text: "started" };
  const txt = textsOf(last).join("\n");
  const m = txt.match(/SCENARIO:(\w+)/);
  if (m && SCEN[m[1]] && (body.tools ?? []).length) {
    const input = { ...SCEN[m[1]] };
    if (input.workdir === "SUBDIR") input.workdir = subdir;
    return { kind: "tool", name: "shell", input };
  }
  return { kind: "text", text: "ack" };
};

const binary = await ensureBinary({ log: (m) => log(`[binary] ${m}`) });
log("version:", execFileSync(binary, ["--version"], { encoding: "utf8" }).trim());
const mock = await startMockAnthropic({ decideFn });
const sb = await startSandbox({
  binary,
  dirs: ["repo", "other"],
  config: { provider: { anthropic: { options: { baseURL: `${mock.url}/v1`, apiKey: "mock" } } } },
  env: { ANTHROPIC_API_KEY: "mock" },
});
subdir = join(sb.dirs.repo, "sub");
mkdirSync(subdir, { recursive: true });
const H = { authorization: sb.auth, "content-type": "application/json" };
const call = async (method, path, body) => {
  const r = await fetch(sb.url + path, { method, headers: H, body: body ? JSON.stringify(body) : undefined });
  const text = await r.text();
  let json;
  try { json = JSON.parse(text); } catch { /* not json */ }
  return { status: r.status, text, json };
};
const loc = (d) => `location[directory]=${encodeURIComponent(d)}`;
const slim = (s) => ({ id: s.id, status: s.status, command: s.command, cwd: s.cwd, pid: s.pid, exit: s.exit, signal: s.signal, started: s.time?.started, completed: s.time?.completed, metadata: s.metadata });
const listShells = async (dir) => {
  const r = await call("GET", `/api/shell?${loc(dir)}`);
  return { status: r.status, shells: (r.json?.data ?? []).map(slim), raw: r };
};
const active = async () => Object.keys((await call("GET", "/api/session/active")).json?.data ?? (await call("GET", "/api/session/active")).json ?? {});
const snap = async (label, sessions) => {
  const a = await listShells(sb.dirs.repo);
  const b = await listShells(sb.dirs.other);
  const act = await active();
  log(`SNAP ${label}: GET /api/shell?${"location[directory]=<repo>"} → ${a.status} ${JSON.stringify(a.shells.map((s) => `${s.id}:${s.status}:${s.command.slice(0, 30)}`))}`);
  log(`SNAP ${label}: GET /api/shell?location[directory]=<other> → ${b.status} ${JSON.stringify(b.shells.map((s) => `${s.id}:${s.status}:${s.command.slice(0, 30)}`))}`);
  log(`SNAP ${label}: GET /api/session/active → ${JSON.stringify(act.map((id) => sessions[id] ?? id))}`);
  return { a, b, act };
};
const newSession = async (dir) => {
  const r = await call("POST", "/api/session", {
    location: { directory: dir },
    agent: "build",
    model: { providerID: "anthropic", id: "claude-haiku-4-5" },
    permissions: [{ action: "*", resource: "*", effect: "allow" }],
  });
  if (r.status !== 200) throw new Error(`create session ${r.status} ${r.text}`);
  return r.json.data.id;
};
const prompt = async (sid, text) => {
  const r = await call("POST", `/api/session/${sid}/prompt`, { text });
  if (r.status !== 200) throw new Error(`prompt ${r.status} ${r.text}`);
};
const waitIdle = async (sid, label) => {
  const deadline = Date.now() + 60_000;
  await sleep(500);
  while (Date.now() < deadline) {
    const act = await active();
    const msgs = (await call("GET", `/api/session/${sid}/message`)).json?.data ?? [];
    const top = msgs[0];
    if (!act.includes(sid) && top?.type === "idle") return top;
    await sleep(500);
  }
  throw new Error(`${label}: session never went idle`);
};
const msgTypes = async (sid) => ((await call("GET", `/api/session/${sid}/message`)).json?.data ?? []).map((m) => `${m.type}${m.outcome ? ":" + m.outcome : ""}${m.type === "shell" ? ":" + m.status + ":" + (m.command ?? "").slice(0, 25) : ""}`);

try {
  const S1 = await newSession(sb.dirs.repo);
  const S2 = await newSession(sb.dirs.other);
  const names = { [S1]: "S1(repo)", [S2]: "S2(other)" };
  log("sessions", JSON.stringify(names));
  log("baseline", JSON.stringify((await listShells(sb.dirs.repo)).raw.json));

  // ---- 1. LONG background command in S1, turn ends
  await prompt(S1, `SCENARIO:LONG start a long background command`);
  const idle1 = await waitIdle(S1, "LONG");
  const longStartedAt = Date.now();
  log("S1 idle after LONG turn:", JSON.stringify(idle1));
  log("S1 message types (newest first):", JSON.stringify(await msgTypes(S1)));
  const s1 = await snap("right after idle", names);
  const longShell = s1.a.shells.find((s) => /sleep \d+; echo long-finished/.test(s.command));
  log("LONG shell entry:", JSON.stringify(longShell));
  log("raw GET /api/shell body (trimmed):", s1.a.raw.text.slice(0, 900));

  // ---- 2. SHORT background command (exits on its own with code 3) — what does the list/get say afterwards?
  await prompt(S1, `SCENARIO:SHORT start a short background command`);
  await waitIdle(S1, "SHORT");
  const sh = (await listShells(sb.dirs.repo)).shells.find((s) => /short-start/.test(s.command));
  log("SHORT right after its turn went idle:", JSON.stringify(sh ?? "NOT LISTED (already exited?)"));
  await sleep(8000);
  const afterShort = await listShells(sb.dirs.repo);
  log("SHORT 8s later, list:", JSON.stringify(afterShort.shells.map((s) => `${s.id}:${s.status}:${s.command.slice(0, 25)}`)));
  if (sh) {
    const g = await call("GET", `/api/shell/${sh.id}?${loc(sb.dirs.repo)}`);
    log(`GET /api/shell/${sh.id} after exit →`, g.status, g.text.slice(0, 600));
    const o = await call("GET", `/api/shell/${sh.id}/output?${loc(sb.dirs.repo)}&cursor=0`);
    log(`GET /api/shell/${sh.id}/output after exit →`, o.status, o.text.slice(0, 300));
  }
  log("S1 message types now:", JSON.stringify(await msgTypes(S1)));

  // ---- 3. a background command started with workdir in a SUBDIRECTORY of the session folder
  await prompt(S1, `SCENARIO:SUB start a background command in a subdirectory`);
  await waitIdle(S1, "SUB");
  const subList = await listShells(sb.dirs.repo);
  log("SUB: list for <repo> includes the subdir command?", JSON.stringify(subList.shells.filter((s) => /sleep 150/.test(s.command)).map((s) => ({ id: s.id, cwd: s.cwd, status: s.status }))));
  const subList2 = await listShells(subdir);
  log("SUB: list for location <repo>/sub →", subList2.status, JSON.stringify(subList2.shells.map((s) => `${s.id}:${s.cwd}`)));

  // ---- 4. another session in ANOTHER directory
  await prompt(S2, `SCENARIO:OTHER start a background command elsewhere`);
  await waitIdle(S2, "OTHER");
  await snap("after OTHER (S2 in other dir)", names);
  const other = (await listShells(sb.dirs.other)).shells[0];
  log("S2 shell entry (metadata shows whether a session id is recorded):", JSON.stringify(other));

  // ---- 5. idle period: poll until LONG should have exited
  const until = longStartedAt + (LONG_S + 45) * 1000;
  let lastSig = "";
  let longGoneAt = null;
  while (Date.now() < until) {
    const a = await listShells(sb.dirs.repo);
    const act = await active();
    const long = a.shells.find((s) => longShell && s.id === longShell.id);
    const sig = JSON.stringify([a.shells.map((s) => `${s.id}:${s.status}`), act.map((i) => names[i] ?? i)]);
    if (sig !== lastSig || Math.round((Date.now() - longStartedAt) / 1000) % 60 < 20) {
      log(`poll: idle-for ${Math.round((Date.now() - longStartedAt) / 1000)}s  list(repo)=${JSON.stringify(a.shells.map((s) => `${s.id.slice(-6)}:${s.status}`))} active=${JSON.stringify(act.map((i) => names[i] ?? i))} longListed=${!!long}`);
      lastSig = sig;
    }
    if (!long && longGoneAt === null) longGoneAt = Date.now();
    if (longGoneAt && Date.now() - longGoneAt > 25_000) break;
    await sleep(20_000);
  }
  log(`LONG started→gone-from-list: ${longGoneAt ? Math.round((longGoneAt - longStartedAt) / 1000) + "s" : "STILL LISTED at end"} (command slept ${LONG_S}s)`);

  // ---- 6. after exit
  const fin = await listShells(sb.dirs.repo);
  log("final list(repo):", JSON.stringify(fin.shells.map((s) => `${s.id}:${s.status}:${s.command.slice(0, 25)}`)));
  if (longShell) {
    const g = await call("GET", `/api/shell/${longShell.id}?${loc(sb.dirs.repo)}`);
    log(`GET /api/shell/${longShell.id} after exit →`, g.status, g.text.slice(0, 700));
    const o = await call("GET", `/api/shell/${longShell.id}/output?${loc(sb.dirs.repo)}&cursor=0`);
    log(`GET /api/shell/${longShell.id}/output after exit →`, o.status, o.text.slice(0, 300));
  }
  log("S1 message types at end (newest first):", JSON.stringify(await msgTypes(S1)));
  log("S1 active now?", (await active()).includes(S1));
  log("mock model requests:", mock.requests.length);
} catch (e) {
  log("PROBE ERROR", e?.stack ?? e);
  process.exitCode = 1;
} finally {
  await sb.stop();
  await mock.close();
}
