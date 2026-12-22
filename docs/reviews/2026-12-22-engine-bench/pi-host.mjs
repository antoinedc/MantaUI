// N Pi sessions in ONE Node process through Pi's SDK: the smallest host we would have to write ourselves (no server API, no permissions, no tracking).
import { createRequire } from "node:module"; import { pathToFileURL } from "node:url"; import { createServer } from "node:http"; import { join } from "node:path"; import { mkdirSync, writeFileSync } from "node:fs";
const pi = await import(pathToFileURL(join(process.env.PI_DIR, "node_modules/@earendil-works/pi-coding-agent/dist/index.js")).href);
const home = process.env.PI_HOME; mkdirSync(home, { recursive: true });
writeFileSync(join(home, "models.json"), JSON.stringify({ providers: { bench: { baseUrl: process.env.MOCK, api: "anthropic-messages", apiKey: "x", models: [{ id: "bench", contextWindow: 1000000, maxTokens: 32000, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }] } } }));
const rt = await pi.ModelRuntime.create({ authPath: join(home, "auth.json"), modelsPath: join(home, "models.json") });
const model = rt.getModel ? rt.getModel("bench", "bench") : rt.find("bench", "bench"); let events = 0;
createServer(async (q, r) => { if (q.method === "GET") return r.end(JSON.stringify({ events })); let b = ""; for await (const c of q) b += c; const { dir, text } = JSON.parse(b);
  try { const { session } = await pi.createAgentSession({ cwd: dir, agentDir: home, model, modelRuntime: rt, thinkingLevel: "off", settingsManager: pi.SettingsManager.inMemory({ compaction: { enabled: false } }) });
    session.subscribe((e) => { events++; JSON.stringify(e.assistantMessageEvent?.delta ?? e.type); }); session.prompt(text).catch((e) => console.error("prompt", e)); r.end("{}"); } catch (e) { console.error(e); r.statusCode = 500; r.end(String(e)); } }).listen(+process.env.PORT, "127.0.0.1", () => console.log("pi host up"));
