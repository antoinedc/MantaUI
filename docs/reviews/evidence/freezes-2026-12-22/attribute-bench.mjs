// One tracking pass per conversation on a COPY of the request store, nothing new to attribute (what almost every event costs today).
// usage: WT=<worktree> STORE=<copy of ~/.manta/requests/state.sqlite> node --no-warnings attribute-bench.mjs   (writes to the copy, never to a live store)
import { DatabaseSync } from "node:sqlite";
const { WT, STORE } = process.env;
if (!WT || !STORE || STORE.includes("/.manta/")) throw new Error("set WT and STORE (a copy, not the live store)");
process.env.MANTA_STATE_HOME = `${STORE}.home`;
let statements = 0; const prepare = DatabaseSync.prototype.prepare;
DatabaseSync.prototype.prepare = function (sql) { statements++; return prepare.call(this, sql); };
const { createRequestStore } = await import(`${WT}/src/server/requests/store.mjs`);
const { createRequestsEngine } = await import(`${WT}/src/server/requests/engine.mjs`);
const store = createRequestStore({ path: STORE }); store.available();
const engine = createRequestsEngine({ store, oc: { listMessagesSince: async () => ({ messages: [], records: [], hasMore: false }), getMessage: async () => null }, origins: {}, classifySession: async () => "led", resolveWriter: async () => null, generate: async () => { throw new Error("no model"); }, warn: () => {} });
const out = [];
for (const { sessionId } of store.sessions()) {
  const completed = store.completed(sessionId).length; if (!completed) continue;
  const event = { type: "session.step.ended", data: { sessionID: sessionId } };
  await engine.observeRaw(event); // first pass settles anything open; the second is the one measured
  statements = 0; const t = performance.now(); await engine.observeRaw(event);
  out.push({ session: sessionId.slice(-6), completed, ms: Math.round(performance.now() - t), statements });
}
engine.stop(); out.sort((a, b) => b.ms - a.ms); console.table(out.slice(0, 10)); console.log("conversations", out.length, "total ms", out.reduce((a, b) => a + b.ms, 0));
