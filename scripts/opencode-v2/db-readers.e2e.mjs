#!/usr/bin/env node
// Manta reads OpenCode's history file directly (search, the usage ledger, the transcript index). OpenCode 2.6.7 by default writes each
// assistant part to a new `session_part` table and leaves `session_message.data.content` empty; Manta turns that off in the config it merges
// (`experimental.part_rows: false`, src/server/upgradeV2Prepare.mjs). On the REAL pinned OpenCode V2 binary, scripted model, no API spend:
// with Manta's config the real readers find a turn's tool call, its reply and its token counts; without it the reply is not where they look.
//
//   node scripts/opencode-v2/db-readers.e2e.mjs
//
// SAFETY: sandbox only (sandbox.mjs: own port, random password, own HOME/XDG). The live opencode and its history are never touched.

import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ensureBinary } from "./fetch-binary.mjs";
import { startSandbox } from "./sandbox.mjs";
import { sandboxApi } from "./sandbox-turn.mjs";
import { startMockAnthropic } from "./mock-anthropic.mjs";

const results = [];
const check = (name, ok, detail = "") => {
  results.push(!!ok);
  console.log(`${ok ? "  ok " : "FAIL "} ${name}${!ok && detail ? `\n       ${String(detail).slice(0, 900)}` : ""}`);
};

const decideFn = (body) => {
  const done = body.messages.some((m) => Array.isArray(m.content) && m.content.some((c) => c.type === "tool_result"));
  return done ? { kind: "text", text: "REPLY-MARK" } : { kind: "tool", name: "shell", input: { command: "echo TOOL-MARK" } };
};

async function turnOn(extraConfig) {
  const mock = await startMockAnthropic({ decideFn });
  const sb = await startSandbox({
    binary: await ensureBinary({ log: (m) => console.log(`[binary] ${m}`) }),
    config: { ...extraConfig, provider: { anthropic: { options: { baseURL: `${mock.url}/v1`, apiKey: "mock" } } }, permission: { shell: "allow" } },
    env: { ANTHROPIC_API_KEY: "mock" },
  });
  const api = sandboxApi(sb);
  const sid = (await api("POST", "/api/session", { location: { directory: sb.projectDir }, model: { providerID: "anthropic", id: "claude-haiku-4-5" } })).data.id;
  await api("POST", `/api/session/${sid}/prompt`, { text: "go" });
  await api("POST", `/api/experimental/session/${sid}/wait`);
  return { sid, sb, stop: async () => { await sb.stop(); await mock.close(); }, file: join(sb.root, "xdg", "data", "opencode", "opencode.db") };
}

const { mergeV2Config } = await import("../../src/server/upgradeV2Prepare.mjs");
const manta = JSON.parse(mergeV2Config("").text);
delete manta.instructions;

let run = await turnOn({ experimental: manta.experimental });
try {
  process.env.MANTA_OPENCODE_DB = run.file;
  const { getDb, PART_SQL, _resetDbHandle } = await import("../../src/server/opencodeDb.mjs");
  const { fetchLedgerRows } = await import("../../src/server/modelLedger.mjs");
  const db = await getDb();
  check("Manta's readers open the 2.6.7 history file", !!db);
  const parts = db.prepare(`SELECT role, data FROM ${PART_SQL} p WHERE p.session_id = ?`).all(run.sid).map((r) => JSON.parse(String(r.data)));
  check("the reply is in the transcript index", parts.some((p) => p.type === "text" && p.text === "REPLY-MARK"), JSON.stringify(parts));
  check("the tool call and its output are too", parts.some((p) => p.type === "tool" && p.tool === "shell" && String(p.state.output).includes("TOOL-MARK")), JSON.stringify(parts));
  const rows = (await fetchLedgerRows(db, 0)).filter((r) => JSON.stringify(r).includes(run.sid));
  check("the usage ledger counts the turn's two model steps", rows.length === 2, JSON.stringify(rows).slice(0, 700));
  _resetDbHandle();
} finally {
  await run.stop();
}

run = await turnOn({});
try {
  const db = new DatabaseSync(run.file, { readOnly: true });
  const inline = db.prepare("SELECT COUNT(*) AS n FROM session_message WHERE session_id = ? AND type = 'assistant' AND instr(data, 'REPLY-MARK') > 0").get(run.sid).n;
  const split = db.prepare("SELECT COUNT(*) AS n FROM session_part WHERE session_id = ? AND instr(data, 'REPLY-MARK') > 0").get(run.sid).n;
  check("control: without the setting 2.6.7 writes the reply to session_part only", inline === 0 && split === 1, `inline ${inline}, session_part ${split}`);
  db.close();
} finally {
  await run.stop();
}
console.log(`\n${results.filter(Boolean).length}/${results.length} checks passed`);
process.exit(results.every(Boolean) ? 0 : 1);
