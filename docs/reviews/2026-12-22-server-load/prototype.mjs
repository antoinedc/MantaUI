// node prototype.mjs <server checkout> [parts, e.g. 1234]: applies a ROUGH version of the proposed fixes to a THROWAWAY copy, to measure the gain and see which tests object. Not the build: @dev writes that.
import { existsSync, readFileSync, writeFileSync } from "node:fs"; if (!existsSync("/tmp/THROWAWAY_VM")) { console.error("refused: not a throwaway VM"); process.exit(2); }
const S = `${process.argv[2]}/src/server`, P = process.argv[3] ?? "1234", edit = (f, a, b) => { const t = readFileSync(`${S}/${f}`, "utf8"); if (!t.includes(a)) throw Error(`${f}: ${a}`); writeFileSync(`${S}/${f}`, t.replace(a, b)); };
// 1. the task list: every reader gets its own ARRAY of the shared, frozen records (re-parsed only when the file changed)
if (P.includes("1")) edit("delegate.mjs", "export async function loadJobs(path = STORE_PATH) {", "export async function loadJobs(path = STORE_PATH) {\n  return [...mergedSnapshot(path, false)];");
// 2. the task list sent to the apps: the progress file is read once, and the two big internal fields stay on the box
if (P.includes("2")) {
  edit("progress.mjs", "export async function readProgressRecord(sessionID, { load = loadRecords } = {}) {", 'const shared = createFileSnapshotCache();\nexport async function readProgressRecord(sessionID, { load = async () => shared.get(STORE_PATH, {}) } = {}) {');
  { const t = readFileSync(`${S}/progress.mjs`, "utf8"), i = t.indexOf("\nimport ") + 1; writeFileSync(`${S}/progress.mjs`, t.slice(0, i) + 'import { createFileSnapshotCache } from "./fileSnapshot.mjs";\n' + t.slice(i)); }
  edit("delegate.mjs", "  return { ...rest, modelUsed };\n}", "  const { permission: _perm, launch: _launch, ...wire } = rest;\n  return { ...wire, modelUsed };\n}");
}
// 3. "is this a handoff's successor?": one pass over the records per turn of the event loop instead of one per session asked
if (P.includes("3")) edit("handoff/engine.mjs", 'return Object.values(state.records).some((r) => r.successorId === sessionId && r.state === "starting");', 'if (!startingMemo) { startingMemo = new Set(); for (const r of Object.values(state.records)) if (r.state === "starting" && r.successorId) startingMemo.add(r.successorId); setImmediate(() => { startingMemo = null; }); }\n    return startingMemo.has(sessionId);'), edit("handoff/engine.mjs", "  function isSuccessor(sessionId) {", "  let startingMemo = null;\n  function isSuccessor(sessionId) {");
// 4. the one-line activity of a running task: the newest records only, not the whole conversation every 10 s
if (P.includes("4")) edit("delegate.mjs", "const messages = listMessages ? await listMessages(job.childSessionID) : [];\n          activity =", "const messages = listMessages ? await listMessages(job.childSessionID, { limit: 20 }) : [];\n          activity =");
console.log("prototype applied:", P);
