// Used by box-update.sh. :9000 = release host (serves the folder in argv[2]); :9100 = OpenAI-compatible model that always answers PONG-251.
import http from "node:http";
import { createReadStream, existsSync } from "node:fs";
import { join } from "node:path";

http.createServer((q, r) => {
  const f = join(process.argv[2], q.url);
  if (!existsSync(f)) return void r.writeHead(404).end();
  r.writeHead(200);
  createReadStream(f).pipe(r);
}).listen(9000, "127.0.0.1");

const usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 };
const base = { id: "x", created: 1, model: "fake-1" };
const chunk = (delta, finish_reason = null, u) =>
  `data: ${JSON.stringify({ ...base, object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason }], usage: u })}\n\n`;
http.createServer((q, r) => {
  let b = "";
  q.on("data", (d) => (b += d));
  q.on("end", () => {
    const json = (o) => r.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(o));
    if (q.url.endsWith("/models")) return json({ object: "list", data: [{ id: "fake-1" }] });
    if (!JSON.parse(b || "{}").stream)
      return json({ ...base, object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", content: "PONG-251" }, finish_reason: "stop" }], usage });
    r.writeHead(200, { "content-type": "text/event-stream" });
    r.write(chunk({ role: "assistant", content: "PONG-" }));
    r.write(chunk({ content: "251" }));
    r.write(chunk({}, "stop", usage));
    r.end("data: [DONE]\n\n");
  });
}).listen(9100, "127.0.0.1");
