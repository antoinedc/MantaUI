// The background channels over the real HTTP adapter (spec 2026-12-13 §4): a loopback box answers `/rpc/background%3Alist` and
// `/rpc/background%3Adetail`; an older box answers "unknown rpc channel" and the adapter says UNSUPPORTED (the chat draws as before),
// while any other failure throws so the store can say the activity is unavailable. The `background.changed` hint reaches its listener.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { dispatchFrame, httpApi } from "./httpApi.js";

let server: Server;
let calls: Array<{ url: string; channel: string; args: unknown[]; auth: string | undefined }>;
let known: Set<string>;
const store: Record<string, string> = {};
const HEX32 = "0123456789abcdef0123456789abcdef";
const LIST_ANSWER = { ok: true, items: [{ id: "rc_1", at: 1, origin: "schedule", topicId: null, project: null, messageId: null, state: "cancelled", reason: "schedule-cancelled", leaderId: null }], next: null, failed: 0 };

beforeEach(async () => {
  calls = [];
  known = new Set(["background:list", "background:detail"]);
  server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const url = req.url ?? "";
      const channel = decodeURIComponent(url.replace("/rpc/", ""));
      const args = JSON.parse(body || "{}").args ?? [];
      calls.push({ url, channel, args, auth: req.headers.authorization });
      const json = { "content-type": "application/json" };
      if (!known.has(channel)) return void res.writeHead(500, json).end(JSON.stringify({ error: `unknown rpc channel: ${channel}` }));
      res.writeHead(200, json).end(JSON.stringify({ result: channel === "background:list" ? LIST_ANSWER : { ok: true, text: "check the build" } }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  store["manta_server"] = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  store["manta_token"] = HEX32;
  vi.stubGlobal("localStorage", { getItem: (k: string) => store[k] ?? null, setItem: (k: string, v: string) => void (store[k] = v), removeItem: (k: string) => void delete store[k] });
  vi.stubGlobal("WebSocket", vi.fn().mockImplementation(() => ({ readyState: 0, onopen: null, onclose: null, onerror: null, onmessage: null, close: vi.fn() })));
  vi.stubGlobal("document", { addEventListener: vi.fn(), removeEventListener: vi.fn(), visibilityState: "visible" });
  vi.stubGlobal("window", { addEventListener: vi.fn(), removeEventListener: vi.fn() });
  vi.stubGlobal("location", { protocol: "https:", hostname: "example.com", origin: "https://example.com" });
});
afterEach(async () => {
  vi.unstubAllGlobals();
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

describe("background channels", () => {
  it("list and detail go to their channels (the colon encoded), authenticated, with the contract's argument", async () => {
    await expect(httpApi.backgroundList({ sessionId: "s" })).resolves.toEqual(LIST_ANSWER);
    await httpApi.backgroundList({ sessionId: null, before: "c9" });
    await expect(httpApi.backgroundDetail({ sessionId: "s", id: "rc_1" })).resolves.toEqual({ ok: true, text: "check the build" });
    expect(calls.map((c) => [c.url, c.args])).toEqual([
      ["/rpc/background%3Alist", [{ sessionId: "s" }]],
      ["/rpc/background%3Alist", [{ sessionId: null, before: "c9" }]],
      ["/rpc/background%3Adetail", [{ sessionId: "s", id: "rc_1" }]],
    ]);
    expect(calls.every((c) => c.auth === `Bearer ${HEX32}`)).toBe(true);
  });

  it("an older box: both reads say UNSUPPORTED instead of failing (the chat draws as before)", async () => {
    known.clear();
    await expect(httpApi.backgroundList({ sessionId: "s" })).resolves.toEqual({ ok: false, code: "UNSUPPORTED" });
    await expect(httpApi.backgroundDetail({ sessionId: "s", id: "x" })).resolves.toEqual({ ok: false, code: "UNSUPPORTED" });
  });

  it("a real failure is thrown, not read as 'older box'", async () => {
    server.removeAllListeners("request");
    server.on("request", (_req, res) => void res.writeHead(500, { "content-type": "application/json" }).end(JSON.stringify({ error: "Background activity is unavailable." })));
    await expect(httpApi.backgroundList({ sessionId: "s" })).rejects.toThrow("Background activity is unavailable.");
  });

  it("a wire refusal is an answer, not an exception", async () => {
    server.removeAllListeners("request");
    server.on("request", (_req, res) => void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ result: { ok: false, code: "NOT_FOUND" } })));
    await expect(httpApi.backgroundList({ sessionId: "gone" })).resolves.toEqual({ ok: false, code: "NOT_FOUND" });
  });
});

describe("background.changed hint", () => {
  it("reaches a listener with the scope it names (a chat, or null for the orphan scope)", () => {
    const cb = vi.fn();
    const stop = httpApi.onBackgroundChanged(cb);
    try {
      dispatchFrame(JSON.stringify({ kind: "background.changed", payload: { sessionId: "ses_a" } }));
      dispatchFrame(JSON.stringify({ kind: "background.changed", payload: { sessionId: null } }));
      expect(cb.mock.calls.map((c) => c[0])).toEqual([{ sessionId: "ses_a" }, { sessionId: null }]);
    } finally {
      stop();
    }
    dispatchFrame(JSON.stringify({ kind: "background.changed", payload: { sessionId: "ses_a" } }));
    expect(cb).toHaveBeenCalledTimes(2);
  });
});
