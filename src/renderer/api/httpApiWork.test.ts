// The work-modes reads over the real HTTP adapter (UI build plan P0, backend spec §6): each Api method is ONE existing /rpc channel with the input as it is, and the
// three bus hints reach their listeners as the payload alone. A loopback box answers /rpc/<channel>.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { dispatchFrame, httpApi } from "./httpApi.js";

let server: Server;
let calls: Array<{ channel: string; args: unknown[] }>;
const store: Record<string, string> = {};
const HEX32 = "0123456789abcdef0123456789abcdef";

beforeEach(async () => {
  calls = [];
  server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const channel = decodeURIComponent((req.url ?? "").replace("/rpc/", ""));
      calls.push({ channel, args: JSON.parse(body || "{}").args ?? [] });
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ result: { echoed: channel } }));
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

describe("the work-modes channels", () => {
  const cases: Array<[string, () => Promise<unknown>, string, unknown[]]> = [
    ["workCounts", () => httpApi.workCounts(), "work:counts", []],
    ["workHome", () => httpApi.workHome(), "work:home", []],
    ["workProject", () => httpApi.workProject({ project: "envie" }), "work:project", [{ project: "envie" }]],
    ["workActivity", () => httpApi.workActivity({ project: "envie", limit: 20, cursor: "1700:x" }), "work:activity", [{ project: "envie", limit: 20, cursor: "1700:x" }]],
    ["workItem", () => httpApi.workItem({ item: 212, project: "envie" }), "work:item", [{ item: 212, project: "envie" }]],
    ["workRunAgain", () => httpApi.workRunAgain({ item: "itm_1", project: "envie" }), "work:run-again", [{ item: "itm_1", project: "envie" }]],
    ["workResume", () => httpApi.workResume({ item: "itm_1", project: "envie" }), "work:resume", [{ item: "itm_1", project: "envie" }]],
    ["workDrop", () => httpApi.workDrop({ item: 212, project: "envie" }), "work:drop", [{ item: 212, project: "envie" }]],
    ["workLooked", () => httpApi.workLooked({ project: "envie", at: 1700000000000 }), "work:looked", [{ project: "envie", at: 1700000000000 }]],
    ["needsContext", () => httpApi.needsContext({ key: "q:item:itm_13:1" }), "needs:context", [{ key: "q:item:itm_13:1" }]],
    ["asksList", () => httpApi.asksList({ project: "envie" }), "asks:list", [{ project: "envie" }]],
    ["asksFind", () => httpApi.asksFind({ sessionId: "ses_1" }), "asks:find", [{ sessionId: "ses_1" }]],
    ["asksSeen", () => httpApi.asksSeen({ ask: "ask_1" }), "asks:seen", [{ ask: "ask_1" }]],
    ["artifactsReady (no input)", () => httpApi.artifactsReady(), "artifacts:ready", [{}]],
    ["artifactsReady", () => httpApi.artifactsReady({ project: "envie" }), "artifacts:ready", [{ project: "envie" }]],
    ["artifactsAll (no input)", () => httpApi.artifactsAll(), "artifacts:all", [{}]],
    ["artifactsAll", () => httpApi.artifactsAll({ projects: ["envie"], kinds: ["file"], before: "1:a" }), "artifacts:all", [{ projects: ["envie"], kinds: ["file"], before: "1:a" }]],
    ["artifactsGet", () => httpApi.artifactsGet({ id: "art_1", markSeen: true }), "artifacts:get", [{ id: "art_1", markSeen: true }]],
    ["artifactsSeen", () => httpApi.artifactsSeen({ id: "art_1" }), "artifacts:seen", [{ id: "art_1" }]],
    ["artifactsDismiss", () => httpApi.artifactsDismiss({ id: "art_1" }), "artifacts:dismiss", [{ id: "art_1" }]],
    ["artifactsSharePage", () => httpApi.artifactsSharePage({ id: "art_1" }), "artifacts:share-page", [{ id: "art_1" }]],
    ["artifactsFeedbackTarget", () => httpApi.artifactsFeedbackTarget({ id: "art_1" }), "artifacts:feedback-target", [{ id: "art_1" }]],
    ["artifactsSendFeedback", () => httpApi.artifactsSendFeedback({ id: "art_1", text: "hi", messageId: "msg_a" }), "artifacts:send-feedback", [{ id: "art_1", text: "hi", messageId: "msg_a" }]],
    ["artifactsPageChanges", () => httpApi.artifactsPageChanges({ id: "art_1" }), "artifacts:page-changes", [{ id: "art_1" }]],
    ["artifactsPageChangesWrite", () => httpApi.artifactsPageChangesWrite({ id: "art_1", set: [], remove: ["chg_1"] }), "artifacts:page-changes-write", [{ id: "art_1", set: [], remove: ["chg_1"] }]],
    ["artifactsPageChangesSent", () => httpApi.artifactsPageChangesSent({ id: "art_1", sent: [{ id: "chg_1", rev: 2 }], line: "1 change" }), "artifacts:page-changes-sent", [{ id: "art_1", sent: [{ id: "chg_1", rev: 2 }], line: "1 change" }]],
    ["artifactsPageChangesChecked", () => httpApi.artifactsPageChangesChecked({ id: "art_1", results: [] }), "artifacts:page-changes-checked", [{ id: "art_1", results: [] }]],
  ];
  for (const [name, call, channel, args] of cases) {
    it(`${name} is one call to ${channel}`, async () => {
      await call();
      expect(calls).toEqual([{ channel, args }]);
    });
  }
});

describe("the work-modes hints", () => {
  // the first `on…` opens the event stream: a stand-in for the browser's socket and page events
  beforeEach(() => {
    vi.stubGlobal("document", { addEventListener: vi.fn(), removeEventListener: vi.fn(), visibilityState: "visible" });
    vi.stubGlobal("window", { addEventListener: vi.fn(), removeEventListener: vi.fn() });
    vi.stubGlobal("WebSocket", class { readyState = 0; onopen = null; onclose = null; onerror = null; onmessage = null; close = vi.fn(); });
    vi.stubGlobal("location", { protocol: "https:", hostname: "example.com", origin: "https://example.com" });
  });
  const hints: Array<["onWorkChanged" | "onPageChanges" | "onArtifactsChanged" | "onNeedsContext" | "onAsksChanged", string, unknown]> = [
    ["onWorkChanged", "work.changed", { projects: ["envie"], version: 7 }],
    ["onArtifactsChanged", "artifacts.changed", { project: "envie" }],
    ["onPageChanges", "page.changes", { lineage: "abc", rev: 2 }],
    ["onNeedsContext", "needs.context", { key: "q:item:itm_13:1" }],
    ["onAsksChanged", "asks.changed", { project: "envie" }],
  ];
  for (const [method, kind, payload] of hints) {
    it(`${kind} reaches ${method} as the payload alone, and stops after the unsubscribe`, () => {
      const cb = vi.fn();
      const off = (httpApi[method] as (cb: (p: unknown) => void) => () => void)(cb);
      dispatchFrame(JSON.stringify({ kind, payload }));
      expect(cb).toHaveBeenCalledTimes(1);
      expect(cb).toHaveBeenCalledWith(payload);
      off();
      dispatchFrame(JSON.stringify({ kind, payload }));
      expect(cb).toHaveBeenCalledTimes(1);
    });
  }
});

describe("the own-servers channels", () => {
  const cases: Array<[string, () => Promise<unknown>, string, unknown[]]> = [
    ["serversList", () => httpApi.serversList(), "servers:list", []],
    ["serversAddCommand", () => httpApi.serversAddCommand(), "servers:addCommand", []],
    ["serversRemove", () => httpApi.serversRemove("srv-1"), "servers:remove", [{ id: "srv-1" }]],
    ["serversTime", () => httpApi.serversTime(), "servers:time", []],
    ["serversTimeSteps", () => httpApi.serversTimeSteps("job-1"), "servers:timeSteps", [{ id: "job-1" }]],
  ];
  for (const [name, call, channel, args] of cases) {
    it(`${name} is one call to ${channel}`, async () => {
      await call();
      expect(calls).toEqual([{ channel, args }]);
    });
  }
});
