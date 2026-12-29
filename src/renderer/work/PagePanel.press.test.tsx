// @vitest-environment jsdom
//
// A mockup's controls during a voice call (spec 2026-12-29-mockups-by-voice-technical.md §2.1, §2.4, §2.5): what the box is told of the version on screen, and `show_on_mockup` — what the window refuses
// itself, what it asks the page's frame, and which of the frame's answers it believes.

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import type { ArtifactGet, PageViews } from "../../shared/workTypes";
import { installMockApi, mount, resetStore, type Harness } from "../testHarness";
import { screenOf } from "../voiceCall/useVoiceWindow";
import { getPageNotesOnScreen, noteScreen, resetWindowCommands, runWindowCommand, subscribePageNotes, type DidResult } from "../voiceCall/windowCommands";
import { resetExpandedPanels } from "./expandPanel";
import { resetDraftsForTest } from "./pageDraftStore";
import { resetNotesForTest } from "./pageNotesStore";
import { closeArtifactPage } from "./pagePanelStore";
import { PagePanel } from "./PagePanel";
import { PRESS_ANSWER_MS, setPageTools } from "./pageTools";
import { boxMocks, byText, dialog, frame, installPageShims, opener, presser, rowOf, type, URLS, type N } from "./pagePanelTestKit";

beforeAll(() => installPageShims(() => {}));

const VIEWS: PageViews = {
  choices: [{ name: "state", label: "State", values: [{ value: "ok", label: "Usual", shows: "s-ok" }, { value: "full", label: "Full" }] }],
  actions: [{ name: "retry", label: "Try again", when: { state: "error" }, shows: "s-ok" }],
};

const got = (n: N, views: PageViews | null): ArtifactGet => ({
  row: rowOf(n), context: null, availability: "available",
  page: { url: URLS[n], lineage: "lin_onboarding", feedback: [], version: n, latestId: "art_p3", versions: [3, 2, 1].map((v) => ({ id: `art_p${v}`, version: v, createdAt: rowOf(v as N).createdAt })), ...(views ? { views } : {}) },
});

describe("a mockup's controls by voice", () => {
  let h: Harness | null = null;
  let said: Array<Record<string, any>> = [];

  beforeEach(() => {
    setPageTools(false);
    resetStore();
    resetExpandedPanels();
    resetDraftsForTest();
    resetNotesForTest();
    resetWindowCommands();
  });
  afterEach(() => {
    h?.unmount();
    h = null;
    closeArtifactPage();
    vi.useRealTimers();
  });

  const flush = async () => {
    await h!.flush();
    await h!.flush();
  };
  const press = presser(flush);
  const fromFrame = async (data: unknown, source: Window | null = frame().contentWindow) => {
    await act(async () => void window.dispatchEvent(new MessageEvent("message", { data, source })));
    await flush();
  };
  const listen = () => {
    said = [];
    vi.spyOn(frame().contentWindow!, "postMessage").mockImplementation(((m: Record<string, any>) => void said.push(m)) as never);
  };
  const load = async () => {
    listen();
    await act(async () => void frame().dispatchEvent(new Event("load")));
    await flush();
  };
  async function open({ views = VIEWS as PageViews | null, loaded = true } = {}) {
    installMockApi({ artifactsGet: ({ id }: { id: string }) => Promise.resolve(got(Number(id.slice(-1)) as N, views)), ...boxMocks(new Set()) });
    h = mount(<PagePanel />);
    await flush();
    await opener(flush)(rowOf(3));
    if (loaded) await load();
    else listen();
    noteScreen({ view: null, page: rowOf(3), window: null, draftId: null });
  }
  const shown = () => screenOf(null, rowOf(3), false, null, getPageNotesOnScreen()).page!.shown;

  const ASK = { id: "art_p3", press: { kind: "value", choice: "state", value: "full" }, ageMs: 1200 };
  /** Starts the box's command; `done()` waits for its answer. */
  async function start(args: object = ASK) {
    let result!: Promise<DidResult>;
    let answer: DidResult | undefined;
    await act(async () => {
      result = runWindowCommand("show_on_mockup", args);
      void result.then((r) => (answer = r));
    });
    await flush();
    return { answer: () => answer, done: async () => { await act(async () => void (await result)); return answer!; } };
  }
  const presses = () => said.filter((m) => m.mantaPress).map((m) => m.mantaPress);
  const verdict = (v: string) => ({ ok: true, data: { verdict: v } });

  it("tells the box the version on screen and whether it has controls, only once it has loaded, following the version menu", async () => {
    await open({ loaded: false });
    expect(shown()).toBeUndefined();
    await load();
    expect(shown()).toEqual({ id: "art_p3", controls: true });
    const told: string[] = [];
    const stop = subscribePageNotes(() => void (shown() && told.push(shown()!.id)));
    await press(dialog().querySelector<HTMLButtonElement>(".wm-pver-btn")!);
    await press(byText(dialog().querySelector(".wm-pvers")!, /^v2/)!);
    expect(shown()).toBeUndefined();
    expect(told).toEqual([]); // not even for one render is the new version said before its own load
    await load();
    expect(shown()).toEqual({ id: "art_p2", controls: true });
    stop();
  });

  it("says a page without a declared choice or action has no controls", async () => {
    await open({ views: null });
    expect(shown()).toEqual({ id: "art_p3", controls: false });
  });

  it("asks the frame to press with the stored controls, and answers with its verdict", async () => {
    await open();
    const run = await start();
    expect(presses()).toEqual([
      {
        v: 1, seq: expect.any(Number), ageMs: 1200, press: ASK.press,
        views: [{ name: "state", values: [["ok", "s-ok"], ["full", ""]] }],
        actions: [{ name: "retry", shows: "s-ok", when: [["state", "error"]] }],
      },
    ]);
    await fromFrame({ pressed: { seq: presses()[0].seq, verdict: "needs", choice: "state" } });
    expect(await run.done()).toEqual({ ok: true, data: { verdict: "needs", choice: "state" } });
  });

  it("presses nothing when another version is on screen, or before the page has loaded", async () => {
    await open();
    expect(await (await start({ ...ASK, id: "art_p2" })).done()).toEqual(verdict("stale"));
    expect(presses()).toEqual([]);
    h!.unmount();
    closeArtifactPage();
    await open({ loaded: false });
    expect(await (await start()).done()).toMatchObject({ ok: false, code: "failed" });
    expect(presses()).toEqual([]);
  });

  it("presses nothing while a note holds words that are not added yet", async () => {
    await open();
    await fromFrame({ placed: { results: [] } });
    await press(dialog().querySelector<HTMLButtonElement>(".wm-pnotes-btn")!);
    await press(byText(dialog(), /^Add a note$/)!);
    await fromFrame({ pin: { x: 1, y: 2, rect: { x: 0, y: 0, w: 1, h: 1 }, anchor: { tag: "h1", path: "h1", text: "Title", quote: { exact: "Title", prefix: "", suffix: "" }, ox: 0.5, oy: 0.5 } } });
    await type(dialog().querySelector<HTMLTextAreaElement>("dialog.wm-pnote-pop textarea")!, "half a thought");
    await flush();
    said = [];
    expect(await (await start()).done()).toEqual(verdict("typing"));
    expect(presses()).toEqual([]);
  });

  it("drops a made-up, malformed, unknown or foreign `pressed`, and a second answer", async () => {
    await open();
    const run = await start();
    const seq = presses()[0].seq;
    for (const pressed of [
      { seq, verdict: "great" },
      { seq, verdict: "done", note: "trust me" },
      { seq, verdict: "done", choice: "state" },
      { seq, verdict: "needs" },
      { seq, verdict: "needs", choice: "Not A Name" },
      { seq: seq + 7, verdict: "done" },
      { seq: String(seq), verdict: "done" },
    ]) await fromFrame({ pressed });
    await fromFrame({ pressed: { seq, verdict: "done" }, extra: 1 });
    await fromFrame({ pressed: { seq, verdict: "done" } }, window);
    expect(run.answer()).toBeUndefined();
    await fromFrame({ pressed: { seq, verdict: "not-done" } });
    await fromFrame({ pressed: { seq, verdict: "done" } });
    expect(await run.done()).toEqual(verdict("not-done"));
  });

  it("fails after 2 s when the page says nothing, and a late answer changes nothing", async () => {
    await open();
    vi.useFakeTimers();
    let answer: DidResult | undefined;
    await act(async () => void runWindowCommand("show_on_mockup", ASK).then((r) => (answer = r)));
    const seq = presses()[0].seq;
    await act(async () => void (await vi.advanceTimersByTimeAsync(PRESS_ANSWER_MS - 1)));
    expect(answer).toBeUndefined();
    await act(async () => void (await vi.advanceTimersByTimeAsync(1)));
    expect(PRESS_ANSWER_MS).toBe(2000);
    expect(answer).toEqual({ ok: false, code: "failed", message: "The page didn’t answer." });
    await act(async () => void window.dispatchEvent(new MessageEvent("message", { data: { pressed: { seq, verdict: "done" } }, source: frame().contentWindow })));
    expect(answer).toMatchObject({ ok: false });
  });

  it("refuses a command that is not in the shape, and says so when no page is open", async () => {
    await open();
    for (const args of [{ ...ASK, id: 3 }, { ...ASK, ageMs: -1 }, { ...ASK, press: { kind: "link" } }, { id: "art_p3", ageMs: 1 }]) {
      expect(await (await start(args)).done()).toMatchObject({ ok: false, code: "failed" });
    }
    expect(presses()).toEqual([]);
    noteScreen({ view: { page: "home" }, page: null, window: null, draftId: null });
    expect(await (await start()).done()).toMatchObject({ ok: false, message: "No page is open." });
  });
});
