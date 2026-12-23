#!/usr/bin/env node
// A Manta task's reply must reach its chat ONCE, by the box's own delivery. OpenCode 2.6.7 posts every child session's reply into its parent
// and wakes it (2.0.30 did that only for its own `subagent` tool), so createSession marks Manta's children quiet (src/server/opencode.mjs),
// and quietChildSession marks the ones made before the upgrade. On the REAL pinned OpenCode V2 binary, scripted model, no API spend.
//
//   node scripts/opencode-v2/child-report.e2e.mjs
//
// SAFETY: sandbox only (sandbox.mjs: own port, random password, own HOME/XDG). The live opencode (:4096) is never contacted.

import { ensureBinary } from "./fetch-binary.mjs";
import { startSandbox } from "./sandbox.mjs";
import { startMockAnthropic } from "./mock-anthropic.mjs";

const results = [];
const check = (name, ok, detail = "") => {
  results.push(!!ok);
  console.log(`${ok ? "  ok " : "FAIL "} ${name}${!ok && detail ? `\n       ${String(detail).slice(0, 700)}` : ""}`);
};

const mock = await startMockAnthropic({ decideFn: () => ({ kind: "text", text: "CHILD-REPLY" }) });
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
  const api = async (method, path, body) => {
    const res = await fetch(sb.url + path, { method, headers: { authorization: sb.auth, "content-type": "application/json" }, body: body && JSON.stringify(body) });
    const text = await res.text();
    if (!res.ok) throw new Error(`${method} ${path} → ${res.status} ${text.slice(0, 200)}`);
    return text ? JSON.parse(text) : undefined;
  };
  const model = { providerID: "anthropic", modelID: "claude-haiku-4-5" };
  const turn = async (id) => {
    await api("POST", `/api/session/${id}/prompt`, { text: "go" });
    await api("POST", `/api/experimental/session/${id}/wait`);
  };
  /** What opencode put into `parent` about a child, after giving it time to. */
  const reports = async (parent) => {
    await new Promise((r) => setTimeout(r, 3000));
    return (await oc.listRawTimeline(parent, { type: "synthetic" })).filter((r) => r.metadata?.source === "subagent");
  };
  const root = () => oc.createSession({ directory: sb.projectDir, title: "chat", model });
  const unmarked = async (parentID) => (await api("POST", "/api/session", { parentID, location: { directory: sb.projectDir }, model: { providerID: "anthropic", id: model.modelID } })).data.id;

  // the control: what OpenCode does with a child nobody marked
  const p0 = (await root()).id;
  await turn(await unmarked(p0));
  check("control: an unmarked child's reply is posted into its parent by opencode itself", (await reports(p0)).length === 1);

  const p1 = (await root()).id;
  const task = (await oc.createSession({ directory: sb.projectDir, title: "task", model, parentID: p1 })).id;
  await turn(task);
  await turn(task);
  const got = await reports(p1);
  check("a Manta child's replies (two turns) post nothing into its chat", got.length === 0, JSON.stringify(got));

  const p2 = (await root()).id;
  const old = await unmarked(p2);
  check("a child made before the upgrade is marked", (await oc.quietChildSession(old)) === "marked");
  await turn(old);
  check("and then posts nothing into its chat", (await reports(p2)).length === 0);

  // a subagent below a Manta child inherits the child's metadata but not its mark: it still reports to the child
  const inner = await unmarked(task);
  await turn(inner);
  check("a child under a Manta child still reports to it", (await reports(task)).length === 1);
} finally {
  await sb?.stop().catch(() => {});
  await mock.close().catch(() => {});
}
console.log(`\n${results.filter(Boolean).length}/${results.length} checks passed`);
process.exit(results.every(Boolean) ? 0 : 1);
