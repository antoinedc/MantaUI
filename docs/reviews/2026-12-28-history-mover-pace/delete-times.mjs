// Loaded into manta-server with `node --import`: writes how long each DELETE to OpenCode took. Node's own diagnostics channel, no code of the server is changed.
import dc from "node:diagnostics_channel";
import { appendFileSync } from "node:fs";
import { isMainThread } from "node:worker_threads";
if (isMainThread && process.env.DELETE_LOG) {
  const at = new WeakMap();
  dc.subscribe("http.client.request.start", ({ request }) => {
    if (request.method === "DELETE") at.set(request, [Date.now(), performance.now()]);
  });
  dc.subscribe("http.client.response.finish", ({ request, response }) => {
    const t = at.get(request);
    if (t) appendFileSync(process.env.DELETE_LOG, JSON.stringify([t[0], +(performance.now() - t[1]).toFixed(1), response.statusCode, request.path.split("/").pop()]) + "\n");
  });
}
