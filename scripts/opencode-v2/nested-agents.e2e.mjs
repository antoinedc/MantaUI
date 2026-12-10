#!/usr/bin/env node
// Probe for docs/specs/token-optimisation.md step 4 (split AGENTS.md): on the REAL pinned OpenCode V2 binary, does a nested
// `AGENTS.md` load LAZILY (only after the agent reads a file in that directory), exactly once, and where does it land in the
// request (system block vs an appended message)? No API spend: a scripted stand-in plays the model, the real read tool runs.
//
//   node scripts/opencode-v2/nested-agents.e2e.mjs
//
// SAFETY: sandbox only (sandbox.mjs: own port, random password, own HOME/XDG). The live opencode (:4096) is never contacted.

import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ensureBinary } from "./fetch-binary.mjs";
import { startSandbox } from "./sandbox.mjs";
import { startMockAnthropic } from "./mock-anthropic.mjs";

const results = [];
const check = (name, ok, detail = "") => {
  results.push({ name, ok: !!ok });
  console.log(`${ok ? "  ok " : "FAIL "} ${name}${!ok && detail ? `\n       ${String(detail).slice(0, 700)}` : ""}`);
};

// The scripted model: the N-th request (counted by finished tool calls) makes the N-th call of SCRIPT, then says "done".
let SCRIPT = [];
const stepOf = (body) => {
  let n = 0;
  for (const m of body.messages ?? []) if (Array.isArray(m.content)) n += m.content.filter((c) => c.type === "tool_result").length;
  return n;
};
const decideFn = (body) => {
  const call = SCRIPT[stepOf(body)];
  const wanted = call?.tool ?? "read";
  const name = call && (body.tools ?? []).map((t) => t.name).find((n) => n === wanted);
  return call && name ? { kind: "tool", name, input: call.tool ? call.input : call } : { kind: "text", text: "done" };
};

const mock = await startMockAnthropic({ decideFn });
const oc = await import("../../src/server/opencode.mjs");
let sb;
try {
  sb = await startSandbox({
    binary: await ensureBinary({ log: (m) => console.log(`[binary] ${m}`) }),
    config: { provider: { anthropic: { options: { baseURL: `${mock.url}/v1`, apiKey: "mock" } } } },
    env: { ANTHROPIC_API_KEY: "mock" },
  });
  process.env.MANTA_OPENCODE_PASSWORD = sb.password;
  oc._setApiBase(sb.url);
  const cwd = sb.projectDir;
  const put = async (rel, text) => {
    await mkdir(join(cwd, rel, ".."), { recursive: true });
    await writeFile(join(cwd, rel), text);
  };
  await put("AGENTS.md", "ROOT-NOTE-MARK\n");
  await put("area/AGENTS.md", "AREA-NOTE-MARK\n");
  await put("area/file.txt", "area file\n");
  await put("area/sub/AGENTS.md", "SUB-NOTE-MARK\n");
  await put("area/sub/file.txt", "sub file\n");
  await put("other/AGENTS.md", "OTHER-NOTE-MARK\n");
  await put("other/file.txt", "other file\n");
  await put("plain/file.txt", "a directory with no notes\n");

  const api = async (method, path, body) => {
    const res = await fetch(sb.url + path, { method, headers: { authorization: sb.auth, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    if (!res.ok) throw new Error(`${method} ${path} → ${res.status} ${text.slice(0, 200)}`);
    return text ? JSON.parse(text) : undefined;
  };
  const model = { providerID: "anthropic", modelID: "claude-haiku-4-5" };
  const where = (body, mark) => {
    const sys = JSON.stringify(body.system ?? "");
    const msgs = JSON.stringify(body.messages ?? []);
    return { system: sys.includes(mark), messages: msgs.includes(mark) };
  };
  const seen = (body) => ["ROOT", "AREA", "SUB", "OTHER"].filter((m) => JSON.stringify(body).includes(`${m}-NOTE-MARK`));

  async function turn(script) {
    SCRIPT = script;
    const before = mock.requests.length;
    const sess = await oc.createSession({ directory: cwd, agent: "build", model, title: "nested-agents probe" });
    await api("POST", `/api/session/${sess.id}/prompt`, { text: "go" });
    await Promise.race([api("POST", `/api/experimental/session/${sess.id}/wait`), new Promise((_, rej) => setTimeout(() => rej(new Error("turn timed out")), 90_000))]);
    return mock.requests.slice(before).map((r) => r.body);
  }

  // 1. a session that reads only inside `area/`, then a second file in `area/`, then `other/`
  const bodies = await turn([{ path: join(cwd, "area/file.txt") }, { path: join(cwd, "area/file.txt") }, { path: join(cwd, "other/file.txt") }]);
  console.log(`  [info] requests: ${bodies.length}; notes present in each: ${JSON.stringify(bodies.map(seen))}`);
  check("the root AGENTS.md is in the first request", seen(bodies[0]).includes("ROOT"), JSON.stringify(seen(bodies[0])));
  check("a nested AGENTS.md is NOT in the first request (nothing read yet)", !["AREA", "SUB", "OTHER"].some((m) => seen(bodies[0]).includes(m)), JSON.stringify(seen(bodies[0])));
  check("after reading area/file.txt, area/AGENTS.md is in the next request", seen(bodies[1]).includes("AREA"), JSON.stringify(seen(bodies[1])));
  check("…and other/AGENTS.md is still absent (not read yet)", !seen(bodies[1]).includes("OTHER") && !seen(bodies[2]).includes("OTHER"), JSON.stringify(bodies.map(seen)));
  check("after reading other/file.txt, other/AGENTS.md is in the last request", seen(bodies.at(-1)).includes("OTHER"), JSON.stringify(seen(bodies.at(-1))));
  const loads = JSON.stringify(bodies.at(-1)).split("AREA-NOTE-MARK").length - 1;
  console.log(`  [info] AREA-NOTE-MARK occurrences in the last request: ${loads}`);
  check("a second read in the same directory does not load the note again", loads === 1, `occurrences: ${loads}`);
  const w = where(bodies[1], "AREA-NOTE-MARK");
  console.log(`  [info] where the nested note lands: ${JSON.stringify(w)}`);
  check("the nested note arrives as a message, not in the system block (the cached prefix is untouched)", w.messages && !w.system, JSON.stringify(w));
  const sysFirst = JSON.stringify(bodies[0].system ?? "");
  const sysLast = JSON.stringify(bodies.at(-1).system ?? "");
  check("the system block is identical across the requests (cache-friendly)", sysFirst === sysLast, "system differs");

  // 2. a deeper directory: which notes load for area/sub/file.txt?
  const deep = await turn([{ path: join(cwd, "area/sub/file.txt") }]);
  console.log(`  [info] reading area/sub/file.txt loads: ${JSON.stringify(seen(deep.at(-1)))}`);
  check("reading area/sub/file.txt loads area/sub/AGENTS.md", seen(deep.at(-1)).includes("SUB"), JSON.stringify(seen(deep.at(-1))));

  // 2b. which other tools trigger a load? (what an agent that never uses `read` would miss)
  await put("viabash/AGENTS.md", "VIABASH-NOTE-MARK\n");
  await put("viabash/file.txt", "x\n");
  await put("viaedit/AGENTS.md", "VIAEDIT-NOTE-MARK\n");
  await put("viaedit/file.txt", "to edit\n");
  await put("viawrite/AGENTS.md", "VIAWRITE-NOTE-MARK\n");
  const tool = async (script, mark) => {
    const b = await turn(script);
    return JSON.stringify(b.at(-1)).includes(mark);
  };
  const viaBash = await tool([{ tool: "bash", input: { command: `cat ${join(cwd, "viabash/file.txt")}`, description: "probe" } }], "VIABASH-NOTE-MARK");
  const viaEdit = await tool([{ tool: "edit", input: { path: join(cwd, "viaedit/file.txt"), oldString: "to edit", newString: "edited" } }], "VIAEDIT-NOTE-MARK");
  const viaWrite = await tool([{ tool: "write", input: { path: join(cwd, "viawrite/new.txt"), content: "hi\n" } }], "VIAWRITE-NOTE-MARK");
  console.log(`  [info] note loaded after: bash cat → ${viaBash}; edit (no prior read) → ${viaEdit}; write of a new file → ${viaWrite}`);

  // 3. a directory with no note adds nothing; a fresh session starts clean again
  const plain = await turn([{ path: join(cwd, "plain/file.txt") }]);
  check("a directory without a note loads no nested note", !["AREA", "SUB", "OTHER"].some((m) => seen(plain.at(-1)).includes(m)), JSON.stringify(seen(plain.at(-1))));
} finally {
  await mock.close();
  await sb?.stop();
}
const failed = results.filter((r) => !r.ok);
console.log(failed.length ? `\n${failed.length} FAILED` : `\nall ${results.length} checks passed`);
process.exit(failed.length ? 1 : 0);
