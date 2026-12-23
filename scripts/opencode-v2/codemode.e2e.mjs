#!/usr/bin/env node
// End-to-end proof of the Code Mode trial for the rare Manta tools, on the REAL pinned OpenCode V2 binary
// (docs/superpowers/specs/2026-12-16-token-savings-wave1.md, initiative 5; the plugin side is lib/codemode.ts).
//
//   node scripts/opencode-v2/codemode.e2e.mjs        (no paid call: the model is scripts/opencode-v2/mock-anthropic.mjs)
//   CODEMODE_E2E_OUT=<file> writes the measured numbers as JSON (the report reads them)
//
// Installs the real `manta` plugin in a throwaway sandbox and reads the REAL outgoing provider request the mock model captured, after every
// plugin hook ran. Two sandboxes: one with the trial switched off (MANTA_CODEMODE_TRIAL=0: today's request, the reference) and one with it on.
// Asserts, per kind of session:
//   - what the pinned binary does with a tool registered twice (direct + Code Mode under a namespace);
//   - the "direct" arm sends today's request (same tool list, same Code Mode block, byte for byte); the "codemode" arm has none of the moved
//     tools in the tool list, all of them in the catalog, and every tool that something keys on by name still listed directly (AC5.1, AC5.5);
//   - a box that can't answer keeps EVERY tool direct, in both arms (AC5.4);
//   - a task whose rules deny `execute` is identical in both arms, and keeps every tool its rules allow;
//   - a moved tool called from `execute` reaches manta-server as THIS session, the transcript shows the nested tool's name;
//   - one content-free line per session is recorded, with the arm.
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { ensureBinary } from "./fetch-binary.mjs";
import { startSandbox } from "./sandbox.mjs";
import { startMockAnthropic } from "./mock-anthropic.mjs";
import { startFakeMantaServer } from "./fake-manta-server.mjs";
import { createChecker } from "./smoke-check.mjs";
import { sandboxApi } from "./sandbox-turn.mjs";
import { transpileTree } from "./ts-loader.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const PLUGIN_DIR = join(HERE, "..", "..", "docs", "opencode-plugins-v2", "manta");
const TOKEN = "ef56".repeat(8);
const { results, check } = createChecker();
const scratch = mkdtempSync(join(tmpdir(), "manta-codemode-e2e-"));
const stub = (code) => code.replace(/from\s+["']@opencode\/plugin["']/, `from "${pathToFileURL(join(HERE, "v2-plugin-stub.mjs")).href}"`);
const tree = await transpileTree(PLUGIN_DIR, { rewrite: stub });
const imp = (rel) => import(pathToFileURL(join(tree.dir, rel)).href);
const { armOf, cutGroup } = await imp("lib/codemode.mjs");
const { CODE_MODE_TOOLS, KEPT_DIRECT_BY_NAME, KEPT_DIRECT_BY_USE, KEPT_DIRECT_BY_NEIGHBOUR, CODE_MODE_NAMESPACE } = await imp("tools/codemode.mjs");
const { allTools } = await imp("tools/index.mjs");
const MANTA_NAMES = new Set(allTools.map((t) => t.name));
const SCOPED = new Set(["agent_propose", "agent_trial", "agent_trial_wait", "agent_trial_read", "agent_read", "skills_installed", "agent_start_task"]);

const sizeOf = (t) => Buffer.byteLength(JSON.stringify(t), "utf8");
const tokens = (bytes) => Math.round(bytes / 4); // the repo's convention (scripts/audit/tokens/footprintCore.mjs)

const answers = new Map(); // sessionID → { keep } | "fail"
const asked = [];
const arms = []; // the records the plugin wrote
let mock;

function startBox() {
  return startFakeMantaServer({
    token: TOKEN,
    handle: ({ method, pathname, query }) => {
      if (method === "GET" && pathname === "/api/agents/tool-set") {
        const sid = query.get("sessionID");
        asked.push(sid);
        const a = answers.get(sid);
        if (a === "fail" || a === undefined) return { status: 503, body: { error: "couldn't work out this session's tools right now" } };
        return { status: 200, body: a };
      }
      return undefined;
    },
  });
}

/** The scripted model: for a prompt "RUNCODE <js>" it calls `execute` with that code once; otherwise it just answers. */
function decide(body) {
  const msgs = body.messages ?? [];
  const names = (body.tools ?? []).map((t) => t.name);
  const hasResult = msgs.some((m) => Array.isArray(m.content) && m.content.some((c) => c.type === "tool_result"));
  const last = [...msgs].reverse().find((m) => m.role === "user" && !(Array.isArray(m.content) && m.content.some((c) => c.type === "tool_result")));
  const text = typeof last?.content === "string" ? last.content : (last?.content ?? []).filter((c) => c.type === "text").map((c) => c.text).join("\n");
  const m = /RUNCODE ([\s\S]+)$/.exec(text);
  if (m && !hasResult && names.includes("execute")) return { kind: "tool", name: "execute", input: { code: m[1].trim() } };
  return { kind: "text", text: "ok" };
}

async function start(env) {
  mock = await startMockAnthropic({ decideFn: decide });
  const fake = await startBox();
  const stateHome = join(scratch, `state-${Math.random().toString(36).slice(2)}`);
  const sb = await startSandbox({
    binary: await ensureBinary({ log: console.log }),
    plugins: [PLUGIN_DIR],
    config: { provider: { anthropic: { options: { baseURL: `${mock.url}/v1`, apiKey: "mock" } } } },
    env: { ANTHROPIC_API_KEY: "mock", MANTA_SERVER_URL: fake.url, MANTA_BOX_TOKEN: TOKEN, MANTA_STATE_HOME: stateHome, ...env },
  });
  return { sb, fake, stateHome, stop: async () => { await sb.stop(); await mock.close(); await fake.stop(); } };
}

/** One turn in a NEW session whose id gives `arm` (sessions are created until one does; ids are random). Returns the main request and the session. */
async function turn(env, { arm, answer = { keep: ["lead"] }, session = {}, text = "Reply with exactly these words: one", model = "claude-haiku-4-5" }) {
  const api = sandboxApi(env.sb);
  for (let i = 0; i < 40; i++) {
    const created = (await api("POST", "/api/session", { location: { directory: env.sb.projectDir }, model: { providerID: "anthropic", id: model }, ...session })).data.id;
    if (arm && armOf(created) !== arm) {
      await api("DELETE", `/api/session/${created}`).catch(() => {});
      continue;
    }
    answers.set(created, answer);
    const from = mock.requests.length;
    await api("POST", `/api/session/${created}/prompt`, { text });
    await api("POST", `/api/experimental/session/${created}/wait`);
    await new Promise((r) => setTimeout(r, 400));
    const main = mock.requests.slice(from).find((r) => (r.body.tools ?? []).length > 0) ?? null;
    return { sid: created, main, api, all: mock.requests.slice(from) };
  }
  throw new Error(`no session with arm ${arm} in 40 tries`);
}

const systemText = (body) => [].concat(body.system ?? []).map((b) => (typeof b === "string" ? b : (b?.text ?? "")));
/** The Code Mode block of a request, with the sandbox's own folder name replaced (two sandboxes differ in nothing else). */
const codeModeBlock = (body) => {
  const t = systemText(body).find((x) => x.includes("# Code Mode")) ?? null;
  return t && t.replace(/\/tmp\/manta-v2-sandbox-[A-Za-z0-9]+/g, "<sandbox>");
};
const catalogOf = (block) => (block ? block.slice(block.indexOf("## Namespaces")) : "");
const GROUP_LINE = new RegExp(`\\n- ${CODE_MODE_NAMESPACE}(?=\\n| |$)`);
const namesOf = (main) => (main ? main.body.tools.map((t) => t.name) : null);
const mantaBytes = (main) => main.body.tools.filter((t) => MANTA_NAMES.has(t.name)).reduce((n, t) => n + sizeOf(t), 0);
const same = (a, b) => JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());
const numbers = {};
/** Where two texts first differ, with a little context, for a failure message. */
function firstDiff(a = "", b = "") {
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  return `lengths ${a.length} / ${b.length}; first difference at ${i}: ${JSON.stringify(a.slice(Math.max(0, i - 40), i + 80))} vs ${JSON.stringify(b.slice(Math.max(0, i - 40), i + 80))}`;
}

let off, on;
try {
  // ------------------------------------------------------------------------------------------- the reference: the trial switched off
  off = await start({ MANTA_CODEMODE_TRIAL: "0" });
  const ref = await turn(off, {});
  const refNames = namesOf(ref.main);
  const refBlock = codeModeBlock(ref.main.body);
  const refTask = await turn(off, { session: { permissions: [{ action: "*", resource: "*", effect: "deny" }, { action: "read", resource: "*", effect: "allow" }, { action: "progress_report", resource: "*", effect: "allow" }, { action: "research_fetch", resource: "*", effect: "allow" }] }, answer: { keep: [] } });
  check("reference (trial off): every Manta tool is listed directly", CODE_MODE_TOOLS.every((n) => refNames.includes(n)));
  check("reference (trial off): the catalog has no `manta` group", !GROUP_LINE.test(refBlock), catalogOf(refBlock).slice(0, 300));
  numbers.reference = { tools: refNames.length, mantaToolTokens: tokens(mantaBytes(ref.main)), codeModeBlockTokens: tokens(Buffer.byteLength(refBlock)), requestTokens: tokens(sizeOf(ref.main.body)) };
  await off.stop();
  off = null;

  // ------------------------------------------------------------------------------------------- the trial on
  on = await start({});
  const fakeUrl = on.fake;

  // the "direct" arm, box answered: today's request
  const d = await turn(on, { arm: "direct" });
  const dNames = namesOf(d.main);
  check('arm "direct": the same tool list as with the trial off', same(dNames, refNames), JSON.stringify({ extra: dNames.filter((n) => !refNames.includes(n)), missing: refNames.filter((n) => !dNames.includes(n)) }));
  const dBlock = codeModeBlock(d.main.body);
  check('arm "direct": the Code Mode block is the one the trial-off request carries, byte for byte', dBlock === refBlock, firstDiff(refBlock, dBlock));
  numbers.direct = { tools: dNames.length, mantaToolTokens: tokens(mantaBytes(d.main)), codeModeBlockTokens: tokens(Buffer.byteLength(dBlock ?? "")), requestTokens: tokens(sizeOf(d.main.body)) };

  // the "codemode" arm, box answered
  const c = await turn(on, { arm: "codemode" });
  const cNames = namesOf(c.main);
  const cBlock = codeModeBlock(c.main.body) ?? "";
  const moved = CODE_MODE_TOOLS.filter((n) => cNames.includes(n));
  check('arm "codemode": none of the moved tools is in the tool list', moved.length === 0, moved.join(","));
  check('arm "codemode": every tool something keys on by name is still listed directly (AC5.5)', KEPT_DIRECT_BY_NAME.filter((n) => !SCOPED.has(n)).every((n) => cNames.includes(n)), KEPT_DIRECT_BY_NAME.filter((n) => !cNames.includes(n)).join(","));
  check('arm "codemode": the tools used on >= 1% of calls, and the one a direct neighbour passes for, are still listed directly', [...KEPT_DIRECT_BY_USE, ...KEPT_DIRECT_BY_NEIGHBOUR].every((n) => cNames.includes(n)));
  check('arm "codemode": OpenCode\'s own tools and `execute` are still there', ["read", "edit", "shell", "grep", "glob", "execute"].every((n) => cNames.includes(n)));
  const inCatalog = CODE_MODE_TOOLS.filter((n) => cBlock.includes(`tools.${CODE_MODE_NAMESPACE}.${n}(`));
  const partial = /call `search\(\.\.\.\)` first/.test(cBlock); // OpenCode 2.6.7 lists a namespace by name only and says to search it
  check('arm "codemode": the tool scoping still removes what the box drops (the Architect\'s agent_propose) while the lead\'s agent_handoff stays', !cNames.includes("agent_propose") && !dNames.includes("agent_propose") && cNames.includes("agent_handoff"), JSON.stringify({ codemode: cNames.filter((n) => /^agent_/.test(n)), direct: dNames.filter((n) => /^agent_/.test(n)) }));
  check('arm "codemode": the catalog holds the `manta` group', GROUP_LINE.test(cBlock), catalogOf(cBlock).slice(0, 400));
  check('arm "codemode": every moved tool is reachable: listed in the catalog, or the catalog says to `search` for it', inCatalog.length === CODE_MODE_TOOLS.length || partial, `${inCatalog.length}/${CODE_MODE_TOOLS.length} listed, partial=${partial}`);
  numbers.samples = { codeModeBlockHead: cBlock.slice(0, 1500), mantaGroup: catalogOf(cBlock).slice(0, 2500), refBlockHead: refBlock.slice(0, 900) };
  numbers.codemode = { tools: cNames.length, mantaToolTokens: tokens(mantaBytes(c.main)), codeModeBlockTokens: tokens(Buffer.byteLength(cBlock)), requestTokens: tokens(sizeOf(c.main.body)), catalogListed: inCatalog.length, catalogPartial: partial };

  check('arm "codemode": the whole request is at least 4,000 tokens smaller than the "direct" arm\'s (the catalog it adds is paid for)', numbers.direct.requestTokens - numbers.codemode.requestTokens >= 4000, JSON.stringify({ direct: numbers.direct.requestTokens, codemode: numbers.codemode.requestTokens }));

  // the prompt cache: a second session of the same arm sends the same tools and the same Code Mode block (a block that differed would be written to the cache again)
  const c2 = await turn(on, { arm: "codemode" });
  check('arm "codemode": a second session sends the same tool list and the same Code Mode block, byte for byte (prompt cache)', JSON.stringify(c2.main.body.tools) === JSON.stringify(c.main.body.tools) && codeModeBlock(c2.main.body) === cBlock, firstDiff(cBlock, codeModeBlock(c2.main.body)));

  // a box that can't answer: every tool direct, in both arms (AC5.4)
  for (const arm of ["codemode", "direct"]) {
    const f = await turn(on, { arm, answer: "fail" });
    const fNames = namesOf(f.main);
    check(`box can't answer, session of arm "${arm}": every tool is direct (AC5.4)`, fNames && CODE_MODE_TOOLS.every((n) => fNames.includes(n)) && fNames.includes("agent_handoff") && fNames.includes("agent_propose"));
    check(`box can't answer, session of arm "${arm}": the request is today's, byte for byte in its Code Mode block`, codeModeBlock(f.main.body) === refBlock, firstDiff(refBlock, codeModeBlock(f.main.body)));
  }

  // a task: rules deny `execute`; both arms carry what its rules allow, nothing moves
  const taskRules = [{ action: "*", resource: "*", effect: "deny" }, { action: "read", resource: "*", effect: "allow" }, { action: "progress_report", resource: "*", effect: "allow" }, { action: "research_fetch", resource: "*", effect: "allow" }];
  const refTaskNames = namesOf(refTask.main);
  for (const arm of ["codemode", "direct"]) {
    const t = await turn(on, { arm, session: { permissions: taskRules }, answer: { keep: [] } });
    check(`a task (rules deny Code Mode), session of arm "${arm}": exactly the tools its rules allow, as with the trial off`, same(namesOf(t.main), refTaskNames), `${JSON.stringify(namesOf(t.main))} vs ${JSON.stringify(refTaskNames)}`);
  }
  check("the reference task carries progress_report and research_fetch directly (they are moved in a chat, not in a task)", refTaskNames.includes("progress_report") && refTaskNames.includes("research_fetch"), JSON.stringify(refTaskNames));

  // reaching a moved tool through `execute`
  fakeUrl.reset();
  const r = await turn(on, { arm: "codemode", text: `RUNCODE return await tools.${CODE_MODE_NAMESPACE}.webhook_list()` });
  const msgs = (await r.api("GET", `/api/session/${r.sid}/message`)).data;
  const part = msgs.flatMap((m) => m.content ?? []).find((p) => p.type === "tool" && p.name === "execute");
  const call = fakeUrl.requests.find((q) => q.pathname === "/api/webhook" && q.method === "GET");
  check("a moved tool called from `execute` runs, and its result comes back", part?.state?.status === "completed" && /ci green/.test(JSON.stringify(part.state.content ?? "")), JSON.stringify(part?.state).slice(0, 400));
  check("  ...it reached manta-server as this session, with the box token", call?.query?.sessionID === r.sid && call?.authorization === `Bearer ${TOKEN}`, JSON.stringify(call));
  const nested = (part?.state?.metadata?.toolCalls ?? []).map((x) => x.tool);
  check("  ...the transcript names the nested tool", nested.includes(`${CODE_MODE_NAMESPACE}.webhook_list`), JSON.stringify(nested));
  numbers.nestedToolName = nested;

  // no moved tool's box route requires its own call id: the box verifies a call by its tool part's name and id (agents.mjs verifyInvocation), and through
  // Code Mode the only part is `execute`. Every moved tool is called from `execute`; what reaches the box must carry no call id.
  const sampleArgs = (schema) => Object.fromEntries(Object.entries(schema?.properties ?? {}).filter(([k]) => (schema.required ?? []).includes(k)).map(([k, p]) => [k, Array.isArray(p.enum) ? p.enum[0] : p.type === "boolean" ? false : p.type === "integer" || p.type === "number" ? 1 : p.type === "array" ? Array.from({ length: p.minItems ?? 0 }, () => "x") : p.type === "object" ? {} : "x"]));
  const cases = Object.fromEntries(CODE_MODE_TOOLS.map((n) => [n, sampleArgs(allTools.find((t) => t.name === n).input)]));
  fakeUrl.reset();
  const allMoved = await turn(on, { arm: "codemode", text: `RUNCODE const cases = ${JSON.stringify(cases)}; const out = {}; for (const [n, a] of Object.entries(cases)) { try { out[n] = String(await tools.${CODE_MODE_NAMESPACE}[n](a)).slice(0, 40); } catch (e) { out[n] = "ERR " + String(e).slice(0, 40); } } return JSON.stringify(Object.keys(out).length);` });
  const toBox = fakeUrl.requests.filter((q) => q.pathname !== "/api/agents/tool-set" && q.pathname !== "/api/agents/lead-brief" && !q.pathname.startsWith("/api/knowledge/briefing"));
  const carryingCallId = toBox.filter((q) => /callID/i.test(`${q.url} ${JSON.stringify(q.body ?? "")}`));
  const allMovedPart = (await allMoved.api("GET", `/api/session/${allMoved.sid}/message`)).data.flatMap((m) => m.content ?? []).find((p) => p.type === "tool" && p.name === "execute");
  check("every moved tool was called from `execute` (the run saw all of them)", allMovedPart?.state?.status === "completed" && String(allMovedPart.state.content?.[0]?.text ?? "").includes(String(CODE_MODE_TOOLS.length)), JSON.stringify(allMovedPart?.state).slice(0, 300));
  check("no moved tool's request to the box carries a call id (the box verifies a call by its tool part's id; through Code Mode there is none)", toBox.length >= CODE_MODE_TOOLS.length && carryingCallId.length === 0, JSON.stringify({ requests: toBox.length, moved: CODE_MODE_TOOLS.length, carrying: carryingCallId.map((q) => q.pathname) }));

  // `search` inside `execute` (what a partial catalog sends the model to): what it returns for a moved tool
  const s = await turn(on, { arm: "codemode", text: `RUNCODE return JSON.stringify(search({ query: "peers message" }))` });
  const sMsgs = (await s.api("GET", `/api/session/${s.sid}/message`)).data;
  const sPart = sMsgs.flatMap((m) => m.content ?? []).find((p) => p.type === "tool" && p.name === "execute");
  const sText = JSON.stringify(sPart?.state?.content ?? "");
  check("`search(...)` finds a moved tool by name", /peers_message/.test(sText), sText.slice(0, 400));
  numbers.searchSample = sText.slice(0, 1500);

  // the record: one line per session, content-free
  const file = join(on.stateHome, ".manta", "codemode-arms.jsonl");
  const lines = existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
  arms.push(...lines);
  const forCodemodeSession = lines.filter((l) => l.sid === c.sid);
  check("the arm of a session is recorded (intended, applied, execute, catalog)", forCodemodeSession.length === 1 && forCodemodeSession[0].intended === "codemode" && forCodemodeSession[0].applied === "codemode" && forCodemodeSession[0].execute === true && forCodemodeSession[0].catalog === "kept", JSON.stringify(forCodemodeSession));
  const forFail = lines.filter((l) => l.intended === "codemode" && l.applied === "direct" && l.execute === true && l.catalog === "cut");
  check("a session the box could not answer for is recorded as intended codemode / applied direct", forFail.length >= 1, JSON.stringify(lines.slice(-6)));
  check("a record holds no text: only time, session id, arm and three facts", lines.every((l) => Object.keys(l).sort().join() === "applied,catalog,execute,intended,sid,t,v"));

  console.log("numbers:", JSON.stringify(numbers, null, 1));
  if (process.env.CODEMODE_E2E_OUT) writeFileSync(process.env.CODEMODE_E2E_OUT, JSON.stringify({ numbers, cutGroupSample: cutGroup("x\n## Namespaces\n\nA namespace is not a tool. Call `search({ namespace })` to find its tools.\n\n- manta\n- other") }, null, 1));
} finally {
  const failed = results.filter((x) => !x.ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  await off?.stop();
  await on?.stop();
  tree.cleanup();
  rmSync(scratch, { recursive: true, force: true });
  if (failed.length) process.exitCode = 1;
}
