// @vitest-environment jsdom
//
// The instruct box (UI build plan row 4; round 9 §2): what is typed goes to the project's conversation as an ordinary message from the person, joining the turn when one is running; the box says it
// was sent, or says why not and keeps the text.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { act } from "react";
import { useStore } from "../store";
import { installMockApi, mount, resetStore, type Harness, type MockApi } from "../testHarness";
import { InstructBox } from "./InstructBox";

describe("InstructBox", () => {
  let h: Harness | null = null;
  let api: MockApi;

  beforeEach(() => {
    resetStore();
    useStore.setState({ refresh: (() => Promise.resolve()) as never, projects: [{ tmuxSession: "envie", defaultCwd: "~", windows: [{ index: 3, name: "Manta", opencodeSessionId: "ses_envie" }], attached: false } as never] });
  });
  afterEach(() => {
    h?.unmount();
    h = null;
  });

  const open = async (overrides: Record<string, unknown> = {}) => {
    ({ api } = installMockApi({ agentsOpenProjectChat: () => Promise.resolve({ tmuxSession: "envie", windowIndex: 3 }), opencodePrompt: () => Promise.resolve(), ...overrides }));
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

  it("is named for the project, and says what it is for", async () => {
    await open();
    expect(input().getAttribute("aria-label")).toBe("Message to Manta about Envie");
    expect(input().placeholder).toBe("Ask or tell Manta something about Envie…");
  });

  it("sends the text to the project's conversation (the window the box names), clears the line and says it was sent", async () => {
    await open();
    type("move the 15 waiting tasks to Sonnet");
    await send();
    expect(api.calls.agentsOpenProjectChat[0][0]).toEqual({ project: "envie" });
    expect(api.calls.opencodePrompt).toEqual([["ses_envie", "move the 15 waiting tasks to Sonnet", undefined, undefined, undefined, undefined, undefined]]);
    expect(input().value).toBe("");
    expect(h!.container.querySelector('[role="status"]')!.textContent).toBe("Sent to Manta in the Envie conversation.");
  });

  it("joins the running turn at its next step (steer) when that conversation is working", async () => {
    await open();
    useStore.setState({ liveRunning: { ses_envie: true } });
    type("also keep #16 on Codex");
    await send();
    expect(api.calls.opencodePrompt[0].slice(6)).toEqual([{ delivery: "steer" }]);
  });

  it("an empty line sends nothing", async () => {
    await open();
    type("   ");
    await send();
    expect(api.calls.opencodePrompt ?? []).toHaveLength(0);
    expect(api.calls.agentsOpenProjectChat ?? []).toHaveLength(0);
  });

  it("a send that fails keeps the text and says why; pressing again sends it", async () => {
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
});
