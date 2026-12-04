// AI/operator-only adapter. Central auth/upgrade registration remains owned by
// the integration worker. In particular NO activation endpoint exists here.
import { RequestError, requireObject, refuse } from "./errors.mjs";
export function createRequestDeliveryRoutes({ delivery, fixture, readJson }) {
  return async function handle(req, res, url) {
    const path = url.pathname;
    if (!["/api/requests/context", "/api/requests/observe", "/api/requests/fixture/prepare"].includes(path)) return false;
    const send = (status, data) => { res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" }); res.end(JSON.stringify(data)); };
    try {
      if (path === "/api/requests/context" && req.method === "GET") {
        const input = Object.fromEntries(url.searchParams);
        requireObject(input, ["sessionID", "messageID", "callID"]);
        send(200, await delivery.context(input));
      } else if (path === "/api/requests/observe" && req.method === "POST") {
        send(200, await delivery.observe(await readJson(req)));
      } else if (path === "/api/requests/fixture/prepare" && req.method === "POST") {
        if (!["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(req.socket.remoteAddress)) refuse("permission", "The fixture helper runs locally on the box", 403);
        requireObject(await readJson(req), []);
        send(200, await fixture.prepare());
      } else send(405, { v: 1, ok: false, code: "invalid_input", error: "Method not allowed", retryable: false });
    } catch (e) {
      // class-2 (BET-1460): consumed only by bound AI tools/local operator helper.
      send(e instanceof RequestError ? e.status : 500, { v: 1, ok: false, code: e.code ?? "unavailable", error: String(e.message ?? e), retryable: (e.status ?? 500) >= 500 });
    }
    return true;
  };
}
