// The composer's send retry (sendRetry.ts) only helps when the real HTTP adapter
// reports the failures it is meant to retry. These tests run `httpApi.opencodePrompt`
// against a loopback server that behaves like the failures seen in the field:
//   • a reply cut off after the status line (a reset mid-reply) used to resolve
//     `undefined`, i.e. look like a successful send;
//   • a gateway error with a JSON body (`503 {"error":…}`) lost its status;
//   • a connection that never answers hung the send forever.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { httpApi } from "./httpApi.js";
import { sendWithRetry } from "../sendRetry";

type Step = "ok" | "slow-ok" | "cut-reply" | "gateway-503" | "stall" | "stall-reply" | "refuse";

let server: Server;
let plan: Step[];
let seenIds: string[];
let seenPayloads: Array<Record<string, unknown>>;

const store: Record<string, string> = {};
const HEX32 = "0123456789abcdef0123456789abcdef";

beforeEach(async () => {
  plan = [];
  seenIds = [];
  seenPayloads = [];
  server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const payload = JSON.parse(body).args[0];
      seenIds.push(payload.messageID);
      seenPayloads.push(payload);
      const step = plan.shift() ?? "ok";
      const json = { "content-type": "application/json" };
      if (step === "ok") {
        res.writeHead(200, json).end(JSON.stringify({ result: { ok: true } }));
      } else if (step === "slow-ok") {
        // Admission that takes longer than the composer's attempt deadline.
        setTimeout(() => res.writeHead(200, json).end(JSON.stringify({ result: { ok: true } })), 200);
      } else if (step === "cut-reply") {
        res.writeHead(200, { ...json, "content-length": "500" });
        res.write('{"result":{"o');
        setTimeout(() => req.socket.destroy(), 5);
      } else if (step === "gateway-503") {
        res.writeHead(503, json).end(JSON.stringify({ error: "upstream unavailable" }));
      } else if (step === "stall-reply") {
        res.writeHead(200, { ...json, "content-length": "500" });
        res.write('{"result":{"o');
      } else if (step === "refuse") {
        res.writeHead(400, json).end(JSON.stringify({ error: "Permission denied" }));
      } // "stall": never answer
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  store["manta_server"] = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  store["manta_token"] = HEX32;
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => store[k] ?? null,
    setItem: (k: string, v: string) => void (store[k] = v),
    removeItem: (k: string) => void delete store[k],
  });
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

// The deadline is 20 s in production; shrink it so the stalled cases run in real time.
// Only the FIRST attempt gets the short deadline: it is the one the test stalls on purpose.
// A retry keeps the real deadline, so a slow machine (a loaded CI VM) cannot make the
// retry that is meant to succeed time out too and add an attempt the test doesn't expect.
function shortDeadline(ms = 60) {
  const real = AbortSignal.timeout.bind(AbortSignal);
  const spy = vi.spyOn(AbortSignal, "timeout").mockImplementationOnce(() => real(ms));
  return spy;
}

// A stalled attempt must still reach the server before its deadline, or the stall step stays
// in the plan and the retry stalls on the real 20 s deadline; give it room under load.
const STALL_DEADLINE_MS = 300;

const send = () => httpApi.opencodePrompt("ses_1", "hello", undefined, undefined, undefined, undefined, { messageID: "msg_fixed" });
const sendRetried = () => sendWithRetry(send, { delays: [1, 1], sleep: (ms) => new Promise((r) => setTimeout(r, ms)) });

describe("composer send over the real HTTP adapter", () => {
  it("a reply cut off after the status line is a failure, retried with the same id", async () => {
    plan = ["cut-reply", "ok"];
    await expect(sendRetried()).resolves.toEqual({ ok: true });
    expect(seenIds).toEqual(["msg_fixed", "msg_fixed"]);
  });

  it("a reply that keeps being cut off rejects after 3 attempts (so the composer restores the draft)", async () => {
    plan = ["cut-reply", "cut-reply", "cut-reply"];
    await expect(sendRetried()).rejects.toThrow();
    expect(seenIds).toHaveLength(3);
  });

  it("a gateway 503 with a JSON body is retried, and rejects after 3 attempts if it persists", async () => {
    plan = ["gateway-503", "ok"];
    await expect(sendRetried()).resolves.toEqual({ ok: true });
    expect(seenIds).toHaveLength(2);

    seenIds = [];
    plan = ["gateway-503", "gateway-503", "gateway-503"];
    await expect(sendRetried()).rejects.toThrow("upstream unavailable");
    expect(seenIds).toHaveLength(3);
  });

  it("a connection that never answers hits the deadline and is retried", async () => {
    shortDeadline(STALL_DEADLINE_MS);
    plan = ["stall", "ok"];
    await expect(sendRetried()).resolves.toEqual({ ok: true });
    expect(seenIds).toEqual(["msg_fixed", "msg_fixed"]);
  });

  it("a reply that starts and then stalls hits the same deadline", async () => {
    shortDeadline(STALL_DEADLINE_MS);
    // The retry answers after 200 ms, as it would on a loaded machine; it must not be cut off.
    plan = ["stall-reply", "slow-ok"];
    await expect(sendRetried()).resolves.toEqual({ ok: true });
    expect(seenIds).toHaveLength(2);
  });

  it("an immediate refusal is not retried", async () => {
    plan = ["refuse"];
    await expect(sendRetried()).rejects.toThrow("Permission denied");
    expect(seenIds).toHaveLength(1);
  });

  it("a direct prompt with no message id (Build here) waits past the composer's deadline and succeeds", async () => {
    shortDeadline(); // 60 ms stands in for the 20 s deadline; the box accepts at 200 ms
    plan = ["slow-ok"];
    await expect(
      httpApi.opencodePrompt("ses_1", "the plan", undefined, [], undefined, undefined, { appGenerated: true }),
    ).resolves.toEqual({ ok: true });
    expect(seenPayloads).toHaveLength(1);
    expect(seenPayloads[0].messageID).toBeUndefined();
  });

  it("a direct prompt with no options waits too (first prompt of a new project)", async () => {
    shortDeadline();
    plan = ["slow-ok"];
    await expect(httpApi.opencodePrompt("ses_1", "hello")).resolves.toEqual({ ok: true });
  });

  it("a prompt with a stable message id still hits the deadline when the box is slow", async () => {
    shortDeadline();
    plan = ["slow-ok"];
    await expect(send()).rejects.toMatchObject({ name: "TimeoutError" });
  });
});
