// @vitest-environment jsdom
//
// The instruct box (UI build plan row 4; round 9 §2): what is typed goes to the project's conversation the way the composer sends (a message id that makes a retry safe, the conversation's own model
// when idle, steering and a pending question dismissed first when a turn is running); the box says it was sent, or says why not and keeps the text; and what was typed outlives the box.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { useStore } from "../store";
import { installMockApi, mount, resetStore, type Harness, type MockApi } from "../testHarness";
import { InstructBox } from "./InstructBox";
import { resetInstructDrafts } from "./instructDraft";

describe("InstructBox", () => {
  let h: Harness | null = null;
  let api: MockApi;

  beforeEach(() => {
    resetStore();
    resetInstructDrafts();
    localStorage.clear();
    useStore.setState({ liveRunning: {}, appToasts: [], refresh: (() => Promise.resolve()) as never, projects: [{ tmuxSession: "envie", defaultCwd: "~", windows: [{ index: 3, name: "Manta", opencodeSessionId: "ses_envie" }], attached: false } as never] });
  });
  afterEach(() => {
    h?.unmount();
    h = null;
    vi.useRealTimers();
    localStorage.clear();
  });

  const open = async (overrides: Record<string, unknown> = {}) => {
    ({ api } = installMockApi({ agentsOpenProjectChat: () => Promise.resolve({ tmuxSession: "envie", windowIndex: 3 }), opencodePrompt: () => Promise.resolve(), opencodeQuestions: () => Promise.resolve([]), ...overrides }));
    h = mount(<InstructBox slug="envie" name="Envie" />);
    await h.flush();
  };
  const input = () => h!.container.querySelector("input")!;
  const type = (text: string) =>
    act(() => {
      const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      set.call(input(), text);
      input().dispatchEvent(new Event("input", { bubbles: true }));
    });
  const send = async () => {
    await act(async () => void h!.container.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
    await h!.flush();
  };
  /** The options (7th argument) of the n-th opencodePrompt call, and its model (3rd). */
  const opts = (n = 0) => api.calls.opencodePrompt[n][6] as { delivery?: string; messageID?: string } | undefined;
  const modelOf = (n = 0) => api.calls.opencodePrompt[n][2];

  it("is named for the project, and says what it is for", async () => {
    await open();
    expect(input().getAttribute("aria-label")).toBe("Message to Manta about Envie");
    expect(input().placeholder).toBe("Ask or tell Manta something about Envie…");
  });

  it("sends the text to the project's conversation (the window the box names) with a message id, clears the line and says it was sent", async () => {
    await open();
    type("move the 15 waiting tasks to Sonnet");
    await send();
    expect(api.calls.agentsOpenProjectChat[0][0]).toEqual({ project: "envie" });
    expect(api.calls.opencodePrompt[0].slice(0, 2)).toEqual(["ses_envie", "move the 15 waiting tasks to Sonnet"]);
    expect(opts()!.messageID).toMatch(/^msg_[0-9a-f]{32}$/);
    expect(opts()!.delivery).toBeUndefined(); // idle: an ordinary send
    expect(input().value).toBe("");
    expect(h!.container.querySelector('[role="status"]')!.textContent).toBe("Sent to Manta in the Envie conversation.");
  });

  it("idle, it goes with the conversation's own model (the box's record of the choice); Auto or the default sends none", async () => {
    const model = { providerID: "anthropic", modelID: "claude-opus-5-5", variant: "high" };
    await open({ modelPrefsGet: () => Promise.resolve({ sessions: { ses_envie: model, ses_other: { providerID: "x", modelID: "y" } }, recents: [] }) });
    type("hello");
    await send();
    expect(modelOf(0)).toEqual(model);
    h!.unmount();
    resetInstructDrafts();
    localStorage.setItem("manta:model-auto:ses_envie", "1"); // the device-local Auto flag
    await open({ modelPrefsGet: () => Promise.resolve({ sessions: { ses_envie: model }, recents: [] }) });
    type("hello");
    await send();
    expect(modelOf(0)).toBeUndefined();
    h!.unmount();
    resetInstructDrafts();
    localStorage.clear();
    await open({ modelPrefsGet: () => Promise.resolve({ sessions: {}, recents: [] }) });
    type("hello");
    await send();
    expect(modelOf(0)).toBeUndefined();
  });

  it("when the box can't say which model the conversation is on, nothing is sent and the text is kept", async () => {
    await open({ modelPrefsGet: () => Promise.reject(new Error("the box didn’t answer")) });
    type("hello");
    await send();
    expect(api.calls.opencodePrompt ?? []).toHaveLength(0);
    expect(input().value).toBe("hello");
    expect(h!.container.querySelector('[role="alert"]')!.textContent).toBe("Couldn’t send: couldn’t read the conversation’s model: the box didn’t answer. Your message is kept.");
  });

  it("joins the running turn at its next step (steer) when that conversation is working", async () => {
    await open();
    useStore.setState({ liveRunning: { ses_envie: true } });
    type("also keep #16 on Codex");
    await send();
    expect(opts()).toMatchObject({ delivery: "steer" });
    expect(opts()!.messageID).toMatch(/^msg_[0-9a-f]{32}$/); // the same id on a retry, steering or not
    expect(modelOf()).toBeUndefined();
  });

  it("a question that is blocking the running turn is dismissed first; nothing is sent if that fails", async () => {
    let order: string[] = [];
    await open({
      opencodeQuestions: () => Promise.resolve([{ id: "que_1", sessionID: "ses_envie", questions: [] }, { id: "que_other", sessionID: "ses_other", questions: [] }]),
      opencodeQuestionReject: (id: string) => {
        order.push(`reject ${id}`);
        return Promise.resolve();
      },
      opencodePrompt: () => {
        order.push("prompt");
        return Promise.resolve();
      },
    });
    useStore.setState({ liveRunning: { ses_envie: true } });
    type("go on");
    await send();
    expect(order).toEqual(["reject que_1", "prompt"]); // this conversation's question only, and before the message
    expect(api.calls.opencodeQuestionReject[0]).toEqual(["que_1", "ses_envie"]);

    order = [];
    h!.unmount();
    resetInstructDrafts();
    await open({ opencodeQuestions: () => Promise.resolve([{ id: "que_2", sessionID: "ses_envie", questions: [] }]), opencodeQuestionReject: () => Promise.reject(new Error("the box said no")), opencodePrompt: () => Promise.resolve() });
    useStore.setState({ liveRunning: { ses_envie: true } });
    type("go on");
    await send();
    expect(api.calls.opencodePrompt ?? []).toHaveLength(0);
    expect(input().value).toBe("go on");
    expect(h!.container.querySelector('[role="alert"]')!.textContent).toBe("Couldn’t send: Couldn't dismiss the pending question: the box said no. Your message is kept.");
  });

  it("an idle conversation is not asked about questions", async () => {
    await open();
    type("hello");
    await send();
    expect(api.calls.opencodeQuestions ?? []).toHaveLength(0);
  });

  it("an empty line sends nothing", async () => {
    await open();
    type("   ");
    await send();
    expect(api.calls.opencodePrompt ?? []).toHaveLength(0);
    expect(api.calls.agentsOpenProjectChat ?? []).toHaveLength(0);
  });

  it("a send that fails keeps the text and says why; sending it again is the same message (same id)", async () => {
    let fail = true;
    await open({ opencodePrompt: () => (fail ? Promise.reject(new Error("the box didn’t answer.")) : Promise.resolve()) });
    type("hello");
    await send();
    expect(input().value).toBe("hello");
    expect(h!.container.querySelector('[role="alert"]')!.textContent).toBe("Couldn’t send: the box didn’t answer. Your message is kept.");
    fail = false;
    await send();
    expect(input().value).toBe("");
    expect(h!.container.querySelector('[role="status"]')!.textContent).toBe("Sent to Manta in the Envie conversation.");
    expect(api.calls.opencodePrompt).toHaveLength(2);
    expect(opts(1)!.messageID).toBe(opts(0)!.messageID);
  });

  it("changing the text after a failure is a new message (a new id)", async () => {
    let fail = true;
    await open({ opencodePrompt: () => (fail ? Promise.reject(new Error("no")) : Promise.resolve()) });
    type("hello");
    await send();
    fail = false;
    type("hello again");
    await send();
    expect(opts(1)!.messageID).not.toBe(opts(0)!.messageID);
  });

  it("a connection failure is retried with the same id, then said in the composer's words, with the text kept", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
    await open({ opencodePrompt: () => Promise.reject(Object.assign(new Error("Failed to fetch"), { name: "TypeError" })) });
    type("hello");
    await act(async () => void h!.container.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
    await act(async () => void vi.advanceTimersByTime(2600));
    await act(async () => void vi.advanceTimersByTime(5100));
    await h!.flush();
    expect(api.calls.opencodePrompt).toHaveLength(3);
    expect(new Set(api.calls.opencodePrompt.map((c) => (c[6] as { messageID: string }).messageID)).size).toBe(1);
    expect(input().value).toBe("hello");
    expect(h!.container.querySelector('[role="alert"]')!.textContent).toBe("Couldn’t send: Couldn't confirm this was sent — check pending messages. Your message is kept.");
    vi.useRealTimers();
  });

  it("a conversation that did not open is a failure too, with the text kept", async () => {
    await open({ agentsOpenProjectChat: () => Promise.resolve({ tmuxSession: "envie", windowIndex: 9 }) });
    type("hello");
    await send();
    expect(api.calls.opencodePrompt ?? []).toHaveLength(0);
    expect(input().value).toBe("hello");
    expect(h!.container.querySelector('[role="alert"]')!.textContent).toContain("the project’s conversation didn’t open");
  });

  it("while it is sending the button says so and a second press sends nothing more", async () => {
    let finish: () => void = () => {};
    await open({ opencodePrompt: () => new Promise<void>((r) => (finish = r)) });
    type("hello");
    await send();
    expect(h!.container.querySelector("button")!.textContent).toBe("Sending…");
    await send();
    expect(api.calls.opencodePrompt).toHaveLength(1);
    await act(async () => finish());
    expect(h!.container.querySelector('[role="status"]')!.textContent).toBe("Sent to Manta in the Envie conversation.");
    expect(h!.container.querySelector("button")!.textContent).toBe("Send");
  });

  describe("what was typed outlives the box", () => {
    it("leaving the page and coming back (another tab, Home, another project) finds the text where it was", async () => {
      await open();
      type("a half-written instruction");
      h!.unmount();
      h = mount(<InstructBox slug="envie" name="Envie" />);
      await h.flush();
      expect(input().value).toBe("a half-written instruction");
    });

    it("each project has its own line", async () => {
      await open();
      type("for Envie");
      h!.unmount();
      h = mount(<InstructBox slug="ronda" name="Ronda" />);
      await h.flush();
      expect(input().value).toBe("");
      type("for Ronda");
      h!.unmount();
      h = mount(<InstructBox slug="envie" name="Envie" />);
      await h.flush();
      expect(input().value).toBe("for Envie");
    });

    it("a send that fails after the page was left is not lost: the text is there when you come back, with why, and a toast said so meanwhile", async () => {
      let fail: (e: Error) => void = () => {};
      await open({ opencodePrompt: () => new Promise<void>((_ok, no) => (fail = no)) });
      type("tell Manta the thing");
      await send();
      h!.unmount(); // the page is left while the send is out
      h = null;
      await act(async () => fail(new Error("the box didn’t answer.")));
      expect(useStore.getState().appToasts.map((t) => [t.tone, t.message])).toEqual([["error", "Couldn’t send to Envie: the box didn’t answer. Your message is kept."]]);
      h = mount(<InstructBox slug="envie" name="Envie" />);
      await h.flush();
      expect(input().value).toBe("tell Manta the thing");
      expect(h.container.querySelector('[role="alert"]')!.textContent).toBe("Couldn’t send: the box didn’t answer. Your message is kept.");
    });

    it("a send that succeeds after the page was left clears the line, so it is not sent twice", async () => {
      let finish: () => void = () => {};
      await open({ opencodePrompt: () => new Promise<void>((r) => (finish = r)) });
      type("hello");
      await send();
      h!.unmount();
      h = null;
      await act(async () => finish());
      h = mount(<InstructBox slug="envie" name="Envie" />);
      await h.flush();
      expect(input().value).toBe("");
      expect(useStore.getState().appToasts).toHaveLength(0);
    });

    it("text typed while the send was out stays when it succeeds", async () => {
      let finish: () => void = () => {};
      await open({ opencodePrompt: () => new Promise<void>((r) => (finish = r)) });
      type("first");
      await send();
      h!.unmount();
      const { setInstructText } = await import("./instructDraft");
      setInstructText("envie", "first and more");
      await act(async () => finish());
      h = mount(<InstructBox slug="envie" name="Envie" />);
      await h.flush();
      expect(input().value).toBe("first and more");
    });
  });
});
