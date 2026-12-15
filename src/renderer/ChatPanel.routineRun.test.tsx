// @vitest-environment jsdom
//
// A routine run inside the real <ChatPanel> (spec §6.5): header crumb, the run
// bar, the instruction block as the first user turn, the report card and its
// status line, and the pinned composer that sends the report to the project
// chat — with no controls that act on a window a run does not have.

import { afterEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { ChatPanel } from "./ChatPanel";
import { createRoutinesStore, routineRunMessages, ROUTINES_T0 } from "./api/demoRoutines";
import { pinDemoClock } from "./clock";
import { useStore } from "./store";
import { installMockApi, mount, resetStore, type Harness } from "./testHarness";
import type { RoutineRunBinding } from "./routineRunContext";

const SID = "ses_run_digest_thu30";

describe("ChatPanel — routine run", () => {
  let h: Harness | null = null;
  afterEach(() => {
    h?.unmount();
    h = null;
  });

  async function open(messages = routineRunMessages(), over: Partial<RoutineRunBinding> = {}, api: Record<string, unknown> = {}) {
    pinDemoClock(ROUTINES_T0);
    const store = createRoutinesStore();
    const { run, routine } = await store.runGet("run_dg_23");
    const binding: RoutineRunBinding = {
      run,
      routine,
      prevRunId: "run_dg_22",
      nextRunId: null,
      onNavigate: vi.fn(),
      onBack: vi.fn(),
      onOpenRoutine: vi.fn(),
      onOpenChat: vi.fn(),
      ...over,
    };
    installMockApi({ opencodeMessages: () => Promise.resolve(messages), ...api });
    resetStore({} as never);
    h = mount(<ChatPanel sessionId={SID} tmuxSession={null} windowIndex={null} cwd={routine.directory} isActive projectName="ronda" winName={routine.name} routineRun={binding} />);
    await h.flush();
    await h.flush();
    return binding;
  }
  const byText = (text: string) =>
    [...document.body.querySelectorAll("button")].find((b) => (b.textContent ?? "").trim() === text) as HTMLButtonElement | undefined;
  async function click(el: Element | undefined | null) {
    expect(el, "expected the control").toBeTruthy();
    await act(async () => {
      (el as HTMLElement).click();
    });
    await h!.flush();
  }

  it("draws the routine header, run bar, instructions and report", async () => {
    await open();
    const text = h!.text();
    expect(text).toContain("Routines");
    expect(text).toContain("Daily analytics digest");
    expect(text).toContain("Thu 30 Oct · 9:02");
    expect(text).toContain("read-only");
    expect(h!.container.querySelector(".manta-routines-runbar")?.textContent).toContain("Scheduled run");
    expect(h!.container.querySelector(".manta-routines-runbar")?.textContent).toContain("38.2k tokens");
    expect(text).toContain("Routine instructions");
    expect(text).toContain("$posthog-digest");
    expect(h!.container.querySelectorAll(".manta-routines-report").length).toBe(1);
    expect(text).toContain("Notified you at 9:04");
    expect(text).toMatch(/Sends this report to the .+ chat/);
  });

  it("offers no controls for a tmux window, the toolbar or the artifacts panel", async () => {
    await open();
    expect(h!.container.querySelector('[aria-label="Session actions"]')).toBeNull();
    expect(h!.container.querySelector('[aria-label="Show artifacts"]')).toBeNull();
    expect(h!.container.querySelector('[aria-label="Hide artifacts"]')).toBeNull();
  });

  it("AC-7: no Follow up and no Keep in sidebar; the crumbs and the status line call the binding", async () => {
    const b = await open();
    expect(byText("Keep in sidebar")).toBeUndefined();
    expect(byText("Follow up")).toBeUndefined();
    await click(byText("Routines"));
    expect(b.onBack).toHaveBeenCalled();
    await click(byText("Daily analytics digest"));
    expect(b.onOpenRoutine).toHaveBeenCalled();
    // "Sent to the ronda chat · Manta handed it to @dev": the run's card went out and Manta started a task
    const line = h!.container.querySelector(".manta-routines-sentline") as HTMLElement;
    expect(line.textContent).toBe("Sent to the ronda chat · Manta handed it to @dev");
    await click(line);
    expect(b.onOpenChat).toHaveBeenCalledWith("ses_routines_analytics", "msg_demo_card_23");
  });

  describe("AC-7 / AC-8: the pinned composer sends the report to the project chat", () => {
    const composer = () => h!.container.querySelector('[data-testid="routine-composer"]') as HTMLElement;
    const labelled = (what: string) => composer().querySelector(`[aria-label="${what}"]`);
    const sendOk = () => vi.fn(() => Promise.resolve({ ok: true as const, sessionId: "ses_chat", messageId: "msg_1", chatName: "better-ui" }));
    /** The composer's box with `text` typed the way a person does (an input event, so React's state follows). */
    async function typeIntoBox(text: string) {
      const box = composer().querySelector("textarea") as HTMLTextAreaElement;
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, text);
        box.dispatchEvent(new Event("input", { bubbles: true }));
      });
      return box;
    }

    it("is the chat's composer without ⏰/🔑/🪝, the model picker, plan chip, trust row or slash commands, outside the scroller so it stays put", async () => {
      await open();
      expect(composer()).toBeTruthy();
      expect(composer().querySelector("textarea")).toBeTruthy();
      for (const gone of ["schedules", "secrets", "webhooks"]) expect(labelled(gone), gone).toBeNull();
      expect(composer().textContent).not.toMatch(/Plan|bypass|Handoff|permissions/i);
      expect(composer().querySelector(".manta-model-picker-btn, .manta-effort-picker-btn")).toBeNull();
      expect(composer().textContent).toContain("Sends this report to the ronda chat");
      // pinned by structure: no scroller holds the composer, and as a flex column item it does not shrink away
      expect(composer().closest(".overflow-y-auto, [data-virtuoso-scroller]")).toBeNull();
      expect(composer().className).toContain("shrink-0");
    });

    it("keeps voice dictation and attachments", async () => {
      (globalThis as any).MediaRecorder = class { static isTypeSupported() { return true; } };
      Object.defineProperty(navigator, "mediaDevices", { value: { getUserMedia: vi.fn() }, configurable: true });
      await open();
      await act(async () => {
        useStore.setState({ groqApiKey: "test-key" });
      });
      await h!.flush();
      expect(composer().querySelector('[aria-label^="hold to talk"]')).toBeTruthy();
      expect(composer().querySelector('input[type="file"]')).toBeTruthy();
    });

    it("sends the typed words with the run and says it went; the box clears", async () => {
      const send = sendOk();
      await open(routineRunMessages(), {}, { routinesSendToChat: send });
      const box = await typeIntoBox("fix this");
      await click(labelled("Send the report to the chat"));
      expect(send).toHaveBeenCalledWith({ runId: "run_dg_23", text: "fix this" });
      expect(composer().textContent).toContain("Sent to the better-ui chat.");
      expect(box.value).toBe("");
    });

    it("sends the report alone from the Send button with an empty box, never from a stray Enter", async () => {
      const send = sendOk();
      await open(routineRunMessages(), {}, { routinesSendToChat: send });
      const box = composer().querySelector("textarea") as HTMLTextAreaElement;
      await act(async () => {
        box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      });
      expect(send).not.toHaveBeenCalled();
      await click(labelled("Send the report to the chat"));
      expect(send).toHaveBeenCalledWith({ runId: "run_dg_23", text: "" });
    });

    it("a refused send says why, keeps the words and never claims success", async () => {
      const send = vi.fn(() => Promise.reject(new Error("Couldn't reach the chat: session not found")));
      await open(routineRunMessages(), {}, { routinesSendToChat: send });
      const box = await typeIntoBox("fix this");
      await click(labelled("Send the report to the chat"));
      const alert = composer().querySelector('[role="alert"]');
      expect(alert?.textContent).toBe("Couldn't send — Couldn't reach the chat: session not found");
      expect(box.value).toBe("fix this");
      expect(composer().textContent).not.toContain("Sent to the");
    });

    it("a send that succeeds clears only what it sent: words typed and files attached while it was in flight stay", async () => {
      let finish: (v: { ok: true; sessionId: string; messageId: string; chatName: string }) => void = () => {};
      const send = vi.fn(() => new Promise<{ ok: true; sessionId: string; messageId: string; chatName: string }>((res) => (finish = res)));
      let uploads = 0;
      await open(routineRunMessages(), {}, { routinesSendToChat: send, getPathForFile: () => "", uploadBuffer: () => Promise.resolve(`/up/file-${++uploads}.png`) });
      const attach = async (name: string) => {
        const input = composer().querySelector('input[type="file"]') as HTMLInputElement;
        const file = new File([new Uint8Array([1])], name, { type: "image/png" });
        file.arrayBuffer = () => Promise.resolve(new ArrayBuffer(1)); // (jsdom's File has none)
        await act(async () => {
          Object.defineProperty(input, "files", { value: [file], configurable: true });
          input.dispatchEvent(new Event("change", { bubbles: true }));
        });
        await h!.flush();
      };
      const chips = () => composer().querySelectorAll('[aria-label="Remove attachment"]').length;
      const box = await typeIntoBox("fix this");
      await attach("first.png");
      expect(chips()).toBe(1);
      await click(labelled("Send the report to the chat"));
      expect(send).toHaveBeenCalledWith({ runId: "run_dg_23", text: "fix this", files: [{ remotePath: "/up/file-1.png", mime: "image/png", filename: "first.png" }] });
      // while the box is answering: more words and a second file
      await typeIntoBox("fix this, and also the footer");
      await attach("second.png");
      expect(chips()).toBe(2);
      await act(async () => {
        finish({ ok: true, sessionId: "ses_chat", messageId: "msg_1", chatName: "better-ui" });
      });
      await h!.flush();
      expect(composer().textContent).toContain("Sent to the better-ui chat.");
      expect(box.value).toBe("fix this, and also the footer");
      expect(chips()).toBe(1);
      expect(composer().textContent).toContain("second.png");
      expect(composer().textContent).not.toContain("first.png");
    });

    it("a run with no report has nothing to send: no composer", async () => {
      const store = createRoutinesStore();
      const { run } = await store.runGet("run_dg_23");
      await open(routineRunMessages(), { run: { ...run, report: null, status: "failed", error: "boom" } });
      expect(composer()).toBeNull();
    });
  });

  it("previous / next move between runs; next is disabled on the latest run", async () => {
    const b = await open();
    expect(byText("Next ›")?.disabled).toBe(true);
    await click(byText("‹ Previous"));
    expect(b.onNavigate).toHaveBeenCalledWith("run_dg_22");
  });

  it("a run whose transcript has no routine_report call still ends with the report card", async () => {
    const withoutReport = routineRunMessages().map((m) => ({ ...m, parts: m.parts.filter((p) => (p as { tool?: string }).tool !== "routine_report") }));
    await open(withoutReport as never);
    expect(h!.container.querySelectorAll(".manta-routines-report").length).toBe(1);
  });

  it("shows \"Memory updated · +N lines\" before the report when the run added memory; expanding lists the added lines", async () => {
    await open();
    const line = h!.container.querySelector(".manta-routines-memory-updated") as HTMLElement;
    expect(line.textContent).toContain("Memory updated · +2 lines");
    expect(line.nextElementSibling?.className ?? "").toContain("manta-routines-report");
    expect(line.querySelector("[class*='diff-add']")).toBeNull();
    await click(byText("Memory updated · +2 lines ▸"));
    const marks = line.querySelectorAll("[class*='diff-add']");
    expect([...marks].map((m) => m.textContent)).toEqual(["- checkout errors on Safari 17", "  since Tue deploy — 4.3% (Oct 30)"]);
  });

  it("has no memory-updated line when the run added nothing", async () => {
    const store = createRoutinesStore();
    const { run } = await store.runGet("run_dg_23");
    await open(routineRunMessages(), { run: { ...run, memoryDiff: null } });
    expect(h!.container.querySelector(".manta-routines-memory-updated")).toBeNull();
    expect(h!.container.querySelectorAll(".manta-routines-report").length).toBe(1);
  });
});
