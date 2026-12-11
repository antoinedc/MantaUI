// The topics channels over the real HTTP adapter (consolidated work, phase 3): a loopback box answers `/rpc/topics:*`; an older box
// answers "unknown rpc channel" and the adapter degrades exactly as the contract says — reads say "not supported", the two writes say so
// in a sentence (never a silent success), and the prompt carries `topicId` only when one is given.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { httpApi } from "./httpApi.js";

let server: Server;
let calls: Array<{ channel: string; args: unknown[] }>;
let known: Set<string>;
const store: Record<string, string> = {};
const HEX32 = "0123456789abcdef0123456789abcdef";

beforeEach(async () => {
  calls = [];
  known = new Set(["background:live-cards", "topics:thread", "topics:membership", "topics:list", "topics:move", "topics:undo-move", "topics:seen", "opencode:prompt"]);
  server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const channel = decodeURIComponent((req.url ?? "").replace("/rpc/", ""));
      const args = JSON.parse(body || "{}").args ?? [];
      calls.push({ channel, args });
      const json = { "content-type": "application/json" };
      if (!known.has(channel)) return void res.writeHead(500, json).end(JSON.stringify({ error: `unknown rpc channel: ${channel}` }));
      res.writeHead(200, json).end(JSON.stringify({ result: { echoed: channel } }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  store["manta_server"] = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  store["manta_token"] = HEX32;
  vi.stubGlobal("localStorage", { getItem: (k: string) => store[k] ?? null, setItem: (k: string, v: string) => void (store[k] = v), removeItem: (k: string) => void delete store[k] });
});
afterEach(async () => {
  vi.unstubAllGlobals();
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

describe("topics channels", () => {
  it("each call goes to its channel with the contract's argument", async () => {
    await httpApi.topicsThread({ sessionId: "s" });
    await httpApi.topicsMembership({ sessionId: "s" });
    await httpApi.topicsList({ sessionId: "s", include: "older" });
    await httpApi.topicsMove({ sessionId: "s", messageId: "u1", toTopicId: null });
    await httpApi.topicsUndoMove({ undoToken: "tok" });
    await httpApi.topicsSeen({ sessionId: "s", at: 5, outcomeTopicIds: ["T"] });
    expect(calls).toEqual([
      { channel: "topics:thread", args: [{ sessionId: "s" }] },
      { channel: "topics:membership", args: [{ sessionId: "s" }] },
      { channel: "topics:list", args: [{ sessionId: "s", include: "older" }] },
      { channel: "topics:move", args: [{ sessionId: "s", messageId: "u1", toTopicId: null }] },
      { channel: "topics:undo-move", args: [{ undoToken: "tok" }] },
      { channel: "topics:seen", args: [{ sessionId: "s", at: 5, outcomeTopicIds: ["T"] }] },
    ]);
  });

  it("an older box: the reads say 'not supported', the writes say why they did nothing", async () => {
    known.clear();
    await expect(httpApi.topicsThread({ sessionId: "s" })).resolves.toEqual({ supported: false });
    await expect(httpApi.topicsMembership({ sessionId: "s" })).resolves.toEqual({ supported: false });
    await expect(httpApi.topicsList({ sessionId: "s", include: "older" })).resolves.toEqual({ supported: false });
    const moved = await httpApi.topicsMove({ sessionId: "s", messageId: "u", toTopicId: "T" });
    expect(moved).toMatchObject({ ok: false });
    expect((moved as { error: string }).error).toMatch(/Update the box/);
    const undone = await httpApi.topicsUndoMove({ undoToken: "t" });
    expect(undone).toMatchObject({ ok: false });
    await expect(httpApi.topicsSeen({ sessionId: "s", at: 1 })).resolves.toEqual({ ok: true });
  });

  it("a real failure is not read as 'older box'", async () => {
    server.removeAllListeners("request");
    server.on("request", (_req, res) => void res.writeHead(500, { "content-type": "application/json" }).end(JSON.stringify({ error: "Couldn't read topics." })));
    await expect(httpApi.topicsThread({ sessionId: "s" })).rejects.toThrow("Couldn't read topics.");
  });
});

describe("prompt with a topic", () => {
  it("carries topicId only when one is given", async () => {
    await httpApi.opencodePrompt("s", "hi", undefined, undefined, undefined, undefined, { messageID: "msg_1", topicId: "T" });
    await httpApi.opencodePrompt("s", "hi", undefined, undefined, undefined, undefined, { messageID: "msg_2" });
    const [a, b] = calls.map((c) => c.args[0] as Record<string, unknown>);
    expect(a).toMatchObject({ topicId: "T", messageID: "msg_1" });
    expect(b).not.toHaveProperty("topicId");
  });
});

describe("live progress cards (phase 4)", () => {
  it("reads go to background:live-cards with the session id", async () => {
    await httpApi.backgroundLiveCards({ sessionId: "s" });
    expect(calls).toEqual([{ channel: "background:live-cards", args: [{ sessionId: "s" }] }]);
  });

  it("an older box says 'not supported' (no card is drawn); a real failure is not read as 'older box'", async () => {
    known.clear();
    await expect(httpApi.backgroundLiveCards({ sessionId: "s" })).resolves.toEqual({ supported: false });
    server.removeAllListeners("request");
    server.on("request", (_req, res) => void res.writeHead(500, { "content-type": "application/json" }).end(JSON.stringify({ error: "Couldn't read check-ins." })));
    await expect(httpApi.backgroundLiveCards({ sessionId: "s" })).rejects.toThrow("Couldn't read check-ins.");
  });
});
