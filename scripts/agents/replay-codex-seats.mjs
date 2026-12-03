// Normal Manta placement over a read-only metadata snapshot; all replay pins stay in memory.
import { createServer } from "node:http";
import { join } from "node:path";
import { readFile } from "node:fs/promises";
import { normalizeStore } from "../../src/server/accounts.mjs";
import { createSeatAssigner } from "../../src/server/seatAssignment.mjs";
import { createAccountsRouteHandler } from "../../src/server/accountsRoute.mjs";

export function replaySeatStates(store, readSeat, now = Date.now()) {
  const p = normalizeStore(store).providers.codex;
  return { mode: p.mode, activeSeatId: p.activeSeatId, seats: p.accounts.flatMap((account) => account.seats.map((seat) => {
    const file = seat.credentialDir ? join(seat.credentialDir, "auth.json") : null;
    const credential = file ? readSeat("codex", file) : null;
    const usable = !["signed-out", "expired"].includes(seat.status) && !!credential?.accountId && Number.isFinite(credential?.expiresAt) && credential.expiresAt - now >= 20 * 60_000;
    return { seatId: seat.id, accountId: account.id, orgId: account.orgId, live: false, usable, file,
      credential: usable ? { expiresAt: credential.expiresAt } : null };
  })) };
}

export async function startReplaySeats({ stateHome, readSeat, token, snapshots = [] }) {
  const store = JSON.parse(await readFile(join(stateHome, ".manta/accounts.json"), "utf8"));
  const assigner = createSeatAssigner({
    accounts: { seatStates: async (provider) => provider === "codex" ? replaySeatStates(store, readSeat) : null },
    listSeatSnapshots: () => snapshots,
    load: () => null, save: async () => {}, notePluginSeen: () => {}, attribution: { record() {} },
    refreshSeatCredentials: async () => { throw new Error("Replay cannot refresh credentials"); },
  });
  assigner.start();
  const respondJson = (res, status, body) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
  const route = createAccountsRouteHandler({ seatAssigner: assigner, readJson: async () => { throw new Error("Replay is GET-only"); }, respondJson });
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, "http://127.0.0.1");
      if (req.headers.authorization !== `Bearer ${token}`) return respondJson(res, 401, { error: "unauthorized" });
      if (req.method !== "GET" || url.pathname !== "/api/accounts/resolve" || url.searchParams.get("provider") !== "codex" || url.searchParams.get("model") !== "gpt-6.1-sol") return respondJson(res, 403, { error: "Replay permits only Codex Sol seat resolution; no refresh or settings changes" });
      await route(req, res, url);
    } catch { respondJson(res, 500, { error: "Replay seat resolution failed" }); }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${server.address().port}`, stop: async () => { assigner.stop(); await new Promise((resolve) => server.close(resolve)); } };
}
