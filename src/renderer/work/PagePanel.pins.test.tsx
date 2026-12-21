// @vitest-environment jsdom
//
// Pinned feedback in the page panel (HTML artifacts step 4; mockup feedback.html, spec §4.D): Comment mode, the marked spots, a free pin, the note popover, the drafts, ONE bundled Send, the Notes list
// (always there) with its groups, the resolved and Not placed display on a new version, the screenshot of a spot, and what the panel says to the page's frame and accepts from it.
//
// The script in the page (src/server/pinScript.test.mjs) is what finds the marks in a document; here the frame's answers are played by hand, as a real frame would send them.

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import type { ArtifactFeedbackTarget, ArtifactGet, ArtifactRow } from "../../shared/workTypes";
import { installMockApi, mount, resetStore, type Harness } from "../testHarness";
import { useStore } from "../store";
import { resetExpandedPanels } from "./expandPanel";
import { installDialogShim } from "./dialogShim";
import { art } from "./homeFixtures";
import { resetDraftsForTest } from "./pageDraftStore";
import { getPageNotes, putNote, resetNotesForTest, type PageNote } from "./pageNotesStore";
import { closeArtifactPage, openArtifactPage } from "./pagePanelStore";
import { PagePanel } from "./PagePanel";

const tell = vi.hoisted(() => ({ project: vi.fn(() => Promise.resolve()), session: vi.fn(() => Promise.resolve()) }));
vi.mock("./instruct", async (importOriginal) => ({ ...(await importOriginal<typeof import("./instruct")>()), tellProject: tell.project, tellSession: tell.session }));
const voiceCalls = vi.hoisted(() => ({ args: [] as Array<Record<string, unknown>> }));
vi.mock("../hooks/useLiteVoice", async (importOriginal) => {
  const real = await importOriginal<typeof import("../hooks/useLiteVoice")>();
  return { useLiteVoice: (args: Parameters<typeof real.useLiteVoice>[0]) => (voiceCalls.args.push(args as unknown as Record<string, unknown>), real.useLiteVoice(args)) };
});

let popoverShown: HTMLElement[] = [];
beforeAll(() => {
  installDialogShim();
  // the browser's popover, as far as the panel uses it
  Object.defineProperty(HTMLElement.prototype, "popover", { configurable: true, get: () => null, set: () => {} });
  HTMLElement.prototype.hidePopover = vi.fn();
  HTMLElement.prototype.showPopover = vi.fn(function (this: HTMLElement) { popoverShown.push(this); });
});

const NOW = Date.now();
type N = 1 | 2 | 3 | 4;
const rowOf = (n: N, over: Partial<ArtifactRow> = {}): ArtifactRow =>
  art({ id: `art_p${n}`, kind: "page", action: "open", title: "Onboarding checklist: mockup", itemId: "itm_212", number: 212, agent: "product-designer", agentName: "Product designer", createdAt: NOW - [20 * 60, 120, 25, 2][n - 1] * 60_000, ready: false, ...over });
const URLS = { 1: "https://box.test/artifact-pages/" + "1".repeat(64), 2: "https://box.test/artifact-pages/" + "2".repeat(64), 3: "https://box.test/artifact-pages/" + "3".repeat(64), 4: "https://box.test/artifact-pages/" + "4".repeat(64) } as const;
const SPOTS = [{ id: "headline", ask: "Does this headline say what Envie does?" }, { id: "steps", ask: "Are these the right five steps?" }, { id: "cta" }];
const versions = (n: number) => Array.from({ length: n }, (_, i) => n - i).map((v) => ({ id: `art_p${v}`, version: v, createdAt: rowOf(v as N).createdAt }));
const got = (n: N, latest: N = 3, feedback = SPOTS): ArtifactGet => ({
  row: rowOf(n), context: null, availability: "available",
  page: { url: URLS[n], lineage: "lin_onboarding", version: n, latestId: `art_p${latest}`, versions: versions(latest), feedback },
});
const TASK: ArtifactFeedbackTarget = { to: "task", running: false, agent: "product-designer", agentName: "Product designer", number: 212, project: "envie" };
const SENT = { ok: true, delivery: "continue", agent: "product-designer", agentName: "Product designer", number: 212 };

const anchor = (over: Record<string, unknown> = {}) => ({ tag: "h1", path: "html > body:nth-of-type(1) > h1:nth-of-type(1)", text: "Get paid faster with Envie", quote: { exact: "Get paid faster with Envie", prefix: "", suffix: "" }, ox: 0.5, oy: 0.5, ...over });
const pinMsg = (a: Record<string, unknown> = {}, at = { x: 120, y: 80 }) => ({ pin: { ...at, rect: { x: 10, y: 20, w: 300, h: 40 }, anchor: anchor(a) } });
const headlinePin = () => pinMsg({ id: "headline" });
const freePin = () => pinMsg({ tag: "p", path: "html > body:nth-of-type(1) > p:nth-of-type(1)", text: "Skip for now", quote: { exact: "Skip for now", prefix: "", suffix: "" } });

const note = (n: number, over: Partial<PageNote> = {}, a: Record<string, unknown> = {}): PageNote => ({ n, version: 3, text: `note ${n}`, voices: [], crop: null, sent: null, anchor: anchor(a) as PageNote["anchor"], ...over });

describe("pinned feedback in the page panel", () => {
  let h: Harness | null = null;
  let api: ReturnType<typeof installMockApi>["api"];
  let said: Array<Record<string, unknown>> = [];
  let latestN: N = 3;
  let feedback = SPOTS;
  const heard = new Set<(p: { project: string }) => void>();

  beforeEach(() => {
    resetStore();
    resetExpandedPanels();
    resetDraftsForTest();
    resetNotesForTest();
    latestN = 3;
    feedback = SPOTS;
    heard.clear();
    tell.project.mockClear();
    tell.session.mockClear();
    voiceCalls.args.length = 0;
    popoverShown = [];
  });
  afterEach(() => {
    h?.unmount();
    h = null;
    closeArtifactPage();
    (window as unknown as { __mantaPreload: unknown }).__mantaPreload = null;
    vi.restoreAllMocks();
    HTMLElement.prototype.showPopover = vi.fn(function (this: HTMLElement) { popoverShown.push(this); });
    HTMLElement.prototype.hidePopover = vi.fn();
  });

  const mountPanel = async (overrides: Record<string, unknown> = {}) => {
    ({ api } = installMockApi({
      artifactsGet: ({ id }: { id: string }) => Promise.resolve(got(Number(id.slice(-1)) as N, latestN, feedback)),
      onArtifactsChanged: (cb: (p: { project: string }) => void) => { heard.add(cb); return () => void heard.delete(cb); },
      artifactsFeedbackTarget: () => Promise.resolve(TASK),
      artifactsSendFeedback: () => Promise.resolve(SENT),
      artifactsSharePage: () => Promise.resolve({ ok: true, url: "https://box.test/pages/share-0123", expiresAt: NOW + 7 * 86_400_000 }),
      ...overrides,
    }));
    h = mount(<PagePanel />);
    await h.flush();
  };
  const show = async (row: ArtifactRow = rowOf(3)) => {
    await act(async () => void openArtifactPage(row));
    await h!.flush();
    await h!.flush();
  };
  const dialog = () => document.querySelector<HTMLDialogElement>('dialog[data-testid="wm-artifact-page"]')!;
  const frame = () => dialog().querySelector<HTMLIFrameElement>("iframe")!;
  const flush = async () => {
    await h!.flush();
    await h!.flush();
  };
  /** The frame's document has loaded; from now on what the panel says to it is recorded in `said`. */
  const loadFrame = async () => {
    said = [];
    vi.spyOn(frame().contentWindow!, "postMessage").mockImplementation(((m: Record<string, unknown>) => void said.push(m)) as never);
    vi.spyOn(frame(), "getBoundingClientRect").mockReturnValue({ left: 100, top: 50, width: 800, height: 500, right: 900, bottom: 550, x: 100, y: 50 } as DOMRect);
    await act(async () => void frame().dispatchEvent(new Event("load")));
    await flush();
  };
  const pinsSaid = () => said.filter((m) => m.mantaPins).map((m) => m.mantaPins as { mode: boolean; marks: Array<Record<string, unknown>>; reveal?: { key: string; seq: number } });
  const lastPins = () => pinsSaid().at(-1)!;
  /** the page's frame says something to the app */
  const fromFrame = async (data: unknown, source: MessageEventSource | null = frame().contentWindow) => {
    await act(async () => void window.dispatchEvent(new MessageEvent("message", { data, source })));
    await flush();
  };
  const press = async (el: Element | null | undefined) => {
    await act(async () => void (el as HTMLElement).click());
    await flush();
  };
  const type = async (el: HTMLTextAreaElement, value: string) =>
    act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(el, value);
      el.dispatchEvent(new Event("input", { bubbles: true }));
    });
  const byText = (scope: ParentNode, re: RegExp, sel = "button") => [...scope.querySelectorAll<HTMLElement>(sel)].find((b) => re.test(b.textContent ?? ""));
  const comment = () => byText(dialog().querySelector(".wm-pbar")!, /^Comment$/)!;
  /** the note popover's recorder (the page's own composer has one too: only this one turned its shortcuts off) */
  const editorVoice = () => voiceCalls.args.filter((a) => a.keybinds === false).at(-1)!;
  const notesBtn = () => dialog().querySelector<HTMLButtonElement>(".wm-pnotes-btn")!;
  const notesList = () => dialog().querySelector<HTMLDialogElement>("dialog.wm-pnotes")!;
  const editor = () => dialog().querySelector<HTMLDialogElement>("dialog.wm-pnote-pop");
  const sendBtn = () => dialog().querySelector<HTMLElement>(".wm-pcomposer button[aria-label^='Send']")!;
  const composerBox = () => dialog().querySelector<HTMLTextAreaElement>(".wm-pcomposer textarea")!;
  const headings = () => [...notesList().querySelectorAll(".wm-pn-sec")].map((e) => e.textContent!.replace(/(Hide|Show)$/, ""));
  /** Comment mode on and the frame loaded: the starting point of most tests */
  const commenting = async (row: ArtifactRow = rowOf(3)) => {
    await mountPanel();
    await show(row);
    await loadFrame();
    await press(comment());
  };
  /** a pin, then the note typed and added */
  const addNote = async (msg: unknown, words: string) => {
    await fromFrame(msg);
    await type(editor()!.querySelector("textarea")!, words);
    await press(byText(editor()!, /^Add note$/));
  };

  describe("the bar: Comment and Notes", () => {
    it("has a Comment toggle (aria-pressed) and a Notes button with its count, both there with Comment off, and the page keeps its full width (no list beside it)", async () => {
      await mountPanel();
      await show();
      expect(comment().getAttribute("aria-pressed")).toBe("false");
      expect(notesBtn().textContent).toBe("Notes0");
      expect(notesBtn().getAttribute("aria-label")).toBe("Notes: 0");
      expect(notesBtn().getAttribute("popovertarget")).toBe(notesList().id);
      expect(notesList().getAttribute("popover")).toBe("auto");
      expect(notesList().tagName).toBe("DIALOG");
      await press(comment());
      expect(comment().getAttribute("aria-pressed")).toBe("true");
      expect(notesBtn()).toBeTruthy();
      // the page is the frame under the bar: nothing sits beside it
      expect(dialog().querySelector(".wm-pview")!.parentElement).toBe(dialog().querySelector(".wm-pagecol"));
      expect([...dialog().querySelector(".wm-pagecol")!.children].map((c) => c.className.split(" ")[0])).toEqual(["wm-pbar", "wm-pview", "wm-phint", "wm-pcomposer"]);
      await press(comment());
      expect(comment().getAttribute("aria-pressed")).toBe("false");
      expect(dialog().querySelector(".wm-phint")).toBeNull();
    });

    it("the Notes list opens UNDER its button (placed when the browser opens it), also though it is drawn only after the page has loaded", async () => {
      await mountPanel();
      await show();
      vi.spyOn(notesBtn(), "getBoundingClientRect").mockReturnValue({ left: 120, bottom: 160, top: 130, right: 200, width: 80, height: 30, x: 120, y: 130 } as DOMRect);
      await act(async () => void notesList().dispatchEvent(Object.assign(new Event("toggle"), { newState: "open" })));
      expect(notesList().style.top).toBe("166px");
      expect(notesList().style.left).toBe("120px");
    });

    it("the panel's own frame is the one a screenshot may be taken of, and it stays the locked frame", async () => {
      await mountPanel();
      await show();
      expect(frame().hasAttribute("data-page-capture")).toBe(true);
      expect(frame().getAttribute("sandbox")).toBe("allow-scripts");
      expect(frame().hasAttribute("srcdoc")).toBe(false);
    });

    it("draws neither when there is no frame to pin on (the page is gone, or the box has no address)", async () => {
      await mountPanel({ artifactsGet: () => Promise.resolve({ ...got(3), availability: "missing" }) });
      await show();
      expect(dialog().querySelector(".wm-pnotes-btn")).toBeNull();
      expect(byText(dialog().querySelector(".wm-pbar")!, /^Comment$/)).toBeUndefined();
    });

    it("tells the frame the mode and the marked spots, as waiting spots with the agent's numbers, once the page has loaded (and not before)", async () => {
      await mountPanel();
      await show();
      said = [];
      vi.spyOn(frame().contentWindow!, "postMessage").mockImplementation(((m: Record<string, unknown>) => void said.push(m)) as never);
      await press(comment());
      expect(pinsSaid(), "nothing is said to a document that has not loaded").toEqual([]);
      await act(async () => void frame().dispatchEvent(new Event("load")));
      await flush();
      expect(lastPins().mode).toBe(true);
      expect(lastPins().marks.map((m) => [m.key, m.n, m.state, m.fresh, m.label])).toEqual([
        ["ask:headline", 1, "ask", true, "Asked for feedback 1: headline"],
        ["ask:steps", 2, "ask", true, "Asked for feedback 2: steps"],
        ["ask:cta", 3, "ask", true, "Asked for feedback 3: cta"],
      ]);
      await press(comment());
      expect(lastPins().mode).toBe(false);
    });
  });

  describe("a pin and the note popover", () => {
    it("a pin on a marked spot opens a popover (a dialog with the popover attribute) at the spot with the agent's question, a box, a microphone and Add note", async () => {
      useStore.setState({ groqApiKey: "k" });
      Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: { getUserMedia: vi.fn() } });
      (globalThis as unknown as { MediaRecorder: unknown }).MediaRecorder = class {};
      await commenting();
      await fromFrame(headlinePin());
      const pop = editor()!;
      expect(pop.getAttribute("popover")).toBe("auto");
      expect(pop.getAttribute("aria-labelledby")).toBeTruthy();
      expect(document.getElementById(pop.getAttribute("aria-labelledby")!)!.textContent).toBe("Marked spot · headline");
      expect(pop.querySelector(".wm-pnote-ask")!.textContent).toBe("Product designer asks: Does this headline say what Envie does?");
      expect(pop.querySelector("textarea")!.getAttribute("aria-label")).toBe("Your note");
      expect(pop.querySelector('button[aria-label="hold to talk · tap to record"]'), "the voice-note button").toBeTruthy();
      expect(byText(pop, /^Add note$/)).toBeTruthy();
      expect(HTMLElement.prototype.showPopover).toHaveBeenCalled();
      // over the page at the spot: the frame's own top left (100, 50) plus the click (120, 80), kept inside the window
      expect(pop.style.left).toBe("238px");
      expect(pop.style.top).toBe("116px");
      delete (navigator as { mediaDevices?: unknown }).mediaDevices;
      delete (globalThis as { MediaRecorder?: unknown }).MediaRecorder;
    });

    it("a pin anywhere else is a FREE pin: no question, named after the text it is near; and the microphone is not drawn where voice can't work", async () => {
      await commenting();
      await fromFrame(freePin());
      const pop = editor()!;
      expect(pop.querySelector(".wm-pnote-t")!.textContent).toBe("Free pin · near “Skip for now”");
      expect(pop.querySelector(".wm-pnote-ask")).toBeNull();
      expect(pop.querySelector('button[aria-label^="hold to talk"]')).toBeNull();
    });

    it("Add note keeps it as a DRAFT: the count goes up, the frame is told a draft with the next number, and the words are in the list; nothing is sent", async () => {
      await commenting();
      await addNote(headlinePin(), "Too generic.");
      expect(editor()).toBeNull();
      expect(notesBtn().textContent).toBe("Notes1");
      expect(getPageNotes("lin_onboarding")).toMatchObject([{ n: 1, version: 3, text: "Too generic.", sent: null, anchor: { id: "headline", tag: "h1" } }]);
      expect(lastPins().marks.find((m) => m.key === "note:1")).toMatchObject({ n: 1, state: "draft", fresh: true, label: "Note 1", anchor: { id: "headline", path: "html > body:nth-of-type(1) > h1:nth-of-type(1)" } });
      expect(lastPins().marks.find((m) => m.key === "ask:headline"), "no longer waiting").toBeUndefined();
      await addNote(freePin(), "Less prominent.");
      expect(getPageNotes("lin_onboarding").map((n) => n.n)).toEqual([1, 4]);
      expect(api.calls.artifactsSendFeedback).toBeUndefined();
      expect(tell.project).not.toHaveBeenCalled();
      expect(notesList().textContent).toContain("Too generic.");
    });

    it("a second pin on a spot that has a draft opens that draft to change, not a second note", async () => {
      await commenting();
      await addNote(headlinePin(), "Too generic.");
      await fromFrame(headlinePin());
      expect(editor()!.querySelector("textarea")!.value).toBe("Too generic.");
      expect(byText(editor()!, /^Update note$/)).toBeTruthy();
      await type(editor()!.querySelector("textarea")!, "Much too generic.");
      await press(byText(editor()!, /^Update note$/));
      expect(getPageNotes("lin_onboarding")).toHaveLength(1);
      expect(getPageNotes("lin_onboarding")[0].text).toBe("Much too generic.");
    });

    it("Add note with nothing written says so and keeps the popover; closing it drops what was not added", async () => {
      await commenting();
      await fromFrame(freePin());
      await press(byText(editor()!, /^Add note$/));
      expect(editor()!.querySelector('[role="alert"]')!.textContent).toBe("Write a note, or record one, first.");
      expect(getPageNotes("lin_onboarding")).toEqual([]);
      await type(editor()!.querySelector("textarea")!, "typed but dropped");
      await press(editor()!.querySelector('button[aria-label="Close"]'));
      expect(editor()).toBeNull();
      expect(getPageNotes("lin_onboarding")).toEqual([]);
    });

    it("the browser closing the popover (Esc, a click outside) drops it the same way", async () => {
      await commenting();
      await fromFrame(freePin());
      await act(async () => void editor()!.dispatchEvent(Object.assign(new Event("toggle"), { newState: "closed" })));
      await flush();
      expect(editor()).toBeNull();
    });

    it("a new pin while one is open is another note: the first one is dropped and the box starts empty", async () => {
      await commenting();
      await fromFrame(freePin());
      await type(editor()!.querySelector("textarea")!, "first");
      await fromFrame(pinMsg({ tag: "li", text: "Connect your bank", path: "html > li" }));
      expect(document.querySelectorAll("dialog.wm-pnote-pop")).toHaveLength(1);
      expect(editor()!.querySelector("textarea")!.value).toBe("");
      expect(editor()!.querySelector(".wm-pnote-t")!.textContent).toBe("Free pin · near “Connect your bank”");
    });

    it("a pin with Comment off does nothing (the frame sends none; one that comes anyway is not acted on)", async () => {
      await mountPanel();
      await show();
      await loadFrame();
      await fromFrame(freePin());
      expect(editor()).toBeNull();
    });

    it("the recorder in the popover has no keyboard shortcuts of its own (the page's composer keeps them: one take, not two), and its stored voice notes go with the note", async () => {
      await commenting();
      await fromFrame(freePin());
      const call = editorVoice();
      expect(call.keybinds).toBe(false);
      expect(voiceCalls.args.some((a) => a.keybinds === undefined), "the page's own composer keeps the shortcuts").toBe(true);
      expect(call.sessionId).toBe("art_p3");
      await act(async () => void (call.onNote as (n: unknown) => void)({ id: "a".repeat(32), durationMs: 7000, transcript: "Make it warmer." }));
      expect(editor()!.querySelector(".wm-pn-vc")!.textContent).toBe("Voice note · 0:07");
      await type(editor()!.querySelector("textarea")!, "Make it warmer.");
      await press(byText(editor()!, /^Add note$/));
      expect(getPageNotes("lin_onboarding")[0]).toMatchObject({ text: "Make it warmer.", voices: [{ id: "a".repeat(32), durationMs: 7000 }] });
      expect(notesList().querySelector(".wm-pn-vc")!.textContent).toBe("Voice note · 0:07");
    });

    it("a voice note alone is a note (its transcript is the words)", async () => {
      await commenting();
      await fromFrame(freePin());
      await act(async () => void (editorVoice().onNote as (n: unknown) => void)({ id: "b".repeat(32), durationMs: 3000, transcript: "" }));
      await press(byText(editor()!, /^Add note$/));
      expect(getPageNotes("lin_onboarding")[0].voices).toHaveLength(1);
    });
  });

  describe("the drafts are the page's", () => {
    const pricing = () => ({ ...got(1, 1), row: rowOf(1, { id: "art_other", title: "Pricing page" }), page: { ...got(1, 1).page!, lineage: "lin_pricing", latestId: "art_other", versions: [{ id: "art_other", version: 1, createdAt: NOW }] } });

    it("survive closing the panel, a version switch and a new version arriving; another page never sees them", async () => {
      await mountPanel({ artifactsGet: ({ id }: { id: string }) => Promise.resolve(id === "art_other" ? pricing() : got(Number(id.slice(-1)) as N, latestN, feedback)) });
      await show();
      await loadFrame();
      await press(comment());
      await addNote(freePin(), "Keep me");
      await act(async () => void closeArtifactPage());
      await show(rowOf(2));
      expect(notesBtn().textContent).toBe("Notes1");
      await press([...dialog().querySelectorAll<HTMLButtonElement>(".wm-pmenu .wm-pmi")][0]);
      expect(notesBtn().textContent).toBe("Notes1");
      latestN = 4;
      await act(async () => void heard.forEach((cb) => cb({ project: "envie" })));
      await act(async () => void (await new Promise((r) => setTimeout(r, 1300))));
      await flush();
      expect(notesBtn().textContent).toBe("Notes1");
      await act(async () => void closeArtifactPage());
      await show(rowOf(1, { id: "art_other", title: "Pricing page" }));
      expect(notesBtn().textContent).toBe("Notes0");
      await act(async () => void closeArtifactPage());
      await show();
      expect(notesBtn().textContent).toBe("Notes1");
    });
  });

  describe("Send: one bundle", () => {
    it("sends the pinned notes and the whole-page note as ONE message to the task, each note with its number, spot or free pin, element, words, and the page, version and artifact once", async () => {
      await commenting();
      await addNote(headlinePin(), "Too generic.");
      await addNote(freePin(), "Less prominent.");
      await type(composerBox(), "Warmer overall.");
      expect(sendBtn().getAttribute("aria-label")).toBe("Send 3 notes");
      expect(dialog().querySelector(".wm-pto")!.textContent).toBe("To @product-designer · task #212, as one message · 2 pinned notes go with it");
      await press(sendBtn());
      expect(api.calls.artifactsSendFeedback).toHaveLength(1);
      const [[sent]] = api.calls.artifactsSendFeedback as Array<[{ id: string; text: string; messageId: string }]>;
      expect(sent.id).toBe("art_p3");
      expect(sent.messageId).toMatch(/^msg_[0-9a-f]{32}$/);
      expect(sent.text).toBe(
        [
          'Feedback on the page "Onboarding checklist: mockup" (v3, artifact art_p3). Deliver the next version with the same title.',
          "",
          "Warmer overall.",
          "",
          "Notes pinned on the page (2):",
          "",
          '1. Marked spot "headline", the agent asked: "Does this headline say what Envie does?"',
          '   Element: <h1> html > body:nth-of-type(1) > h1:nth-of-type(1) — "Get paid faster with Envie"',
          "   Note: Too generic.",
          "",
          "4. Free pin",
          '   Element: <p> html > body:nth-of-type(1) > p:nth-of-type(1) — "Skip for now"',
          "   Note: Less prominent.",
        ].join("\n"),
      );
      expect(composerBox().value).toBe("");
      expect(dialog().querySelector(".wm-pcomposer")!.textContent).toContain("Sent to @product-designer · task #212 with 2 pinned notes. It started a new round.");
    });

    it("pinned notes alone are enough to send, and the label counts them", async () => {
      await commenting();
      await addNote(freePin(), "Only a pin.");
      expect(sendBtn().getAttribute("aria-label")).toBe("Send 1 note");
      expect(dialog().querySelector(".wm-pto")!.textContent).toBe("To @product-designer · task #212, as one message · 1 pinned note goes with it");
      await press(sendBtn());
      const [[sent]] = api.calls.artifactsSendFeedback as Array<[{ text: string }]>;
      expect(sent.text).toBe('Feedback on the page "Onboarding checklist: mockup" (v3, artifact art_p3). Deliver the next version with the same title.\n\nNotes pinned on the page (1):\n\n4. Free pin\n   Element: <p> html > body:nth-of-type(1) > p:nth-of-type(1) — "Skip for now"\n   Note: Only a pin.');
    });

    it("nothing to send says so, and sends nothing", async () => {
      await commenting();
      await press(sendBtn());
      expect(dialog().querySelector('.wm-pcomposer [role="alert"]')!.textContent).toBe("Write something, or pin a note on the page, first.");
      expect(api.calls.artifactsSendFeedback).toBeUndefined();
    });

    it("a voice note is sent as its transcript and an audio link on the box", async () => {
      await commenting();
      await fromFrame(freePin());
      await act(async () => void (editorVoice().onNote as (n: unknown) => void)({ id: "c".repeat(32), durationMs: 7000, transcript: "Warmer." }));
      await type(editor()!.querySelector("textarea")!, "Warmer, please.");
      await press(byText(editor()!, /^Add note$/));
      await press(sendBtn());
      const [[sent]] = api.calls.artifactsSendFeedback as Array<[{ text: string }]>;
      expect(sent.text).toContain('   Voice note, transcript: "Warmer, please."');
      expect(sent.text).toContain(`   Audio: https://box.test/api/voice/${"c".repeat(32)}`);
      expect(sent.text).not.toContain("   Note:");
    });

    it("after the send the notes are SENT (kept, not drafts), the Notes list opens by itself, and says where it went", async () => {
      await commenting();
      await addNote(freePin(), "Less prominent.");
      popoverShown = [];
      await press(sendBtn());
      expect(getPageNotes("lin_onboarding")[0].sent).toEqual({ version: 3 });
      expect(popoverShown).toContain(notesList());
      expect(notesList().querySelector(".wm-pn-sent")!.textContent).toBe("Sent to @product-designer · task #212 with 1 pinned note. It started a new round. It will come back as v4 of this page.");
      expect(notesBtn().textContent).toBe("Notes1");
      expect(notesList().querySelector(".wm-pn-c")!.textContent).toBe("sent");
      expect(lastPins().marks.find((m) => m.key === "note:4")).toMatchObject({ state: "sent" });
      expect(sendBtn().getAttribute("aria-label")).toBe("Send feedback on this page");
    });

    it("a failed send keeps every note as a draft and says why; sending again is the same message", async () => {
      let n = 0;
      await mountPanel({ artifactsSendFeedback: () => (n++ === 0 ? Promise.reject(new Error("The task is paused.")) : Promise.resolve(SENT)) });
      await show();
      await loadFrame();
      await press(comment());
      await addNote(freePin(), "Less prominent.");
      await press(sendBtn());
      expect(dialog().querySelector('.wm-pcomposer [role="alert"]')!.textContent).toBe("Couldn't send — The task is paused.");
      expect(getPageNotes("lin_onboarding")[0].sent).toBeNull();
      await press(sendBtn());
      const ids = (api.calls.artifactsSendFeedback as Array<[{ messageId: string }]>).map((c) => c[0].messageId);
      expect(ids[0]).toBe(ids[1]);
      expect(getPageNotes("lin_onboarding")[0].sent).toEqual({ version: 3 });
    });

    it("a routine's page, or a page made in a conversation, takes the same bundle through its own send, and the notes are marked sent", async () => {
      await mountPanel({ artifactsFeedbackTarget: () => Promise.resolve({ to: "project", agent: null, agentName: null, number: null, project: "envie" }) });
      await show();
      await loadFrame();
      await press(comment());
      await addNote(freePin(), "Less prominent.");
      await press(sendBtn());
      expect(tell.project).toHaveBeenCalledOnce();
      expect((tell.project.mock.calls[0] as unknown[])[1]).toContain("4. Free pin");
      expect(getPageNotes("lin_onboarding")[0].sent).toEqual({ version: 3 });
    });

    it("a note written while the send is in flight stays a draft for the next one", async () => {
      let finish: () => void = () => {};
      const pending = new Promise((ok) => { finish = () => ok(SENT); });
      await mountPanel({ artifactsSendFeedback: () => pending });
      await show();
      await loadFrame();
      await press(comment());
      await addNote(freePin(), "First.");
      await press(sendBtn());
      await addNote(pinMsg({ tag: "li", text: "Connect your bank", path: "html > li" }), "Second.");
      await act(async () => void finish());
      await flush();
      expect(getPageNotes("lin_onboarding").map((n) => [n.text, n.sent !== null])).toEqual([["First.", true], ["Second.", false]]);
    });
  });

  describe("the screenshot of a spot (desktop)", () => {
    const desktop = (capture: (r: unknown) => Promise<{ jpeg: Uint8Array }>) => {
      const capturePageCrop = vi.fn(capture);
      (window as unknown as { __mantaPreload: unknown }).__mantaPreload = { capturePageCrop };
      return capturePageCrop;
    };

    it("is taken BEFORE the popover opens (the popover can't be in it), of the element's box relative to the frame, and kept with the note", async () => {
      let finish: (v: { jpeg: Uint8Array }) => void = () => {};
      const capturePageCrop = desktop(() => new Promise((ok) => { finish = ok; }));
      await commenting();
      await fromFrame(freePin());
      expect(capturePageCrop).toHaveBeenCalledExactlyOnceWith({ x: 10, y: 20, width: 300, height: 40 });
      expect(editor(), "not open while the picture is being taken").toBeNull();
      await act(async () => void finish({ jpeg: new Uint8Array([1, 2, 3]) }));
      await flush();
      expect(editor()).not.toBeNull();
      await type(editor()!.querySelector("textarea")!, "x");
      await press(byText(editor()!, /^Add note$/));
      expect(getPageNotes("lin_onboarding")[0].crop).toEqual({ bytes: new Uint8Array([1, 2, 3]), mime: "image/jpeg" });
    });

    it("a pin on a spot that already has a draft takes no new picture", async () => {
      const capturePageCrop = desktop(() => Promise.resolve({ jpeg: new Uint8Array([9]) }));
      await commenting();
      await addNote(headlinePin(), "a");
      await fromFrame(headlinePin());
      expect(capturePageCrop).toHaveBeenCalledOnce();
    });

    it("when it can't be taken the popover says why, and the note can still be added", async () => {
      desktop(() => Promise.reject(new Error("Error invoking remote method 'pages:capture-crop': Error: That spot is not on the screen.")));
      await commenting();
      await fromFrame(freePin());
      expect(editor()!.textContent).toContain("No screenshot of this spot: That spot is not on the screen.");
      await type(editor()!.querySelector("textarea")!, "x");
      await press(byText(editor()!, /^Add note$/));
      expect(getPageNotes("lin_onboarding")[0].crop).toBeNull();
    });

    it("on the web client (no bridge) nothing is asked and nothing is said about it", async () => {
      await commenting();
      await fromFrame(freePin());
      expect(editor()!.textContent).not.toMatch(/screenshot/i);
    });

    it("on Send each picture is uploaded to the box once and its place is in the message; a failed upload fails the Send, names the note, and keeps the notes", async () => {
      desktop(() => Promise.resolve({ jpeg: new Uint8Array([1, 2, 3]) }));
      let up = 0;
      const uploadBuffer = vi.fn(({ filename }: { filename: string }) => (filename === "note-4.jpg" && up++ === 0 ? Promise.reject(new Error("disk full")) : Promise.resolve(`/home/dev/.manta-uploads/page-feedback/1/${filename}`)));
      await mountPanel({ uploadBuffer });
      await show();
      await loadFrame();
      await press(comment());
      await addNote(headlinePin(), "One.");
      await addNote(freePin(), "Two.");
      await press(sendBtn());
      expect(dialog().querySelector('.wm-pcomposer [role="alert"]')!.textContent).toBe("Couldn't send — couldn't upload the screenshot of note 4 (disk full)");
      expect(api.calls.artifactsSendFeedback).toBeUndefined();
      expect(getPageNotes("lin_onboarding").every((n) => n.sent === null)).toBe(true);
      await press(sendBtn());
      expect(uploadBuffer.mock.calls.map((c) => c[0].filename)).toEqual(["note-1.jpg", "note-4.jpg", "note-4.jpg"]);
      expect(uploadBuffer.mock.calls[0][0]).toMatchObject({ projectName: "page-feedback", buffer: new Uint8Array([1, 2, 3]).buffer });
      const [[sent]] = api.calls.artifactsSendFeedback as Array<[{ text: string }]>;
      expect(sent.text).toContain("   Screenshot of the spot: /home/dev/.manta-uploads/page-feedback/1/note-1.jpg");
      expect(sent.text).toContain("   Screenshot of the spot: /home/dev/.manta-uploads/page-feedback/1/note-4.jpg");
    });
  });

  describe("a new version: resolved, earlier and not placed", () => {
    /** v4 is the latest and on screen; notes were sent about v3. The frame found note 1 by its id and note 3 by its quote, and not note 2. */
    const afterV4 = async () => {
      putNote("lin_onboarding", note(1, { sent: { version: 3 }, text: "Too generic." }, { id: "headline" }));
      putNote("lin_onboarding", note(2, { sent: { version: 3 }, text: "Make skipping less prominent." }, { tag: "a", text: "Skip for now" }));
      putNote("lin_onboarding", note(3, { text: "Draft on v3." }, { tag: "li", text: "Connect your bank" }));
      latestN = 4;
      await mountPanel();
      await show(rowOf(4));
      await loadFrame();
      await fromFrame({ placed: { results: [{ key: "note:1", how: "id", x: 5, y: 6 }, { key: "note:2", how: "none" }, { key: "note:3", how: "quote", x: 7, y: 8 }] } });
    };

    it("the list is: your notes, asked for feedback, not placed, earlier notes, in that order", async () => {
      await afterV4();
      expect(headings()).toEqual(["Your notes", "Asked for feedback", "Not placed", "Earlier notes"]);
      const sec = (re: RegExp) => [...notesList().querySelectorAll(".wm-pn-sec")].find((e) => re.test(e.textContent!))!.nextElementSibling!;
      expect(sec(/Your notes/).textContent).toContain("Draft on v3.");
      expect([...sec(/Asked for feedback/).querySelectorAll(".wm-pn-w")].map((e) => e.textContent)).toEqual(["Waiting for your note · steps", "Waiting for your note · cta"]);
      expect(sec(/Not placed/).textContent).toContain("Make skipping less prominent.");
      expect(sec(/Earlier notes/).textContent).toContain("Too generic.");
    });

    it("every row names its number for a screen reader (\"Note 3\", \"Spot 4\") in visually hidden text, and the marker's own digit is hidden from it (not read twice)", async () => {
      await afterV4();
      const ask = byText(notesList(), /Waiting for your note · steps/)!;
      expect(ask.querySelector(".wm-pn-n > .sr-only")!.textContent).toBe("Spot 4. ");
      expect(ask.querySelector(".wm-pn-n > [aria-hidden='true']")!.textContent).toBe("4");
      expect(byText(notesList(), /Draft on v3\./)!.querySelector(".wm-pn-n > .sr-only")!.textContent).toBe("Note 3. ");
    });

    it("a note that a newer version answers is RESOLVED: a green check on its spot (told to the frame) and under Earlier notes, which can be hidden", async () => {
      await afterV4();
      expect(lastPins().marks.find((m) => m.key === "note:1")).toMatchObject({ state: "resolved", fresh: false, label: "Note 1, resolved" });
      const earlier = [...notesList().querySelectorAll(".wm-pn-sec")].find((e) => /Earlier notes/.test(e.textContent!))!;
      expect(earlier.nextElementSibling!.querySelector(".wm-pn-n")!.getAttribute("data-tone")).toBe("resolved");
      const hide = byText(earlier, /^Hide$/)!;
      await press(hide);
      expect(earlier.nextElementSibling?.tagName).not.toBe("UL");
      expect(hide.textContent).toBe("Show");
      await press(hide);
      expect(earlier.nextElementSibling!.tagName).toBe("UL");
    });

    it("a note whose spot isn't in the new version is NOT PLACED, with its words and Attach to a spot; a draft that is not placed still goes with the next Send", async () => {
      await afterV4();
      expect(notesBtn().textContent, "only note 3 is among your notes").toBe("Notes1");
      const np = notesList().querySelector(".wm-pn-np")!;
      expect(np.querySelector(".wm-pn-w")!.textContent).toBe("Free pin · near “Skip for now” · not in v4");
      expect(np.querySelector(".wm-pn-n")!.getAttribute("data-tone")).toBe("unplaced");
      expect(byText(np, /^Attach to a spot$/)).toBeTruthy();
      // the draft is not found either: it is not placed too, and it is still a draft to send
      await fromFrame({ placed: { results: [{ key: "note:1", how: "id", x: 5, y: 6 }, { key: "note:2", how: "none" }, { key: "note:3", how: "none" }] } });
      expect(notesList().querySelectorAll(".wm-pn-np")).toHaveLength(2);
      expect(notesBtn().textContent).toBe("Notes0");
      expect(sendBtn().getAttribute("aria-label")).toBe("Send 1 note");
      await press(sendBtn());
      const [[sent]] = api.calls.artifactsSendFeedback as Array<[{ text: string }]>;
      expect(sent.text).toContain("3. Free pin (written on v3)");
      expect(sent.text).toContain("   Note: Draft on v3.");
    });

    it("Attach to a spot makes the next pin the note's new place (no popover), on the version on screen, and the note is placed again", async () => {
      await afterV4();
      await press(byText(notesList(), /^Attach to a spot$/));
      expect(comment().getAttribute("aria-pressed")).toBe("true");
      expect(dialog().querySelector(".wm-phint")!.textContent).toBe("Click where note 2 belongs.");
      await fromFrame(pinMsg({ tag: "button", text: "Maybe later", path: "html > button", quote: { exact: "Maybe later", prefix: "", suffix: "" } }));
      expect(editor()).toBeNull();
      expect(getPageNotes("lin_onboarding").find((n) => n.n === 2)).toMatchObject({ version: 4, anchor: { tag: "button", text: "Maybe later" }, text: "Make skipping less prominent." });
      expect(lastPins().marks.find((m) => m.key === "note:2")).toMatchObject({ fresh: true, anchor: { path: "html > button" } });
      expect(dialog().querySelector(".wm-phint")!.textContent).toBe("Click a dashed spot, or anywhere, to leave a note.");
    });

    it("a click in the list jumps to the spot: Comment mode goes on, the frame is asked to show it, and the note opens there when the frame says where it is", async () => {
      await afterV4();
      await press(comment()); // off
      await press(byText(notesList().querySelector(".wm-pn-sec + ul")!, /Draft on v3/));
      expect(comment().getAttribute("aria-pressed")).toBe("true");
      expect(HTMLElement.prototype.hidePopover).toHaveBeenCalled();
      const withReveal = pinsSaid().filter((m) => m.reveal);
      expect(withReveal.at(-1)!.reveal).toMatchObject({ key: "note:3" });
      await fromFrame({ spot: { key: "note:3", x: 60, y: 70 } });
      expect(editor()!.querySelector("textarea")!.value).toBe("Draft on v3.");
      expect(pinsSaid().at(-1)!.reveal, "asked once: a later message doesn't ask again").toBeUndefined();
    });

    it("a marker of a note that was already sent opens it to read, not to change", async () => {
      await afterV4();
      await fromFrame({ spot: { key: "note:1", x: 60, y: 70 } });
      const pop = editor()!;
      expect(pop.querySelector("textarea")).toBeNull();
      expect(pop.querySelector(".wm-pnote-words")!.textContent).toBe("Too generic.");
      expect(byText(pop, /Add note|Update note/)).toBeUndefined();
    });

    it("a marked spot waiting in the list jumps the same way: the frame answers with the pin it would be, and the question is in the popover", async () => {
      await afterV4();
      await press(byText(notesList(), /Waiting for your note · steps/));
      expect(pinsSaid().filter((m) => m.reveal).at(-1)!.reveal).toMatchObject({ key: "ask:steps" });
      await fromFrame(pinMsg({ id: "steps", tag: "section", text: "Steps", path: "html > section" }));
      expect(editor()!.querySelector(".wm-pnote-ask")!.textContent).toBe("Product designer asks: Are these the right five steps?");
    });

    const newVersionArrives = async () => {
      popoverShown = [];
      latestN = 4;
      await act(async () => void heard.forEach((cb) => cb({ project: "envie" })));
      await act(async () => void (await new Promise((r) => setTimeout(r, 1300))));
      await flush();
      expect(dialog().querySelectorAll(".wm-pmenu .wm-pmi").length, "the new version is there").toBe(4);
    };

    it("the list opens by itself when a new version arrives while the page is open and there are notes to see", async () => {
      putNote("lin_onboarding", note(1, { sent: { version: 3 } }));
      await mountPanel();
      await show();
      await loadFrame();
      await newVersionArrives();
      expect(popoverShown).toContain(notesList());
    });

    it("...and stays shut when there are no notes (nothing to see)", async () => {
      await mountPanel();
      await show();
      await loadFrame();
      await newVersionArrives();
      expect(popoverShown).not.toContain(notesList());
    });
  });

  describe("the page that doesn't answer", () => {
    it("says so once Comment is on and the loaded page has stayed silent, and not while it answers", async () => {
      await commenting();
      await act(async () => void (await new Promise((r) => setTimeout(r, 1600))));
      await flush();
      expect(dialog().querySelector('.wm-phint[role="alert"]')!.textContent).toBe("This page didn’t answer, so it can’t take pins.");
      await fromFrame({ placed: { results: [] } });
      expect(dialog().querySelector('.wm-phint[role="alert"]')).toBeNull();
    });
  });

  describe("what the panel accepts from the frame", () => {
    it("only this frame's own window, only the fixed shapes: any other window, or a bad shape, is ignored", async () => {
      await commenting();
      const other = document.createElement("iframe");
      document.body.appendChild(other);
      await fromFrame(freePin(), other.contentWindow);
      await fromFrame(freePin(), window);
      await fromFrame(freePin(), null);
      await fromFrame({ pin: { x: 1, y: 1 } });
      await fromFrame({ ...freePin(), height: 3 });
      other.remove();
      expect(editor()).toBeNull();
      expect(getPageNotes("lin_onboarding")).toEqual([]);
      await fromFrame(freePin());
      expect(editor()).not.toBeNull();
    });

    it("never says a note's words to the page: only where its marks are", async () => {
      await commenting();
      await addNote(freePin(), "A secret opinion.");
      expect(JSON.stringify(said)).not.toContain("A secret opinion.");
    });
  });
});
