// Scripted Anthropic for the load test. On the test VM /etc/hosts points api.anthropic.com here (port 443, own certificate), so every engine sends exactly what it would
// send for real, through our Claude add-on, and nothing can reach Anthropic. Per conversation (BENCH-<id> in its first prompt): WARM quick steps with a 12 KB tool output each,
// then after /go LOAD steps (TOKENS tokens at RATE/s, then a 10 s command) until /stop. Every tenth token carries @<ms>@, to measure how old text is when a client gets it.
import { createServer } from "node:http"; import { createServer as tls } from "node:https"; import { readFileSync, writeFileSync } from "node:fs";
const E = process.env, WARM = +(E.WARM ?? 40), TOKENS = +(E.TOKENS ?? 600), RATE = +(E.RATE ?? 60), SLEEP = +(E.SLEEP ?? 10), KB = +(E.WARM_KB ?? 12), CTX = +(E.CTX ?? 30000); let go = false, stop = false, rec = 0;
const S = new Map(), log = [], sleep = (ms) => new Promise((r) => setTimeout(r, ms)), W = "the server reads each record and writes a summary line so that a later step can compare both values before it returns ".split(" ");
const handler = async (q, r) => {
  const t0 = Date.now(), ch = []; for await (const c of q) ch.push(c); const raw = Buffer.concat(ch), path = q.url.split("?")[0], j = (o, s = 200) => { r.writeHead(s, { "content-type": "application/json" }); r.end(JSON.stringify(o)); };
  if (path === "/go") { go = true; return j({}); } if (path === "/stop") { stop = true; return j({}); } if (path === "/stats") return j({ sessions: [...S].map(([id, s]) => ({ id, ...s })), log });
  if (!path.endsWith("/messages")) return j({ type: "error", error: { type: "not_found_error", message: path } }, 404);
  const text = raw.toString(), b = JSON.parse(text), id = /BENCH-(\w+)/.exec(text)?.[1] ?? "none", tool = (b.tools ?? []).find((t) => /^(mcp_)?(shell|bash)$/i.test(t.name)), main = tool && id !== "none";
  if (E.RECORD) writeFileSync(`${E.RECORD}/${String(rec++).padStart(3, "0")}.json`, JSON.stringify({ url: q.url, headers: q.headers, body: b }));
  const s = S.get(id) ?? { step: 0, lastEnd: 0, cmdMs: 0, first: t0 }; if (main) S.set(id, s); s.at = t0; let n = 0, cmd = "", kind = "text", load = false;
  if (main) {
    s.step++; if (s.lastEnd) log.push({ id, step: s.step, load: s.load === true, gap: t0 - s.lastEnd - s.cmdMs, bytes: raw.length, at: t0 });
    if (s.step <= WARM) { kind = "tool"; n = 20; cmd = `head -c ${KB * 1024} /tmp/bench-src.txt`; s.cmdMs = 0; s.load = false; }
    else { while (!go) await sleep(100); if (!s.load && E.JITTER) await sleep(Math.random() * +E.JITTER); if (!stop) { kind = "tool"; n = TOKENS; load = s.load = true; s.cmdMs = SLEEP * 1000; cmd = `echo step ${s.step} >> bench-notes.txt; sleep ${SLEEP}; git status --short | head -5; head -c 3000 /tmp/bench-src.txt`; } }
  }
  const w = (t, d) => r.write(`event: ${t}\ndata: ${JSON.stringify({ type: t, ...d })}\n\n`), rid = `x${t0}${Math.random().toString(36).slice(2, 8)}`;
  if (!b.stream) return j({ id: rid, type: "message", role: "assistant", model: b.model, content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", usage: { input_tokens: 10, output_tokens: 1 } });
  r.writeHead(200, { "content-type": "text/event-stream" });
  w("message_start", { message: { id: rid, type: "message", role: "assistant", model: b.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 20, cache_read_input_tokens: CTX, cache_creation_input_tokens: 100, output_tokens: 1 } } }); w("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
  const d = (t) => w("content_block_delta", { index: 0, delta: { type: "text_delta", text: t } }), st = Date.now();
  for (let i = 0; i < n; i++) { d((load && i % 10 === 0 ? `@${Date.now()}@ ` : "") + W[i % W.length] + " "); if (load) { const due = st + (i + 1) * 1000 / RATE - Date.now(); if (due > 4) await sleep(due); if (r.destroyed) return; } }
  if (!n) d("ok"); w("content_block_stop", { index: 0 });
  if (kind === "tool") { const input = { command: cmd, ...(tool.input_schema?.properties?.description ? { description: "bench step" } : {}) }; w("content_block_start", { index: 1, content_block: { type: "tool_use", id: "toolu_" + rid, name: tool.name, input: {} } }); w("content_block_delta", { index: 1, delta: { type: "input_json_delta", partial_json: JSON.stringify(input) } }); w("content_block_stop", { index: 1 }); }
  w("message_delta", { delta: { stop_reason: kind === "tool" ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: n || 1 } }); w("message_stop", {}); r.end(); if (main) s.lastEnd = Date.now();
};
createServer(handler).listen(+(E.PORT ?? 7001), "127.0.0.1"); if (E.TLS) tls({ key: readFileSync(`${E.TLS}/key.pem`), cert: readFileSync(`${E.TLS}/cert.pem`) }, handler).listen(443, "127.0.0.1"); console.log("mock up");
