// @vitest-environment jsdom
//
// A connection reset on the composer's send ("⚠ read ECONNRESET") used to throw
// the message away. A transient failure is now retried with the SAME message id
// (opencode answers a repeated id with the original message, so a retry after a
// request that did reach the box never duplicates it), and a send that still
// fails puts the text back in the composer.

import { afterEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { ChatPanel } from "./ChatPanel";
import { httpApi } from "./api/httpApi";
import {
  installMockApi,
  resetStore,
  mount,
  emitStreamAndFlush,
  type MockApi,
  type MockEventBus,
  type Harness,
} from "./testHarness";

// Same behaviour as production, with the backoff shrunk so the test runs in real time.
vi.mock("./sendRetry", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./sendRetry")>();
  return { ...actual, sendWithRetry: (attempt: () => Promise<unknown>, opts = {}) => actual.sendWithRetry(attempt, { delays: [1, 1], ...opts }) };
});

const SID = "ses_test";
const PROPS = { sessionId: SID, tmuxSession: "proj", windowIndex: 1, cwd: "/x", isActive: true };

type Step = "ok" | "reset-before" | "reset-after" | "refuse";

// A stand-in for the box + opencode: messages are keyed by id, a repeated id
// keeps the original (what opencode does), and each call follows the plan.
function fakeBox(plan: Step[]) {
  const received = new Map<string, string>();
  const prompt = (_sid: string, text: string, _m: unknown, _a: unknown, _mentions: unknown, _agent: unknown, opts?: { messageID?: string }) => {
    const step = plan.shift() ?? "ok";
    if (step === "reset-before") return Promise.reject(new Error("read ECONNRESET"));
    if (step === "refuse") return Promise.reject(new Error("Permission denied"));
    if (!received.has(opts!.messageID!)) received.set(opts!.messageID!, text);
    return step === "reset-after" ? Promise.reject(new Error("read ECONNRESET")) : Promise.resolve({ ok: true });
  };
  return { received, prompt };
}

describe("ChatPanel send retry", () => {
  let api: MockApi;
  let bus: MockEventBus;
  let h: Harness | null = null;
  afterEach(() => {
    h?.unmount();
    h = null;
  });

  async function open(overrides: Record<string, unknown>, running = false) {
    ({ api, bus } = installMockApi(overrides));
    resetStore();
    h = mount(<ChatPanel {...PROPS} />);
    await h.flush();
    if (running) await emitStreamAndFlush(bus, h, { sub: "running", sessionId: SID, payload: { running: true } });
  }
  const textarea = () => h!.container.querySelector("textarea") as HTMLTextAreaElement;
  async function type(value: string) {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")?.set;
    await act(async () => {
      setter?.call(textarea(), value);
      textarea().dispatchEvent(new Event("input", { bubbles: true }));
    });
  }
  async function enter() {
    await act(async () => {
      textarea().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });
    // let the retry's short waits and the resulting state updates land
    for (let i = 0; i < 6; i++) await h!.flush();
  }
  const sendError = () => {
    const el = [...h!.container.querySelectorAll("span.flex-1")].find((e) => (e.textContent ?? "").startsWith("⚠ "));
    return (el?.textContent ?? "").replace(/^⚠ /, "");
  };
  const ids = () => (api.calls.opencodePrompt ?? []).map((c) => (c[6] as { messageID: string }).messageID);

  for (const [label, running] of [["idle", false], ["while the agent is working", true]] as const) {
    describe(label, () => {
      it("a reset then success sends once: the retry carries the same message id, the composer ends empty, no error", async () => {
        const box = fakeBox(["reset-before"]);
        await open({ opencodePrompt: box.prompt }, running);
        await type("hello there");
        await enter();
        expect(ids()).toHaveLength(2);
        expect(new Set(ids()).size).toBe(1);
        expect([...box.received.values()]).toEqual(["hello there"]);
        expect(textarea().value).toBe("");
        expect(sendError()).toBe("");
      });

      it("a reset AFTER the box received the message does not duplicate it", async () => {
        const box = fakeBox(["reset-after"]);
        await open({ opencodePrompt: box.prompt }, running);
        await type("only once please");
        await enter();
        expect(ids()).toHaveLength(2);
        expect(new Set(ids()).size).toBe(1);
        expect(box.received.size).toBe(1);
        expect(textarea().value).toBe("");
        expect(sendError()).toBe("");
      });

      it("repeated failure puts the text back in the composer with a short error, after 3 attempts", async () => {
        const box = fakeBox(["reset-before", "reset-before", "reset-before"]);
        await open({ opencodePrompt: box.prompt }, running);
        await type("do not lose me");
        await enter();
        expect(ids()).toHaveLength(3);
        expect(textarea().value).toBe("do not lose me");
        expect(sendError()).toContain("read ECONNRESET");
        expect(box.received.size).toBe(0);
      });

      it("a refusal is not retried, and the text still comes back", async () => {
        const box = fakeBox(["refuse"]);
        await open({ opencodePrompt: box.prompt }, running);
        await type("nope");
        await enter();
        expect(ids()).toHaveLength(1);
        expect(textarea().value).toBe("nope");
        expect(sendError()).toContain("Permission denied");
      });
    });
  }

  // The same two failures through the real HTTP adapter (a stubbed fetch with the
  // response shapes seen from a flaky network), in both composer paths.
  describe("through the real HTTP adapter", () => {
    const bodyThatDies = () =>
      new Response(
        new ReadableStream({ start: (c) => c.error(new TypeError("terminated")) }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    const gateway503 = () =>
      new Response(JSON.stringify({ error: "upstream unavailable" }), { status: 503, headers: { "content-type": "application/json" } });
    const realAdapter = (...a: Parameters<typeof httpApi.opencodePrompt>) => httpApi.opencodePrompt(...a);

    afterEach(() => vi.unstubAllGlobals());

    for (const [label, running] of [["idle", false], ["while the agent is working", true]] as const) {
      for (const [failure, respond] of [["a reply cut off mid-body", bodyThatDies], ["a JSON 503 from the gateway", gateway503]] as const) {
        it(`${label}: ${failure} on every attempt is retried 3 times with one id, and the text comes back`, async () => {
          localStorage.setItem("manta_server", "https://box.test");
          const fetchMock = vi.fn(async (_url: string) => respond());
          vi.stubGlobal("fetch", fetchMock);
          await open({ opencodePrompt: realAdapter }, running);
          await type("do not lose me");
          await enter();
          expect(fetchMock.mock.calls.filter(([u]) => u.endsWith("/rpc/opencode%3Aprompt"))).toHaveLength(3);
          expect(new Set(ids()).size).toBe(1);
          expect(textarea().value).toBe("do not lose me");
          expect(sendError()).toContain("back in the composer");
        });
      }
    }
  });

  it("a slash command has no message id, so a reset is NOT retried (it could run twice); the text comes back", async () => {
    await open({
      opencodeCommands: () => Promise.resolve([{ name: "review", description: "" }]),
      opencodeRunCommand: () => Promise.reject(new Error("read ECONNRESET")),
    });
    await type("/");
    await h!.flush();
    await type("/review HEAD~1");
    await enter();
    expect(api.calls.opencodeRunCommand).toHaveLength(1);
    expect(textarea().value).toBe("/review HEAD~1");
    expect(sendError()).toContain("read ECONNRESET");
  });
});
