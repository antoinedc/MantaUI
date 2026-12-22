// Scripted model for the engine benchmark: speaks Anthropic Messages and OpenAI Responses (SSE). One process, apart from the engine under test.
// Every session's first prompt carries BENCH-<id>. Per session: WARM quick steps (each a 12 KB tool output, to build a realistic history),
// then, once POST /go was called, LOAD steps (TOKENS tokens streamed at RATE tok/s, then a shell command), then it stops.
import { createServer } from "node:http";
const E = process.env, WARM = +(E.WARM ?? 40), TOKENS = +(E.TOKENS ?? 600), RATE = +(E.RATE ?? 60), SLEEP = +(E.SLEEP ?? 10), WARM_KB = +(E.WARM_KB ?? 12);
let go = false, stop = false; const S = new Map(), log = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const WORDS = "the server reads each record and writes a summary line so that a later step can compare both values before it returns ".split(" ");
createServer(async (req, res) => {
  const t0 = Date.now(), ch = []; for await (const c of req) ch.push(c);
  const raw = Buffer.concat(ch), path = req.url.split("?")[0], j = (o, s = 200) => { res.writeHead(s, { "content-type": "application/json" }); res.end(JSON.stringify(o)); };
  if (path === "/go") { go = true; return j({ ok: 1 }); }
  if (path === "/stop") { stop = true; return j({ ok: 1 }); }
  if (path === "/stats") return j({ sessions: [...S].map(([id, s]) => ({ id, ...s })), log });
  const anth = path.endsWith("/messages"), resp = path.endsWith("/responses");
  if (path.endsWith("/count_tokens")) return j({ input_tokens: 1000 });
  if (path.endsWith("/models")) return j({ data: [], models: [] });
  if (!anth && !resp) return j({ type: "error", error: { type: "not_found_error", message: path } }, 404);
  const text = raw.toString("utf8"); let b; try { b = JSON.parse(text); } catch { return j({ error: "bad json " + req.headers["content-encoding"] }, 400); }
  const id = /BENCH-(\w+)/.exec(text)?.[1] ?? "none";
  const tools = b.tools ?? [], tname = (t) => t.name ?? t.function?.name, tool = tools.find((t) => /^(shell|bash|exec_command|shell_command)$/i.test(tname(t) ?? ""));
  const main = tool && id !== "none";
  const s = S.get(id) ?? { step: 0, lastEnd: 0, cmdMs: 0, done: false }; if (main) S.set(id, s);
  let kind = "text", cmd = "", n = 0;
  if (main) {
    s.step++;
    if (s.lastEnd) log.push({ id, step: s.step, load: s.load === true, gap: t0 - s.lastEnd - s.cmdMs, bytes: raw.length, at: t0 });
    if (s.step <= WARM) { kind = "tool"; n = 20; cmd = `head -c ${WARM_KB * 1024} /tmp/bench-src.txt`; s.cmdMs = 0; s.load = false; }
    else { while (!go) await sleep(100); if (stop) s.done = true; else { kind = "tool"; n = TOKENS; s.load = true; s.cmdMs = SLEEP * 1000; cmd = `echo step ${s.step} >> bench-notes.txt; sleep ${SLEEP}; git status --short | head -5; head -c 3000 /tmp/bench-src.txt`; } }
  }
  const w = (ev, d) => res.write(`event: ${ev}\ndata: ${JSON.stringify(d)}\n\n`), rid = `x${log.length}_${Math.random().toString(36).slice(2)}`;
  if (anth && !b.stream) return j({ id: rid, type: "message", role: "assistant", model: b.model, content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", usage: { input_tokens: 10, output_tokens: 1 } });
  res.writeHead(200, { "content-type": "text/event-stream" });
  const props = tool?.input_schema?.properties ?? tool?.parameters?.properties ?? {};
  const input = props.cmd ? { cmd, yield_time_ms: 30000 } : { command: props.command?.type === "array" ? ["bash", "-lc", cmd] : cmd, ...(props.description ? { description: "bench step" } : {}) };
  const deltas = async (f) => { const start = Date.now(); for (let i = 0; i < n; i++) { f(WORDS[i % WORDS.length] + " "); if (kind === "tool" && s.load) { const due = start + (i + 1) * 1000 / RATE - Date.now(); if (due > 4) await sleep(due); } } };
  if (anth) {
    w("message_start", { type: "message_start", message: { id: rid, type: "message", role: "assistant", model: b.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 20, cache_read_input_tokens: 30000, cache_creation_input_tokens: 100, output_tokens: 1 } } });
    w("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
    const d = (t) => w("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: t } });
    if (n) await deltas(d); else d("ok");
    w("content_block_stop", { type: "content_block_stop", index: 0 });
    if (kind === "tool") { w("content_block_start", { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "toolu_" + rid, name: tname(tool), input: {} } });
      w("content_block_delta", { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: JSON.stringify(input) } }); w("content_block_stop", { type: "content_block_stop", index: 1 }); }
    w("message_delta", { type: "message_delta", delta: { stop_reason: kind === "tool" ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: n || 1 } });
    w("message_stop", { type: "message_stop" });
  } else {
    let q = 0; const r = (type, o) => w(type, { type, sequence_number: q++, ...o }), usage = { input_tokens: 30000, input_tokens_details: { cached_tokens: 29000 }, output_tokens: n || 1, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 30000 + n };
    r("response.created", { response: { id: "resp_" + rid, object: "response", status: "in_progress", output: [] } });
    const mid = "msg_" + rid; r("response.output_item.added", { output_index: 0, item: { id: mid, type: "message", role: "assistant", status: "in_progress", content: [] } });
    r("response.content_part.added", { item_id: mid, output_index: 0, content_index: 0, part: { type: "output_text", text: "", annotations: [] } });
    let all = ""; const d = (t) => { all += t; r("response.output_text.delta", { item_id: mid, output_index: 0, content_index: 0, delta: t }); };
    if (n) await deltas(d); else d("ok");
    const m = { id: mid, type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: all, annotations: [] }] }, out = [m];
    r("response.output_text.done", { item_id: mid, output_index: 0, content_index: 0, text: all }); r("response.output_item.done", { output_index: 0, item: m });
    if (kind === "tool") { const f = { id: "fc_" + rid, type: "function_call", status: "completed", call_id: "call_" + rid, name: tname(tool), arguments: JSON.stringify(input) }; out.push(f);
      r("response.output_item.added", { output_index: 1, item: { ...f, arguments: "", status: "in_progress" } }); r("response.function_call_arguments.done", { item_id: f.id, output_index: 1, arguments: f.arguments }); r("response.output_item.done", { output_index: 1, item: f }); }
    r("response.completed", { response: { id: "resp_" + rid, object: "response", status: "completed", output: out, usage } });
  }
  res.end(); if (main) s.lastEnd = Date.now();
}).listen(+(E.PORT ?? 7001), "127.0.0.1", () => console.log("mock up"));
