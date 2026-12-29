// @vitest-environment jsdom
//
// The page's notes during a voice call (brief D): the box's `show_note`, `leave_note` and `send_notes` done on the page panel, the whole-page note, and what the box is told of the notes on screen.

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import type { ArtifactGet } from "../../shared/workTypes";
import { installMockApi, mount, resetStore, type Harness } from "../testHarness";
import { endCall, setCallDeps, startCall } from "../voiceCall/call";
import { fakeCall } from "../voiceCall/fakeCall";
import { getPageNotesOnScreen, noteScreen, resetWindowCommands, runWindowCommand, type DidResult } from "../voiceCall/windowCommands";
import { resetExpandedPanels } from "./expandPanel";
import { getDraft, resetDraftsForTest, setDraft } from "./pageDraftStore";
import { getPageNotes, markSent, putNote, resetNotesForTest, type PageNote } from "./pageNotesStore";
import { screenOf } from "../voiceCall/useVoiceWindow";
import { closeArtifactPage } from "./pagePanelStore";
import { PagePanel } from "./PagePanel";
import { setPageTools } from "./pageTools";
import { boxMocks, byText, dialog, frame, installPageShims, opener, presser, rowOf, SENT, type, URLS, type N } from "./pagePanelTestKit";

beforeAll(() => installPageShims(() => {}));

const got = (n: N): ArtifactGet => ({
  row: rowOf(n), context: null, availability: "available",
  page: { url: URLS[n], lineage: "lin_onboarding", version: n, latestId: "art_p3", versions: [3, 2, 1].map((v) => ({ id: `art_p${v}`, version: v, createdAt: rowOf(v as N).createdAt })), feedback: [{ id: "headline", ask: "Right headline?" }] },
});

const anchor = (over: Record<string, unknown> = {}) => ({ tag: "h1", path: "html > body:nth-of-type(1) > h1:nth-of-type(1)", text: "Get paid faster", quote: { exact: "Get paid faster", prefix: "", suffix: "" }, ox: 0.5, oy: 0.5, ...over });
const note = (n: number, over: Partial<PageNote> = {}): PageNote => ({ n, version: 3, text: `note ${n}`, voices: [], sent: null, anchor: anchor(), ...over });
const LINEAGE = "lin_onboarding";

describe("notes on a page by voice", () => {
  let h: Harness | null = null;
  let api: ReturnType<typeof installMockApi>["api"];
  let said: Array<Record<string, any>> = [];

  beforeEach(() => {
    // today's behaviour, with the editing tools switched off
    setPageTools(false);
    resetStore();
    resetExpandedPanels();
    resetDraftsForTest();
    resetNotesForTest();
    resetWindowCommands();
  });
  afterEach(() => {
    act(() => endCall());
    setCallDeps(null);
    h?.unmount();
    h = null;
    closeArtifactPage();
  });

  const flush = async () => {
    await h!.flush();
    await h!.flush();
  };
  const press = presser(flush);
  const fromFrame = async (data: unknown) => {
    await act(async () => void window.dispatchEvent(new MessageEvent("message", { data, source: frame().contentWindow })));
    await flush();
  };
  const notes = () => getPageNotes(LINEAGE);
  const editor = () => dialog().querySelector<HTMLDialogElement>("dialog.wm-pnote-pop");
  const notesList = () => dialog().querySelector<HTMLDialogElement>("dialog.wm-pnotes")!;
  const bodies = () => (api.calls.artifactsSendFeedback ?? []) as Array<[{ text: string; messageId: string }]>;

  /** The page panel open on v3, its frame loaded and answering where each note is. */
  async function open(overrides: Record<string, unknown> = {}) {
    ({ api } = installMockApi({ artifactsGet: ({ id }: { id: string }) => Promise.resolve(got(Number(id.slice(-1)) as N)), ...boxMocks(new Set()), ...overrides }));
    h = mount(<PagePanel />);
    await flush();
    await opener(flush)(rowOf(3));
    said = [];
    vi.spyOn(frame().contentWindow!, "postMessage").mockImplementation(((m: Record<string, any>) => void said.push(m)) as never);
    await act(async () => void frame().dispatchEvent(new Event("load")));
    await flush();
    await fromFrame({ placed: { results: notes().filter((n) => n.anchor).map((n) => ({ key: `note:${n.n}`, how: "path", x: 10, y: 10 })) } });
    noteScreen({ view: null, page: rowOf(3), window: null, draftId: null });
  }

  /** A window command of the box; `frameAnswers` plays what the page's frame says while it runs. */
  async function run(name: string, args: object, frameAnswers?: () => unknown): Promise<DidResult> {
    let result!: Promise<DidResult>;
    await act(async () => void (result = runWindowCommand(name, args)));
    await flush();
    if (frameAnswers) await fromFrame(frameAnswers());
    let out!: DidResult;
    await act(async () => void (out = await result));
    await flush();
    return out;
  }
  const spot = (n: number) => () => ({ spot: { key: `note:${n}`, x: 20, y: 30 } });

  it("a note left with nothing selected is on the whole page: listed, attached to a spot later, and sent as such", async () => {
    await open();
    expect(await run("leave_note", { text: "The colours are too loud" })).toEqual({ ok: true, data: { n: 2 } });
    expect(notes()[0]).toMatchObject({ n: 2, anchor: null, text: "The colours are too loud", sent: null, version: 3 });
    // no marker on the page
    expect(said.filter((m) => m.mantaPins).at(-1)!.mantaPins.marks.filter((m: { key: string }) => m.key.startsWith("note:"))).toEqual([]);
    await press(dialog().querySelector<HTMLButtonElement>(".wm-pnotes-btn")!);
    expect(notesList().textContent).toContain("Whole page");
    // pressing its row opens it (there is no marker to jump to)
    await press(byText(notesList(), /Whole page/));
    expect(editor()!.textContent).toContain("Whole page");
    await press(editor()!.querySelector<HTMLButtonElement>('button[aria-label="Close"]')!);
    await press(byText(notesList(), /^Attach to a spot$/));
    await fromFrame({ pin: { x: 1, y: 2, rect: { x: 0, y: 0, w: 1, h: 1 }, anchor: anchor({ tag: "li" }) } });
    expect(notes()[0].anchor).toMatchObject({ tag: "li" });
  });

  it("a note left by voice on the open note's place keeps that place's screen (a declared page)", async () => {
    await open();
    act(() => putNote(LINEAGE, { n: 1, version: 3, anchor: anchor() as PageNote["anchor"], text: "on the limit", screen: { state: "full" }, screenNames: ["Sandbox limit reached"], voices: [], sent: null }));
    await run("show_note", { which: "1" }, spot(1));
    await run("leave_note", { text: "Also bigger" });
    expect(notes().at(-1)).toMatchObject({ text: "Also bigger", screen: { state: "full" }, screenNames: ["Sandbox limit reached"] });
  });

  it("a whole-page note is sent to the agent as 'Whole page', without any page data", async () => {
    await open();
    await run("leave_note", { text: "The colours are too loud" });
    await run("send_notes", { which: "all" });
    expect(bodies()[0][0].text).toContain("Whole page\n   Note: The colours are too loud");
    expect(bodies()[0][0].text).not.toContain("```page-provided\n");
  });

  it("a note left while one is open, or a spot is marked, goes on its place and leaves what is being typed", async () => {
    putNote(LINEAGE, note(1));
    await open();
    await run("show_note", { which: "first" }, spot(1));
    await type(editor()!.querySelector("textarea")!, "half a thought");
    await run("leave_note", { text: "Also bigger" });
    expect(notes()[1]).toMatchObject({ text: "Also bigger", anchor: anchor() });
    expect(editor()!.querySelector("textarea")!.value).toBe("half a thought");
  });

  it("show_note: last from note 1 is note 3; next, previous and a number; none, and no such number", async () => {
    await open();
    expect(await run("show_note", { which: "first" })).toMatchObject({ ok: false, code: "nothing_there" });
    act(() => [1, 2, 3].forEach((n) => putNote(LINEAGE, note(n))));
    await flush();
    await fromFrame({ placed: { results: [1, 2, 3].map((n) => ({ key: `note:${n}`, how: "path", x: 1, y: 1 })) } });
    expect(await run("show_note", { which: "first" }, spot(1))).toEqual({ ok: true, data: { n: 1, text: "note 1" } });
    expect(editor()!.querySelector("textarea")!.value).toBe("note 1");
    expect(await run("show_note", { which: "last" }, spot(3))).toEqual({ ok: true, data: { n: 3, text: "note 3" } });
    expect(editor()!.querySelector("textarea")!.value).toBe("note 3");
    expect(await run("show_note", { which: "previous" }, spot(2))).toMatchObject({ data: { n: 2 } });
    expect(await run("show_note", { which: "next" }, spot(3))).toMatchObject({ data: { n: 3 } });
    expect(await run("show_note", { which: "next" })).toMatchObject({ ok: false, code: "not_found" });
    expect(await run("show_note", { which: "5" })).toMatchObject({ ok: false, code: "not_found" });
    expect(getPageNotesOnScreen()).toMatchObject({ current: 3 });
  });

  it("does not replace or send a note with words not added yet", async () => {
    putNote(LINEAGE, note(1));
    putNote(LINEAGE, note(2));
    await open();
    await run("show_note", { which: "first" }, spot(1));
    await type(editor()!.querySelector("textarea")!, "unsaved words");
    expect(await run("show_note", { which: "2" })).toMatchObject({ ok: false, code: "ambiguous" });
    expect(await run("send_notes", { which: "all" })).toMatchObject({ ok: false, code: "ambiguous" });
    expect(bodies()).toEqual([]);
    expect(editor()!.querySelector("textarea")!.value).toBe("unsaved words");
  });

  it("sends nothing while a new note has words not added yet; an editor with nothing typed doesn't block", async () => {
    putNote(LINEAGE, note(1));
    await open();
    await press(dialog().querySelector<HTMLButtonElement>(".wm-pnotes-btn")!);
    await press(notesList().querySelector<HTMLButtonElement>(".wm-pn-add")!);
    await fromFrame({ pin: { x: 1, y: 2, rect: { x: 0, y: 0, w: 1, h: 1 }, anchor: anchor({ tag: "li" }) } });
    await type(editor()!.querySelector("textarea")!, "make it blue");
    for (const which of [[1], "all"] as const) expect(await run("send_notes", { which })).toMatchObject({ ok: false, code: "ambiguous" });
    expect(bodies()).toEqual([]);
    expect(editor()!.querySelector("textarea")!.value).toBe("make it blue");
    await type(editor()!.querySelector("textarea")!, "");
    expect(await run("send_notes", { which: [1] })).toMatchObject({ ok: true });
  });

  it("two sends that learn where a note goes at different speeds send it once", async () => {
    putNote(LINEAGE, note(1));
    const target = boxMocks(new Set()).artifactsFeedbackTarget as (a: object) => Promise<unknown>;
    const answers: Array<() => void> = [];
    let hold = false;
    await open({ artifactsFeedbackTarget: (a: object) => (hold ? new Promise((ok) => answers.push(() => void target(a).then(ok))) : target(a)) });
    hold = true;
    let late!: Promise<DidResult>;
    let early!: Promise<DidResult>;
    await act(async () => {
      late = runWindowCommand("send_notes", { which: "all" });
      early = runWindowCommand("send_notes", { which: "all" });
    });
    await act(async () => void answers[1]());
    await flush();
    expect(await early).toMatchObject({ ok: true });
    await act(async () => void answers[0]());
    await flush();
    expect(await late).toMatchObject({ ok: false, code: "nothing_there" });
    expect(bodies()).toHaveLength(1);
  });

  it("send_notes counts only what really went: a note the box refused is left out", async () => {
    await open();
    await act(async () => {
      putNote(LINEAGE, note(1));
      putNote(LINEAGE, note(2));
    });
    // (the box's refusal, as the store shows it)
    getPageNotes(LINEAGE)[1].refused = "no";
    expect(await run("send_notes", { which: "all" })).toEqual({ ok: true, data: { count: 1 } });
    expect(bodies()).toHaveLength(1);
  });

  it("send_notes sends exactly the notes named: the others stay drafts and the typed text is neither sent nor cleared", async () => {
    [1, 2, 3].forEach((n) => putNote(LINEAGE, note(n)));
    setDraft(LINEAGE, "my half-written message");
    await open();
    expect(await run("send_notes", { which: [2] })).toEqual({ ok: true, data: { count: 1 } });
    expect(bodies()).toHaveLength(1);
    expect(bodies()[0][0].text).toContain("Note: note 2");
    expect(bodies()[0][0].text).not.toMatch(/note 1|note 3|half-written/);
    expect(notes().map((n) => n.sent !== null)).toEqual([false, true, false]);
    expect(getDraft(LINEAGE)).toBe("my half-written message");
    expect(await run("send_notes", { which: [2] })).toMatchObject({ ok: false, code: "nothing_there" });
    expect(await run("send_notes", { which: [9] })).toMatchObject({ ok: false, code: "not_found" });
    expect(bodies()).toHaveLength(1);
  });

  it("a failed send says why and keeps the draft; trying again is the same message", async () => {
    putNote(LINEAGE, note(1));
    const ids: string[] = [];
    let fail = true;
    await open({
      artifactsSendFeedback: ({ messageId }: { messageId: string }) => {
        ids.push(messageId);
        return fail ? Promise.reject(new Error("the box is offline")) : Promise.resolve(SENT);
      },
    });
    const out = await run("send_notes", { which: "all" });
    expect(out).toMatchObject({ ok: false, code: "failed", message: expect.stringContaining("the box is offline") });
    expect(notes()[0].sent).toBeNull();
    fail = false;
    expect(await run("send_notes", { which: "all" })).toMatchObject({ ok: true });
    expect(ids[1]).toBe(ids[0]);
  });

  it("a `do` the box repeats sends once", async () => {
    putNote(LINEAGE, note(1));
    await open();
    const call = fakeCall({ command: runWindowCommand });
    await act(async () => {
      await startCall();
      call.answer();
    });
    await act(async () => {
      call.box({ t: "do", id: "d1", name: "send_notes", args: { which: "all" } });
      call.box({ t: "do", id: "d1", name: "send_notes", args: { which: "all" } });
    });
    await flush();
    expect(bodies()).toHaveLength(1);
    expect(call.ofType("did")).toEqual([{ t: "did", id: "d1", ok: true, data: { count: 1 } }]);
  });

  it("tells the box the notes on the page, newest 30, long ones cut before a number or address that would be halved", async () => {
    for (let n = 1; n <= 31; n++) putNote(LINEAGE, note(n));
    putNote(LINEAGE, note(31, { text: `${"word ".repeat(38)}call 06 12 34 56 78 now` }));
    markSent(LINEAGE, [notes()[1]], 3);
    await open();
    const on = getPageNotesOnScreen()!;
    expect(on.current).toBeNull();
    expect(on.notes.map((n) => n.n)).toEqual(Array.from({ length: 30 }, (_, i) => i + 2));
    expect(on.notes[0]).toEqual({ n: 2, text: "note 2", sent: true });
    expect(screenOf(null, rowOf(3), false, null, on).page).toMatchObject({ current: null, notes: on.notes });
    const long = on.notes.at(-1)!.text;
    expect(long.length).toBeLessThanOrEqual(200);
    expect(long).toMatch(/word call…$/);
  });

  it("with the panel closed a note command says no page is open, and saves nothing", async () => {
    await open();
    noteScreen({ view: { page: "home" }, page: null, window: null, draftId: null });
    expect(await run("leave_note", { text: "hello" })).toMatchObject({ ok: false, message: "No page is open." });
    expect(notes()).toEqual([]);
  });
});
