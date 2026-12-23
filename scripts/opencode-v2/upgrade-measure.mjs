#!/usr/bin/env node
// Upgrade and rollback of OpenCode on a synthetic history file, on a throwaway VM only (it writes tens of GB):
//
//   node scripts/opencode-v2/upgrade-measure.mjs <old version> [size GB] [work dir]
//
// The old binary writes a few real conversations (text, a tool call, inline images), which are then copied until the file is <size> GB with
// about a quarter of it images. The pinned binary opens it (timed, disk sampled), reads an old conversation, continues it and starts a new one.
// Then the old binary is started again on the same file, with no backup, after the one thing self-update.sh does to it (compactionRecent.mjs):
// what it can read and write, a chat the new version compacted included, is printed. Config: the one Manta merges.

import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ensureBinary } from "./fetch-binary.mjs";
import { OPENCODE_V2_VERSION } from "./version.mjs";
import { basicAuthHeader, freePort, sandboxEnv, spawnServe } from "./sandbox.mjs";
import { startMockAnthropic } from "./mock-anthropic.mjs";
import { writeMantaConfig } from "./e2e-check.mjs";
import { fillCompactionRecent } from "../../src/server/compactionRecent.mjs";

const [OLD, sizeArg = "15.5", root = "/var/tmp/upgrade-measure"] = process.argv.slice(2);
const TARGET = Number(sizeArg) * 1024 ** 3;
const results = [];
const check = (name, ok, detail = "") => {
  results.push(!!ok);
  console.log(`${ok ? "  ok " : "FAIL "} ${name}${!ok && detail ? `\n       ${String(detail).slice(0, 900)}` : ""}`);
};
const gb = (n) => (n / 1024 ** 3).toFixed(2) + " GB";
const du = (dir) => {
  let n = 0;
  for (const e of existsSync(dir) ? readdirSync(dir, { withFileTypes: true }) : []) {
    const p = join(dir, e.name);
    try {
      n += e.isDirectory() ? du(p) : statSync(p).blocks * 512;
    } catch {
      /* a file that went away between the listing and the stat */
    }
  }
  return n;
};

rmSync(root, { recursive: true, force: true });
const password = randomBytes(16).toString("hex");
const env = sandboxEnv(root, { password, extra: { ANTHROPIC_API_KEY: "mock" } });
for (const d of [env.HOME, join(env.XDG_CONFIG_HOME, "opencode"), env.XDG_DATA_HOME, env.XDG_CACHE_HOME, env.XDG_STATE_HOME, join(root, "project")]) mkdirSync(d, { recursive: true });
const decideFn = (body) => {
  const last = body.messages.at(-1);
  const text = JSON.stringify(last?.content ?? "");
  // OpenCode asks for a compaction summary with its section headings
  if (text.includes("## Next Move")) return { kind: "text", text: "## Objective\n- COMPACTED-MARK\n\n## Next Move\n1. continue" };
  if (text.includes("RUNTOOL") && !text.includes("tool_result")) return { kind: "tool", name: "shell", input: { command: "echo tool-ran" } };
  return { kind: "text", text: "reply " + "lorem ipsum dolor sit amet ".repeat(20) };
};
const mock = await startMockAnthropic({ decideFn });
writeMantaConfig(env, mock.url);
const data = join(env.XDG_DATA_HOME, "opencode");
const file = join(data, "opencode.db");

async function serve(version) {
  const bin = await ensureBinary({ version });
  const port = await freePort();
  const t0 = Date.now();
  const child = spawnServe(bin, port, { cwd: join(root, "project"), env, logFile: join(root, `serve-${version}.log`) });
  const api = async (method, path, body) => {
    const r = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { authorization: basicAuthHeader(password), "content-type": "application/json" }, body: body && JSON.stringify(body) });
    const text = await r.text();
    if (!r.ok) throw new Error(`${method} ${path} → ${r.status} ${text.slice(0, 300)}`);
    return text ? JSON.parse(text) : undefined;
  };
  let peak = du(data);
  const sampler = setInterval(() => (peak = Math.max(peak, du(data))), 200);
  for (;;) {
    if (child.exitCode !== null) throw new Error(`opencode ${version} exited ${child.exitCode}`);
    try {
      await api("GET", "/api/plugin");
      await api("GET", "/api/session?limit=5");
      break;
    } catch {
      await new Promise((r) => setTimeout(r, 100));
    }
    if (Date.now() - t0 > 3_600_000) throw new Error("not ready after an hour");
  }
  const readyMs = Date.now() - t0;
  return {
    api,
    readyMs,
    peak: () => Math.max(peak, du(data)),
    stop: async () => {
      clearInterval(sampler);
      const gone = new Promise((r) => child.once("exit", r));
      process.kill(-child.pid, "SIGTERM");
      await gone;
    },
  };
}
const png = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEklEQVR4nGP4z8CAFWEXHbQSACj/P8Fu7N9hAAAAAElFTkSuQmCC";
const turn = async (s, sid, text, files) => {
  await s.api("POST", `/api/session/${sid}/prompt`, { text, ...(files ? { files } : {}) });
  await s.api("POST", `/api/experimental/session/${sid}/wait`);
};
const newSession = async (s) => (await s.api("POST", "/api/session", { location: { directory: join(root, "project") }, model: { providerID: "anthropic", id: "claude-haiku-4-5" } })).data.id;
const messages = async (s, sid) => (await s.api("GET", `/api/session/${sid}/message?limit=50`)).data;
const readable = async (s, sid) => JSON.stringify(await messages(s, sid));

// ---- 1. the old version writes real rows ----
let s = await serve(OLD);
const seed = await newSession(s);
await turn(s, seed, "look at this RUNTOOL", [{ uri: png, name: "shot.png" }]);
await s.stop();

// ---- 2. copy them until the file is the size asked for, about a quarter of it inline images ----
const t = Date.now();
{
  const db = new DatabaseSync(file);
  const cols = (table) => db.prepare(`SELECT name FROM pragma_table_info('${table}')`).all().map((r) => r.name);
  const sCols = cols("session_v2");
  const mCols = cols("session_message");
  const rows = db.prepare("SELECT * FROM session_message WHERE session_id = ? ORDER BY seq").all(seed);
  const image = Buffer.from(randomBytes(180_000)).toString("base64"); // ~240 KB inline
  const filler = "the server reads each record and writes a summary line so that a later step can compare both values ".repeat(90); // ~9 KB
  const insS = db.prepare(`INSERT INTO session_v2 (${sCols.join(",")}) SELECT ${sCols.map((c) => (c === "id" ? "?" : c)).join(",")} FROM session_v2 WHERE id = ?`);
  const insM = db.prepare(`INSERT INTO session_message (${mCols.join(",")}) VALUES (${mCols.map(() => "?").join(",")})`);
  let n = 0;
  let written = 0;
  db.exec("BEGIN");
  while (written < TARGET) {
    const sid = `ses_synthetic${String(n).padStart(8, "0")}`;
    insS.run(sid, seed);
    for (let k = 0; k < 20; k++) {
      const row = rows[k % rows.length];
      const d = JSON.parse(String(row.data));
      d.padding = filler;
      // one message in eleven carries an image: 240 KB against ~9 KB of text each is about a quarter of the file
      if (k === 0 && n % 2 === 0 && Array.isArray(d.files) && d.files[0]) d.files[0].data = image;
      const text = JSON.stringify(d);
      written += text.length;
      insM.run(...mCols.map((c) => (c === "id" ? `msg_${sid.slice(4)}_${String(k).padStart(3, "0")}` : c === "session_id" ? sid : c === "seq" ? k : c === "data" ? text : row[c])));
    }
    if (++n % 500 === 0) db.exec("COMMIT; BEGIN");
  }
  db.exec("COMMIT");
  db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  const imageBytes = db.prepare("SELECT SUM(length(data)) AS n FROM session_message WHERE length(data) > 100000").get().n;
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all().map((r) => r.name);
  console.log(`[history] ${n} conversations, ${gb(statSync(file).size)} file, ${gb(imageBytes)} in image messages (${Math.round((imageBytes / statSync(file).size) * 100)}%), built in ${Math.round((Date.now() - t) / 1000)} s; tables: ${tables.join(" ")}`);
  db.close();
}
const sample = "ses_synthetic00000000";
s = await serve(OLD);
check(`${OLD} reads a synthetic conversation`, (await messages(s, sample)).length > 0);
console.log(`[old] ${OLD} ready in ${s.readyMs} ms on this file`);
await s.stop();
const before = du(data);

// ---- 3. the upgrade: the first start of the new version ----
s = await serve(OPENCODE_V2_VERSION);
console.log(`[upgrade] ${OPENCODE_V2_VERSION} ready after ${(s.readyMs / 1000).toFixed(1)} s; data folder ${gb(before)} → ${gb(du(data))}, peak ${gb(s.peak())} (extra ${gb(s.peak() - before)})`);
check("after the upgrade an old conversation is readable, image and all", (await readable(s, sample)).length > 100_000);
await turn(s, seed, "continue RUNTOOL");
check("an old conversation continues", (await readable(s, seed)).includes("reply lorem"));
const fresh = await newSession(s);
await turn(s, fresh, "hello from the new version");
check("a new conversation works", (await readable(s, fresh)).includes("reply lorem"));
const compacted = await newSession(s);
await turn(s, compacted, "hello before compaction");
await s.api("POST", `/api/session/${compacted}/compact`, {});
await s.api("POST", `/api/experimental/session/${compacted}/wait`);
for (let i = 0; i < 100 && !(await readable(s, compacted)).includes("COMPACTED-MARK"); i++) await new Promise((r) => setTimeout(r, 100));
await turn(s, compacted, "after compaction");
check("a conversation is compacted on the new version", (await readable(s, compacted)).includes("COMPACTED-MARK"), await readable(s, compacted));
await s.stop();
s = await serve(OPENCODE_V2_VERSION);
console.log(`[upgrade] second start ${(s.readyMs / 1000).toFixed(1)} s`);
await s.stop();

// ---- 4. rollback: the old binary on the migrated file, no backup ----
const attempt = async (name, fn) => {
  try {
    check(name, await fn());
  } catch (e) {
    check(name, false, e?.message ?? e);
  }
};
console.log(`[rollback] compaction records given a \`recent\`: ${fillCompactionRecent(file)}`);
try {
  s = await serve(OLD);
  console.log(`[rollback] ${OLD} ready after ${(s.readyMs / 1000).toFixed(1)} s`);
  await attempt(`rollback: ${OLD} reads what ${OPENCODE_V2_VERSION} wrote`, async () => (await readable(s, fresh)).includes("hello from the new version") && (await readable(s, fresh)).includes("reply lorem"));
  await attempt(`rollback: ${OLD} continues that conversation`, async () => {
    await turn(s, fresh, "back on the old version RUNTOOL");
    const all = await readable(s, fresh);
    return all.includes("back on the old version") && all.split("reply lorem").length >= 3;
  });
  await attempt(`rollback: ${OLD} opens and continues the compacted conversation`, async () => {
    await turn(s, compacted, "compacted, back on the old version");
    const all = await readable(s, compacted);
    return all.includes("COMPACTED-MARK") && all.includes("compacted, back on the old version") && all.split("reply lorem").length >= 2;
  });
  await attempt(`rollback: ${OLD} starts a new conversation`, async () => {
    const id = await newSession(s);
    await turn(s, id, "new on the old version");
    return (await readable(s, id)).includes("reply lorem");
  });
  await s.stop();
} catch (e) {
  check(`rollback: ${OLD} starts on the migrated file`, false, e?.message ?? e);
}
s = await serve(OPENCODE_V2_VERSION);
await attempt("upgraded again after the rollback", async () => {
  await turn(s, seed, "and again");
  return (await readable(s, seed)).includes("and again");
});
await attempt("the compacted conversation still opens after upgrading again", async () => (await readable(s, compacted)).includes("COMPACTED-MARK"));
await s.stop();
execFileSync("bash", ["-c", `grep -h -i -E "no such table|SqliteError|Failed query" ${root}/serve-*.log | cut -c1-300 | sort | uniq -c | head -10 || true`], { stdio: "inherit" });
await mock.close();
rmSync(root, { recursive: true, force: true });
console.log(`\n${results.filter(Boolean).length}/${results.length} checks passed`);
process.exit(results.every(Boolean) ? 0 : 1);
