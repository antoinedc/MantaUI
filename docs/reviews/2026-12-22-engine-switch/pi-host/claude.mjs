// Today's Claude-plan add-on, running under Pi UNCHANGED: seat choice, headers, tool names, cache lifetime, retries on another seat and usage reading all
// come from docs/opencode-plugins-v2/manta-claude-max/lib. Only this file is new. Pi lets a caller inject `fetch` per request, which is the same place our
// opencode hooks sit (the finished request, then the raw response), so lib/exchange.ts plugs in as is.
import { join } from "node:path"; import { pathToFileURL } from "node:url";
export async function createClaude({ pluginDir, sessionInfo, usage, redirect }) {
  const lib = (n) => import(pathToFileURL(join(pluginDir, "manta-claude-max/lib", `${n}.ts`)).href);
  const [{ createExchange, createParentLookup }, { createSeatResolver, serverBase }, { createCredentialReader }, { createCacheTtlPolicy, createSessionFactsLookup }, { SYSTEM_IDENTITY }] = await Promise.all(["exchange", "seats", "creds", "cachePolicy", "body"].map(lib));
  const real = redirect ? (r) => { const u = new URL(r.url); return fetch(new Request(redirect + u.pathname + u.search, r)); } : (r) => fetch(r); // redirect: local tests only
  let n = 0; const fps = new Map(); const ex = createExchange({ resolver: createSeatResolver({ fetch: (...a) => fetch(...a), base: () => serverBase() }), credentials: createCredentialReader(), parentOf: createParentLookup(async (id) => sessionInfo(id)),
    cacheTtlFor: createCacheTtlPolicy({ facts: createSessionFactsLookup(async (id) => sessionInfo(id)) }), send: real,
    fingerprint: (f) => { const id = `f${++n}`; fps.set(id, { sessionID: f.sessionID, seat: f.seat, kind: f.kind }); return id; }, fingerprintResult: (id, r) => { const f = fps.get(id); fps.delete(id); if (f) usage?.({ ...f, ...r }); } });
  return { identity: SYSTEM_IDENTITY, fetchFor: (sessionID, kind, model) => async (url, init) => { const event = { request: new Request(url, init), sessionID, kind, model: { id: model } };
    await ex.onRequest(event); event.response = await real(event.request); await ex.onResponse(event); return event.response; } };
}
