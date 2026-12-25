// @vitest-environment jsdom
//
// Home's Needs you (UI build plan A1.2, A1.3, row 6): the section is gone when nothing waits; a decision card shows every option with the recommended one chosen, "Something else" is chosen
// by typing, the primary names the choice, a press shows "Sending…" and then the done row, a failure keeps the choice and offers "Send again", and a question the box says was settled
// elsewhere says so. Each case runs through the real writes with the box resolving or rejecting.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import type { NeedsYou } from "../../shared/types";
import type { AgentsRead } from "../agents/useAgentsRead";
import { installMockApi, mount, type Harness, type MockApi } from "../testHarness";
import { DONE_ROW_MS, NeedsSection } from "./NeedsSection";
import { needsData, question, wait } from "./homeFixtures";
import type { OtherNeed } from "./needsCards";

const read = (data: NeedsYou | null, over: Partial<AgentsRead<NeedsYou>> = {}): AgentsRead<NeedsYou> => ({
  data, error: null, refreshError: null, updatedAt: 1, unsupported: false, loading: false, reload: vi.fn(() => Promise.resolve()), ...over,
});

describe("NeedsSection", () => {
  let h: Harness | null = null;
  let api: MockApi;
  let onOpenNeed: ReturnType<typeof vi.fn<(need: OtherNeed) => void>>;
  beforeEach(() => {
    onOpenNeed = vi.fn();
  });
  afterEach(() => {
    h?.unmount();
    h = null;
    vi.useRealTimers();
  });

  const open = async (needs: AgentsRead<NeedsYou>, overrides: Record<string, unknown> = {}) => {
    ({ api } = installMockApi({ agentsItemWaitAnswer: () => Promise.resolve({ ok: true, route: "resume" }), agentsItemWaitDismiss: () => Promise.resolve({ ok: true, route: "resume" }), agentsQuestionAnswer: () => Promise.resolve({}), agentsQuestionDismiss: () => Promise.resolve({}), ...overrides }));
    h = mount(<NeedsSection needs={needs} projectName={(s) => (s === "envie" ? "Envie" : null)} leadName="Manta" onOpenNeed={onOpenNeed} />);
    await h.flush();
  };
  const q = (sel: string) => h!.container.querySelector<HTMLElement>(sel);
  const qa = (sel: string) => [...h!.container.querySelectorAll<HTMLElement>(sel)];
  const radios = () => qa('input[type="radio"]') as HTMLInputElement[];
  const button = (name: RegExp) => qa("button").find((b) => name.test(b.textContent ?? ""))!;
  const press = (b: HTMLElement) => act(async () => void b.click());
  const type = (el: HTMLTextAreaElement, value: string) =>
    act(async () => {
      Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")?.set?.call(el, value);
      el.dispatchEvent(new Event("input", { bubbles: true }));
    });
  const settle = () => act(async () => void (await Promise.resolve()));

  describe("A1.2 nothing waits", () => {
    it("draws nothing at all: no section, no heading, no 'nothing needs you' line", async () => {
      await open(read(needsData()));
      expect(h!.container.innerHTML).toBe("");
    });
    it("draws nothing while the read has no answer yet", async () => {
      await open(read(null, { loading: true }));
      expect(h!.container.innerHTML).toBe("");
    });
    it("a read that failed is one calm line with Retry, which asks again", async () => {
      const needs = read(null, { error: "boom" });
      await open(needs);
      expect(q('[role="alert"]')!.textContent).toContain("Couldn’t load what needs you.");
      await press(button(/Retry/));
      expect(needs.reload).toHaveBeenCalledTimes(1);
    });
  });

  describe("A1.3 a decision card", () => {
    const withWait = () => read(needsData({ itemWaits: [wait()] }));

    it("shows the question, who asked and when, every option, and has the recommended one chosen", async () => {
      await open(withWait());
      expect(q("h2")!.textContent).toBe("Needs you");
      expect(q(".wm-ask-q")!.textContent).toContain("Reels from other accounts");
      expect(q(".wm-ask-h")!.textContent).toBe("Envie · Asked 2 days ago by Manta");
      expect(qa(".wm-opt b").map((b) => b.textContent)).toEqual(["Add a “Report reel” button", "Hide other accounts' reels", "Something else"]);
      expect(qa(".wm-rec").map((r) => r.textContent)).toEqual(["Recommended"]);
      expect(radios().map((r) => r.checked)).toEqual([true, false, false]);
      expect(button(/Go with/).textContent).toBe("Go with “Add a “Report reel” button”");
    });

    it("the primary names the choice: Send “…” for an option that isn't the recommended one, Send answer for Something else", async () => {
      await open(withWait());
      await press(radios()[1]);
      expect(button(/^Send/).textContent).toBe("Send “Hide other accounts' reels”");
      await press(radios()[2]);
      expect(button(/^Send/).textContent).toBe("Send answer");
    });

    it("Something else is chosen by typing in its box", async () => {
      await open(withWait());
      expect(radios()[2].checked).toBe(false);
      await type(q("textarea")! as HTMLTextAreaElement, "Hide them now, add the button before launch");
      expect(radios().map((r) => r.checked)).toEqual([false, false, true]);
      await press(button(/Send answer/));
      expect(api.calls.agentsItemWaitAnswer.at(-1)![0]).toEqual({ waitId: "itm_13", holdSeq: 41, answer: "Hide them now, add the button before launch" });
    });

    it("an empty Something else says what is missing and sends nothing", async () => {
      await open(withWait());
      await press(radios()[2]);
      await press(button(/Send answer/));
      expect(q('.wm-err[role="alert"]')!.textContent).toBe("Type an answer, or pick one above.");
      expect(api.calls.agentsItemWaitAnswer ?? []).toHaveLength(0);
    });

    it("an option alone is sent as the choice, by its value", async () => {
      await open(withWait());
      await press(button(/Go with/));
      expect(api.calls.agentsItemWaitAnswer.at(-1)![0]).toEqual({ waitId: "itm_13", holdSeq: 41, choice: "Add a “Report reel” button" });
    });

    it("a press shows Sending… with the card disabled, then the done row says what was sent and what it leads to", async () => {
      let resolve: (v: unknown) => void = () => {};
      const needs = withWait();
      await open(needs, { agentsItemWaitAnswer: () => new Promise((r) => (resolve = r)) });
      await press(button(/Go with/));
      expect(button(/Sending…/)).toBeTruthy();
      expect(q("fieldset")!.hasAttribute("disabled")).toBe(true);
      expect(qa("button").every((b) => (b as HTMLButtonElement).disabled)).toBe(true);
      await act(async () => resolve({ ok: true, route: "resume" }));
      await settle();
      const row = q('[role="status"]')!;
      expect(row.textContent).toContain("Answer sent · “Add a “Report reel” button”.");
      expect(row.textContent).toContain("Dev picks this up again with your answer.");
      expect(q(".wm-ask")).toBeNull();
      expect(needs.reload).toHaveBeenCalledTimes(1);
    });

    it("a second press while the first is out sends nothing more", async () => {
      await open(withWait(), { agentsItemWaitAnswer: () => new Promise(() => {}) });
      await press(button(/Go with/));
      await press(button(/Sending…/));
      expect(api.calls.agentsItemWaitAnswer).toHaveLength(1);
    });

    it("a box that can't be reached keeps the choice and offers Send again; Send again sends it", async () => {
      let fail = true;
      await open(withWait(), { agentsItemWaitAnswer: () => (fail ? Promise.reject(new Error("the box didn’t answer")) : Promise.resolve({ ok: true, route: "resume" })) });
      await press(radios()[1]);
      await press(button(/^Send “Hide/));
      await settle();
      expect(q('.wm-err[role="alert"]')!.textContent).toBe("Couldn’t send: the box didn’t answer. Your choice is kept.");
      expect(radios().map((r) => r.checked)).toEqual([false, true, false]); // the choice is kept
      expect(q("fieldset")!.hasAttribute("disabled")).toBe(false);
      expect(button(/Send again/)).toBeTruthy();
      fail = false;
      await press(button(/Send again/));
      await settle();
      expect(api.calls.agentsItemWaitAnswer.at(-1)![0]).toEqual({ waitId: "itm_13", holdSeq: 41, choice: "Hide other accounts' reels" });
      expect(q('[role="status"]')!.textContent).toContain("Answer sent · “Hide other accounts' reels”.");
    });

    it("a refusal the box words (not a throw) is shown as it is, with the choice kept", async () => {
      await open(withWait(), { agentsItemWaitAnswer: () => Promise.resolve({ ok: false, code: "INVALID", error: "That option isn’t one of the choices" }) });
      await press(button(/Go with/));
      await settle();
      expect(q('.wm-err[role="alert"]')!.textContent).toBe("Couldn’t send: That option isn’t one of the choices. Your choice is kept.");
      expect(radios()[0].checked).toBe(true);
      expect(button(/Send again/)).toBeTruthy();
    });

    it("a hold that moved on is 'Already settled', with the box's reason, and the card goes", async () => {
      await open(withWait(), { agentsItemWaitAnswer: () => Promise.resolve({ ok: false, code: "STALE", error: "It was answered on your phone" }) });
      await press(button(/Go with/));
      await settle();
      const row = q('[role="status"]')!;
      expect(row.querySelector("b")!.textContent).toBe("Already settled");
      expect(row.textContent).toContain("it was answered on your phone");
      expect(q(".wm-ask")).toBeNull();
    });

    it("Dismiss is its own press: Dismissing…, then the done row; a failure says so and keeps the card", async () => {
      let fail = true;
      await open(withWait(), { agentsItemWaitDismiss: () => (fail ? Promise.reject(new Error("no route to the box")) : Promise.resolve({ ok: true, route: "resume" })) });
      await press(button(/^Dismiss$/));
      await settle();
      expect(q('.wm-err[role="alert"]')!.textContent).toBe("Couldn’t dismiss: no route to the box.");
      expect(q(".wm-ask")).not.toBeNull();
      fail = false;
      await press(button(/^Dismiss$/));
      await settle();
      expect(api.calls.agentsItemWaitDismiss.at(-1)![0]).toEqual({ waitId: "itm_13", holdSeq: 41 });
      expect(q('[role="status"]')!.textContent).toContain("Dismissed.");
    });

    it("the done row stays about 3.5 s and then the section folds away", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
      await open(withWait());
      await press(button(/Go with/));
      await settle();
      expect(q('[role="status"]')).not.toBeNull();
      // the box no longer lists the question once the read is asked again
      h!.rerender(<NeedsSection needs={read(needsData())} projectName={() => null} leadName="Manta" onOpenNeed={() => {}} />);
      await act(async () => void vi.advanceTimersByTime(DONE_ROW_MS - 100));
      expect(q('[role="status"]')).not.toBeNull();
      await act(async () => void vi.advanceTimersByTime(200));
      expect(q('[role="status"]')).toBeNull();
      expect(q("section")).toBeNull();
    });
  });

  describe("a task's question", () => {
    it("is answered with the option's own label (the wire key) or the typed text, and dismissed with its id", async () => {
      await open(read(needsData({ questions: [question()] })));
      expect(qa(".wm-opt b").map((b) => b.textContent)).toEqual(["Turn it on", "Not yet", "Something else"]);
      expect(qa(".wm-opt small").map((s) => s.textContent)).toEqual(["Goes live with the next deploy.", "Stays built but off."]);
      await press(button(/Go with/));
      await settle();
      expect(api.calls.agentsQuestionAnswer.at(-1)![0]).toEqual({ id: "sq_1", answers: [["Turn it on (Recommended)"]] });
      expect(q('[role="status"]')!.textContent).toContain("Answer sent · “Turn it on”.");
    });
    it("typed text is the answer", async () => {
      await open(read(needsData({ questions: [question()] })));
      await type(q("textarea")! as HTMLTextAreaElement, "Not before the launch");
      await press(button(/Send answer/));
      expect(api.calls.agentsQuestionAnswer.at(-1)![0]).toEqual({ id: "sq_1", answers: [["Not before the launch"]] });
    });
    it("Dismiss calls the question's dismissal", async () => {
      await open(read(needsData({ questions: [question()] })));
      await press(button(/^Dismiss$/));
      await settle();
      expect(api.calls.agentsQuestionDismiss.at(-1)![0]).toEqual({ id: "sq_1" });
    });
    it("a question with no recommended option has nothing chosen, and pressing says so instead of guessing", async () => {
      const q1 = question({ questions: [{ question: "Which one?", options: [{ label: "A", description: "" }, { label: "B", description: "" }], multiple: false }] });
      await open(read(needsData({ questions: [q1] })));
      expect(radios().map((r) => r.checked)).toEqual([false, false, false]);
      await press(button(/Send answer/));
      expect(q('.wm-err[role="alert"]')!.textContent).toBe("Pick an answer, or type your own.");
      expect(api.calls.agentsQuestionAnswer ?? []).toHaveLength(0);
    });
  });

  describe("a card with several questions, or a multiple choice", () => {
    const opts = (...labels: string[]) => labels.map((label) => ({ label, description: "" }));
    const three = () => question({ id: "sq_3q", questions: [
      { question: "Which database?", options: opts("Postgres (Recommended)", "SQLite"), multiple: false },
      { question: "Which region?", options: opts("EU", "US"), multiple: false },
      { question: "Who deploys?", options: opts("Dev", "Me"), multiple: false },
    ] });
    const multi = () => question({ id: "sq_m", questions: [{ question: "Which checks?", options: opts("Lint", "Types", "Tests"), multiple: true }] });
    const pick = (label: string) => press(qa("label").find((l) => l.textContent!.startsWith(label))!);
    const submit = () => press(qa("button").find((b) => /^Submit/.test(b.textContent!))!);

    it("shows the first question with the rest folded, then all of them with their options, and sends every answer at once", async () => {
      await open(read(needsData({ questions: [three()] })));
      expect(qa('[data-testid="wm-other-need"]')).toHaveLength(0);
      expect(h!.container.textContent).toContain("Envie · Asked 2 days ago by tech lead");
      expect(h!.container.textContent).toContain("Which database?");
      expect(h!.container.textContent).not.toContain("Which region?");
      expect(qa("button").some((b) => /^Submit/.test(b.textContent!))).toBe(false); // nothing unseen can be sent
      await press(button(/Show all 3 questions/));
      expect(h!.container.textContent).toContain("Who deploys?");
      await pick("US");
      await pick("Me");
      await submit();
      await settle();
      expect(api.calls.agentsQuestionAnswer.at(-1)![0]).toEqual({ id: "sq_3q", answers: [["Postgres (Recommended)"], ["US"], ["Me"]] });
      expect(q('[role="status"]')!.textContent).toContain("Answer sent · “Postgres; US; Me”.");
    });
    const typeOwn = (i: number, value: string) =>
      act(async () => {
        const el = qa('input[type="text"]')[i] as HTMLInputElement;
        Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set?.call(el, value);
        el.dispatchEvent(new Event("input", { bubbles: true }));
      });
    it("typing your own answer to a single choice clears its chosen option, so only what was typed is sent", async () => {
      await open(read(needsData({ questions: [three()] })));
      await press(button(/Show all 3 questions/));
      await typeOwn(0, "MySQL"); // over the preselected recommended one
      await pick("US");
      await typeOwn(1, "Asia"); // over one the person picked
      await pick("Me");
      await typeOwn(2, "  "); // nothing typed yet: the pick stays
      await submit();
      await settle();
      expect(api.calls.agentsQuestionAnswer.at(-1)![0]).toEqual({ id: "sq_3q", answers: [["MySQL"], ["Asia"], ["Me"]] });
    });
    it("picking an option after typing sends only the option", async () => {
      await open(read(needsData({ questions: [three()] })));
      await press(button(/Show all 3 questions/));
      await typeOwn(0, "MySQL");
      await pick("SQLite");
      await pick("US");
      await pick("Me");
      await submit();
      await settle();
      expect(api.calls.agentsQuestionAnswer.at(-1)![0]).toEqual({ id: "sq_3q", answers: [["SQLite"], ["US"], ["Me"]] });
    });
    it("unfolding moves focus to the second question, off the button that becomes Submit", async () => {
      await open(read(needsData({ questions: [three()] })));
      const show = button(/Show all 3 questions/);
      show.focus();
      await press(show);
      const active = document.activeElement as HTMLElement;
      expect(active.getAttribute("role")).toBe("group");
      expect(document.getElementById(active.getAttribute("aria-labelledby")!)!.textContent).toBe("Which region?");
    });
    it("a multiple choice sends each option picked", async () => {
      await open(read(needsData({ questions: [multi()] })));
      expect(q(".wm-ask-q")!.textContent).toBe("Which checks?");
      await pick("Lint");
      await pick("Tests");
      await typeOwn(0, "and a smoke run"); // several may be chosen: typing adds to them
      await submit();
      await settle();
      expect(api.calls.agentsQuestionAnswer.at(-1)![0]).toEqual({ id: "sq_m", answers: [["Lint", "Tests", "and a smoke run"]] });
    });
    it.each([["3 questions", three, "sq_3q"], ["multiple choice", multi, "sq_m"]] as const)("%s: Dismiss calls the question's dismissal", async (_name, make, id) => {
      await open(read(needsData({ questions: [make()] })));
      await press(button(/^Dismiss$/));
      await settle();
      expect(api.calls.agentsQuestionDismiss.at(-1)![0]).toEqual({ id });
      expect(q('[role="status"]')!.textContent).toContain("Dismissed.");
    });
    it("a send that fails says why, keeps the choice and lets the person send again", async () => {
      await open(read(needsData({ questions: [multi()] })), { agentsQuestionAnswer: () => Promise.reject(new Error("box unreachable.")) });
      await pick("Types");
      await submit();
      await settle();
      expect(q('[role="alert"]')!.textContent).toBe("Couldn’t send: box unreachable. Your choice is kept.");
      expect((qa('input[type="checkbox"]') as HTMLInputElement[]).map((c) => c.checked)).toEqual([false, true, false]);
      expect(button(/Submit again/)).toBeTruthy();
    });
    it("two cards on one page keep their radio groups apart", async () => {
      await open(read(needsData({ questions: [three(), question({ ...three(), id: "sq_other" })] })));
      const names = new Set(radios().map((r) => r.name));
      expect(names.size).toBe(2);
    });
  });

  describe("what the card can't answer", () => {
    it("is one row that opens where it is answered (a tracker hold with no inline answer: Manta's conversation in its project); nothing the box counts goes missing", async () => {
      const unanswerable = wait({ waitId: undefined, holdSeq: undefined, next: undefined });
      await open(read(needsData({ itemWaits: [unanswerable] })));
      expect(qa('[data-testid="wm-other-need"]')).toHaveLength(1);
      expect(q('[data-testid="wm-other-need"] h3')!.textContent).toBe("#13 Reel takedown work");
      await press(button(/^Open$/));
      expect(onOpenNeed).toHaveBeenCalledTimes(1);
      expect(onOpenNeed.mock.calls[0][0]).toMatchObject({ title: "#13 Reel takedown work", open: { kind: "project-chat" } });
    });
  });
});
