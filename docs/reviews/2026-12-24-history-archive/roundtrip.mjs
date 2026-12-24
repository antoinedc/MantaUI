// #93: does a conversation survive OpenCode's own export -> delete -> import? Synthetic data, sandboxed OpenCode (own HOME, own port), scripted model.
// Usage, from the checkout: OC_BIN=<opencode 2.6.7 binary> node docs/reviews/2026-12-24-history-archive/roundtrip.mjs
import { spawn } from "node:child_process";
import { readFileSync, writeFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import zlib from "node:zlib";
import { startSandbox } from "../../../scripts/opencode-v2/sandbox.mjs";
import { mergeV2Config } from "../../../src/server/upgradeV2Prepare.mjs";

const PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEklEQVR4nGP4z8CAFWEXHbQSACj/P8Fu7N9hAAAAAElFTkSuQmCC";
const PORT = "7391", MOCK = `http://127.0.0.1:${PORT}`, sleep = (ms) => new Promise((r) => setTimeout(r, ms));
writeFileSync("/tmp/bench-src.txt", readFileSync("src/server/agents.mjs").subarray(0, 200000));
const mock = spawn("node", ["docs/reviews/2026-12-22-server-load/mock-model.mjs"], { env: { ...process.env, PORT, WARM: "6", WARM_KB: "12" }, stdio: "ignore" });
process.on("exit", () => mock.kill());
const config = { ...JSON.parse(mergeV2Config("").text), provider: { anthropic: { options: { baseURL: `${MOCK}/v1`, apiKey: "mock" } } }, permission: { "*": "allow" } };
delete config.instructions;
const sb = await startSandbox({ binary: process.env.OC_BIN, config, env: { ANTHROPIC_API_KEY: "mock" } });
const oc = async (m, p, b) => { const r = await fetch(sb.url + p, { method: m, headers: { authorization: sb.auth, "content-type": "application/json" }, body: b && JSON.stringify(b) }); const t = await r.text(); if (!r.ok) throw Error(`${m} ${p} ${r.status} ${t.slice(0, 400)}`); return t ? JSON.parse(t) : null; };
try {
  await fetch(`${MOCK}/go`); await fetch(`${MOCK}/stop`);
  const mk = async (extra) => (await oc("POST", "/api/session", { model: { providerID: "anthropic", id: "claude-haiku-4-5" }, ...extra })).data.id;
  const root = await mk({ location: { directory: sb.projectDir }, title: "root" }), child = await mk({ parentID: root, title: "child" });
  for (const [s, n] of [[root, "a"], [child, "b"]]) await oc("POST", `/api/session/${s}/prompt`, { text: `BENCH-${n} Do the scripted steps.`, files: [{ uri: PNG, name: "dot.png" }] });
  for (let i = 0; i < 60; i++) { await sleep(1000); const a = (await oc("GET", "/api/session/active")).data; if (i > 5 && !Object.keys(a).length) break; }
  const dbPath = readdirSync(sb.root, { recursive: true }).map(String).find((f) => /opencode[^/]*\.db$/.test(f));
  const db = new DatabaseSync(join(sb.root, dbPath), { readOnly: true });
  const tables = db.prepare("select name from sqlite_master where type='table'").all().map((r) => r.name);
  const snap = (s) => { const o = {}; for (const t of tables) { const c = db.prepare(`pragma table_info("${t}")`).all().map((r) => r.name), k = t === "session_v2" ? "id" : t.startsWith("event") ? "aggregate_id" : c.includes("session_id") ? "session_id" : null; if (!k) continue; const r = db.prepare(`select * from "${t}" where ${k}=?${c.includes("seq") ? " order by seq" : ""}`).all(s); if (r.length) o[t] = r; } return o; };
  const before = [snap(root), snap(child)];
  console.log("rows before", before.map((b) => Object.fromEntries(Object.entries(b).map(([k, v]) => [k, v.length]))));
  const ex = []; for (const s of [root, child]) ex.push((await oc("GET", `/api/experimental/session/${s}/export`)).data);
  const raw = before[0].session_message.map((m) => m.data).join("\n"); console.log("root message bytes", raw.length, "zstd", zlib.zstdCompressSync(raw).length, "(repeated sample text: NOT a ratio to plan with)");
  await oc("DELETE", `/api/session/${child}`); await oc("DELETE", `/api/session/${root}`);
  console.log("rows after delete", [snap(root), snap(child)]);
  for (const e of ex) { const r = await oc("POST", "/api/experimental/session/import", { info: e.info, messages: e.messages, location: e.info.location }).catch((x) => ({ error: x.message })); console.log("import", r.error ?? `same id: ${r.data.id === e.info.id}`); }
  [root, child].forEach((s, i) => { const a = before[i], b = snap(s);
    for (const t of new Set([...Object.keys(a), ...Object.keys(b)])) { const x = a[t] ?? [], y = b[t] ?? [], cols = new Map(); for (let k = 0; k < Math.min(x.length, y.length); k++) for (const c of Object.keys(x[k])) if (x[k][c] !== y[k][c]) cols.set(c, [...(cols.get(c) ?? []), [String(x[k][c]).slice(0, 260), String(y[k][c]).slice(0, 260)]]);
      console.log(`${i ? "child" : "root"} ${t}: ${x.length} -> ${y.length}`, cols.size ? "" : "identical where both exist"); for (const [c, v] of cols) console.log(`   ${c} differs in ${v.length} rows, e.g.`, v[0]); } });
  console.log("image blobs", db.prepare("select hash, bytes from blob").all().length, "first message carries its picture:", snap(root).session_message[0]?.data.includes("iVBORw0KGgo") || snap(root).blob_ref?.length > 0 || snap(root).blob_ref_v2?.length > 0);
  const n0 = snap(root).session_message?.length;
  await oc("POST", `/api/session/${root}/prompt`, { text: "Continue please." }); await sleep(6000);
  console.log("prompt after import: messages", n0, "->", snap(root).session_message?.length, "types", snap(root).session_message?.slice(n0).map((m) => m.type).join());
  db.close();
} finally { await sb.stop(); mock.kill(); }
process.exit(0);
