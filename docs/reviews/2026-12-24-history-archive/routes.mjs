import { ensureBinary } from "../../../scripts/opencode-v2/fetch-binary.mjs"; import { startSandbox } from "../../../scripts/opencode-v2/sandbox.mjs";
const sb = await startSandbox({ binary: await ensureBinary() });
for (const p of ["/openapi.json", "/api/openapi.json", "/doc", "/api/doc"]) { const r = await fetch(sb.url + p, { headers: { authorization: sb.auth } }); const t = await r.text(); if (!r.ok || t[0] !== "{") { console.log(p, r.status); continue; }
  const d = JSON.parse(t); for (const [k, v] of Object.entries(d.paths ?? {})) if (/session/.test(k)) for (const [m, o] of Object.entries(v)) console.log(m.toUpperCase(), k, (o.parameters ?? []).map((x) => x.name).join(), JSON.stringify(o.requestBody?.content?.["application/json"]?.schema ?? "").slice(0, 500)); break; }
await sb.stop(); process.exit(0);
