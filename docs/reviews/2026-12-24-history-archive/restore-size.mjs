// #93: how long does OpenCode take to take back a conversation of N messages, and does it answer others meanwhile? Synthetic text, sandboxed OpenCode.
// Usage, from the checkout: OC_BIN=<opencode 2.6.7 binary> node docs/reviews/2026-12-24-history-archive/restore-size.mjs
import { startSandbox } from "../../../scripts/opencode-v2/sandbox.mjs";
import { randomBytes, randomUUID } from "node:crypto";
const sb = await startSandbox({ binary: process.env.OC_BIN, config: { experimental: { part_rows: false } } });
const oc = async (m, p, b) => { const r = await fetch(sb.url + p, { method: m, headers: { authorization: sb.auth, "content-type": "application/json" }, body: b && (typeof b === "string" ? b : JSON.stringify(b)) }); const t = await r.text(); if (!r.ok) throw Error(`${m} ${p} ${r.status} ${t.slice(0, 300)}`); return t ? JSON.parse(t) : null; };
const pool = randomBytes(3e6).toString("base64");
let worst = 0, on = true; const probe = (async () => { while (on) { const t = performance.now(); await oc("GET", "/api/session/active").catch(() => {}); worst = Math.max(worst, performance.now() - t); await new Promise((r) => setTimeout(r, 20)); } })();
const timed = async (f) => { worst = 0; const t = performance.now(); let e; try { await f(); } catch (x) { e = x.message; } const ms = Math.round(performance.now() - t); await new Promise((r) => setTimeout(r, 100)); return e ? { ms, error: e } : { ms, othersWaitedUpToMs: Math.round(worst) }; };
try {
  const seed = (await oc("POST", "/api/session", { location: { directory: sb.projectDir } })).data;
  for (const n of [100, 1000, 5000, 23000]) {
    const id = `ses_${randomUUID().replaceAll("-", "")}`, now = Date.now();
    const messages = Array.from({ length: n }, (_, i) => { const o = (Math.random() * (pool.length - 12000)) | 0; return { id: `msg_${String(i).padStart(8, "0")}${randomUUID().slice(0, 8)}`, type: "user", text: pool.slice(o, o + 11800), time: { created: now + i } }; });
    const body = JSON.stringify({ info: { ...seed, id }, messages, location: seed.location });
    const imp = await timed(() => oc("POST", "/api/experimental/session/import", body));
    const del = imp.error ? null : await timed(() => oc("DELETE", `/api/session/${id}`));
    console.log(JSON.stringify({ messages: n, bodyMB: Math.round(body.length / 1e6), restore: imp, remove: del }));
  }
} finally { on = false; await probe; await sb.stop(); }
process.exit(0);
