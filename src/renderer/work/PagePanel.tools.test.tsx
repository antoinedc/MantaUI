// @vitest-environment jsdom
// The app's half of the editing tools (visual mockups T6), switch on, with a scripted frame speaking P1.2.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import type { ArtifactGet } from "../../shared/workTypes";
import { installMockApi, mount, resetStore, type Harness } from "../testHarness";
import { resetBoxCapabilities } from "../hooks/useBoxCapabilities";
import { resetDraftsForTest } from "./pageDraftStore";
import { getPageNotes, putNote, resetNotesForTest } from "./pageNotesStore";
import { closeArtifactPage } from "./pagePanelStore";
import { PagePanel } from "./PagePanel";
import { setPageTools } from "./pageTools";
import { resetHistoryForTest } from "./usePageTools";
import { boxMocks, byText, dialog, frame, installPageShims, opener, presser, rowOf, URLS, type N } from "./pagePanelTestKit";

beforeAll(() => installPageShims(() => {}));
const LINE = "lin_tools";
const got = (n: N): ArtifactGet => ({
  row: rowOf(n), context: null, availability: "available",
  page: { url: URLS[n], lineage: LINE, version: n, latestId: "art_p3", versions: [3, 2, 1].map((v) => ({ id: `art_p${v}`, version: v, createdAt: 1 })), feedback: [] },
});
const target = (path = "body > button") => ({ anchor: { tag: "button", path, text: "Start", quote: { exact: "Start", prefix: "", suffix: "" }, ox: 0, oy: 0 }, name: "Button “Start”", board: "A", shape: "button", screen: null, view: { w: 800, h: 600 } });
const resize = (seq: number, w = 274, path?: string) => ({ edit: { seq, target: target(path), set: { size: { from: { w: 290, h: 40 }, to: { w } } } } });

describe("editing tools in the page panel", () => {
  let h: Harness | null = null;
  let api: ReturnType<typeof installMockApi>["api"];
  let said: any[] = [];
  const main: boolean[] = [];
  let over: Record<string, unknown> = {};
  beforeEach(() => {
    resetStore();
    resetBoxCapabilities();
    resetDraftsForTest();
    resetNotesForTest();
    resetHistoryForTest();
    setPageTools(true);
    main.length = 0;
    over = {};
  });
  afterEach(() => {
    h?.unmount();
    h = null;
    closeArtifactPage();
    setPageTools(false);
    (window as any).__mantaPreload = null;
  });
  const flush = async () => {
    await h!.flush();
    await h!.flush();
  };
  const press = presser(flush);
  const from = async (data: unknown) => {
    await act(async () => void window.dispatchEvent(new MessageEvent("message", { data, source: frame().contentWindow })));
    await flush();
  };
  const last = () => said.filter((m) => m.mantaTools).at(-1).mantaTools;
  const bar = (label: string) => dialog().querySelector<HTMLButtonElement>(`.wm-pbar button[aria-label="${label}"]`);
  const notes = () => getPageNotes(LINE);
  const open = async (n: N = 3, boards = 2) => {
    ({ api } = installMockApi({ artifactsGet: ({ id }: { id: string }) => Promise.resolve(got(Number(id.slice(-1)) as N)), ...boxMocks(new Set()), ...over }));
    (window as any).__mantaPreload = { setPageCommentMode: async (on: boolean) => void main.push(on) };
    h = mount(<PagePanel />);
    await flush();
    await opener(flush)(rowOf(n));
    said = [];
    vi.spyOn(frame().contentWindow!, "postMessage").mockImplementation(((m: any) => void said.push(m)) as never);
    await act(async () => void frame().dispatchEvent(new Event("load")));
    await flush();
    if (boards >= 0) await from({ canvas: { v: 1, boards, narrow: false, full: false, zoom: true } });
  };

  it("tells main first, takes an edit for the tool that is on, sends the list back and undoes it", async () => {
    await open();
    expect(dialog().querySelector(".wm-pcomposer")).toBeNull();
    await from(resize(1));
    expect(notes()).toHaveLength(0); // Use is on
    await from({ tool: { ask: "move" } });
    expect(main).toEqual([true]);
    await from(resize(2));
    expect(last()).toMatchObject({ tool: "move", can: "all", ack: 2, changes: [{ edits: { size: { to: { w: 274 } } } }] });
    await from(resize(3, 260));
    expect(notes()).toHaveLength(1);
    await press(bar("Undo"));
    expect(last().changes[0].edits.size.to.w).toBe(274);
    await press(bar("Redo"));
    expect(last().changes[0].edits.size.to.w).toBe(260);
  });

  it("undo leaves what another device added in between", async () => {
    await open();
    await from({ tool: { ask: "move" } });
    await from(resize(1));
    await act(async () => putNote(LINE, { n: 9, version: 3, on: "art_p3", anchor: null, text: "from the other device", voices: [], sent: null }));
    await press(bar("Undo"));
    expect(notes().map((n) => n.text)).toEqual(["from the other device"]);
  });

  it("refuses edits on an older version and offers only what works there", async () => {
    await open(2);
    await from({ tool: { ask: "move" } });
    await from(resize(1));
    expect(notes()).toHaveLength(0);
    expect(last()).toMatchObject({ can: "old", tool: "use", ack: 1 });
  });

  it("comments on the whole mockup, never posts the words to the page, and Send makes one message", async () => {
    await open();
    await from({ tool: { ask: "move" } });
    await from(resize(1));
    await from({ tool: { ask: "comment" } });
    await from({ note: { target: null, x: 5, y: 5 } });
    const pop = dialog().querySelector("dialog.wm-pnote-pop")!;
    expect(pop.querySelector(".wm-pnote-t")!.textContent).toBe("Comment");
    const box = pop.querySelector("textarea")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, "SECRET calmer overall");
      box.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await press(byText(pop, /^Done$/));
    expect(JSON.stringify(said)).not.toContain("SECRET");
    expect(bar("2 changes")).not.toBeNull();
    await press(byText(dialog().querySelector(".wm-pbar")!, /^Send$/));
    const calls = api.calls.artifactsSendFeedback as Array<[{ text: string }]>;
    expect(calls).toHaveLength(1);
    const text = calls[0][0].text;
    expect(text.indexOf("SECRET calmer overall")).toBeLessThan(text.indexOf("Notes pinned"));
    expect(text).toContain("size: wide 290 -> 274 px");
    expect(notes().every((n) => n.sent)).toBe(true);
  });

  it("an old box's page never answers: today's Add a note", async () => {
    await open(3, -1);
    await act(async () => void (await new Promise((ok) => setTimeout(ok, 1600))));
    expect(bar("Add a note")).not.toBeNull();
    expect(dialog().querySelector(".wm-pcomposer")).not.toBeNull();
  });

  it("lists a draft from an older version under Made on v2, without a preview, and still sends it", async () => {
    await act(async () => putNote(LINE, { n: 1, version: 2, on: "art_p2", anchor: target().anchor, target: target(), edits: { gone: true }, text: "", voices: [], sent: null }));
    await open();
    expect([...dialog().querySelectorAll(".wm-pn-sec")].map((e) => e.textContent)).toContain("Made on v2");
    expect(last().changes).toEqual([]);
    await press(byText(dialog().querySelector(".wm-pbar")!, /^Send$/));
    expect((api.calls.artifactsSendFeedback as Array<[{ text: string }]>)[0][0].text).toContain("(written on v2)");
  });

  it("a click outside a mockup's comment keeps the typed words, as does opening another; an empty one keeps nothing", async () => {
    await open();
    await from({ tool: { ask: "comment" } });
    const pop = () => dialog().querySelector<HTMLDialogElement>("dialog.wm-pnote-pop")!;
    const write = async (words: string) =>
      act(async () => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(pop().querySelector("textarea")!, words);
        pop().querySelector("textarea")!.dispatchEvent(new Event("input", { bubbles: true }));
      });
    const outside = async () => {
      await act(async () => void pop().hidePopover());
      await flush();
    };
    await from({ note: { target: null, x: 5, y: 5 } });
    await outside();
    expect(notes()).toHaveLength(0);
    await from({ note: { target: null, x: 5, y: 5 } });
    await write("whole");
    await outside();
    expect(pop()).toBeNull();
    await from({ note: { target: target(), x: 9, y: 9 } });
    await write("button");
    await from({ note: { target: target("body > p"), x: 20, y: 20 } });
    expect(notes().map((n) => n.text)).toEqual(["whole", "button"]);
  });

  it("switch off: the frame is told none and an edit does nothing", async () => {
    setPageTools(false);
    await open();
    await from({ tool: { ask: "move" } });
    await from(resize(1));
    expect(last()).toMatchObject({ can: "none", tool: "use", changes: [] });
    expect(notes()).toHaveLength(0);
    expect(bar("Add a note")).not.toBeNull();
  });

  // ---- what is being typed when the person sends, closes or switches version ------------------------------------------------------------------------------------
  const typed = (seq: number, to: string, path = "body > h2") => ({ edit: { seq, target: target(path), set: { text: { from: "Old", to } } } });
  /** A mockup with Text on and one change already waiting (so that Send is there). */
  const typing = async () => {
    await open();
    await from({ tool: { ask: "text" } });
    await from(typed(1, "First", "body > p"));
    said = [];
  };
  const asked = () => said.map((m) => m.mantaTools?.do).find((d) => d?.kind === "settle");
  const close = () => dialog().querySelector<HTMLButtonElement>(".wm-sheet-x")!;
  const shut = () => !dialog().open && dialog().querySelector("iframe") === null;
  const sent = () => (api.calls.artifactsSendFeedback ?? []) as Array<[{ text: string }]>;
  const sendButton = () => byText(dialog().querySelector(".wm-pbar")!, /^Send$/);
  /** Press with the clock faked, then let each of `steps` ms pass, checking after it. */
  const silent = async (el: HTMLElement, steps: Array<[ms: number, then: () => void]>) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    try {
      await act(async () => void el.click());
      for (const [ms, then] of steps) {
        await act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
        then();
      }
    } finally {
      vi.useRealTimers();
    }
  };

  it("Send waits for the words being typed and puts them in the message", async () => {
    await typing();
    await press(sendButton());
    expect(asked()).toBeDefined();
    expect(sent()).toHaveLength(0);
    await from(typed(2, "Typed title"));
    await from({ settled: asked().seq });
    expect(sent()).toHaveLength(1);
    expect(sent()[0]![0].text).toContain("Typed title");
  });

  it("Send goes on after 1 s when the page doesn't answer", async () => {
    await typing();
    await silent(sendButton()!, [
      [999, () => expect(sent()).toHaveLength(0)],
      [1, () => expect(sent()).toHaveLength(1)],
    ]);
  });

  it("× waits for the words being typed, then closes", async () => {
    await typing();
    await press(close());
    expect(dialog().querySelector("iframe")).not.toBeNull();
    await from(typed(2, "Closed title"));
    await from({ settled: asked().seq });
    await flush();
    expect(notes().map((n) => n.edits?.text?.to)).toContain("Closed title");
    await vi.waitFor(() => expect(shut()).toBe(true));
  });

  it("× closes after 1 s when the page doesn't answer, and at once with Use on", async () => {
    await typing();
    await silent(close(), [
      [999, () => expect(dialog().querySelector("iframe")).not.toBeNull()],
      [1, () => expect(dialog().open).toBe(false)],
    ]);
    await act(async () => void closeArtifactPage());
    await flush();
    await opener(flush)(rowOf(2));
    said = [];
    await press(close());
    expect(asked()).toBeUndefined();
    await vi.waitFor(() => expect(shut()).toBe(true));
  });

  it("switching version waits for the words being typed", async () => {
    await typing();
    const before = frame().src;
    await press(byText(dialog().querySelector(".wm-pvers")!, /^v2/));
    expect(frame().src).toBe(before);
    await from(typed(2, "Kept on v3"));
    await from({ settled: asked().seq });
    expect(notes().find((n) => n.edits?.text?.to === "Kept on v3")?.on).toBe("art_p3");
    expect(frame().src).not.toBe(before);
  });

  it("words that arrive after a newer version or a send stay as a change waiting; other edits are still refused", async () => {
    let done!: (v: unknown) => void;
    over.artifactsSendFeedback = () => new Promise((r) => (done = r));
    await typing();
    await press(sendButton());
    await from({ settled: asked().seq });
    await from(typed(2, "Arrived late"));
    await from(resize(3, 111, "body > a"));
    await act(async () => void done({ ok: true, delivery: "continue", agent: "a", agentName: "A", number: 1 }));
    await flush();
    expect(notes().filter((n) => !n.sent).map((n) => n.edits?.text?.to)).toEqual(["Arrived late"]);
  });

  it("keeps the panel open, saying why, when the words can't be kept", async () => {
    await typing();
    await act(async () => {
      for (let i = 2; i <= 100; i++) putNote(LINE, { id: `chg_${String(i).padStart(16, "0")}`, on: "art_p3", n: i, version: 3, anchor: null, text: "x", voices: [], sent: null });
    });
    await press(close());
    await from(typed(2, "One too many"));
    await from({ settled: asked().seq });
    await flush();
    expect(dialog().open).toBe(true);
    expect(dialog().textContent).toContain("already has 100 changes waiting");
    said = [];
    await press(close());
    await from({ settled: asked().seq });
    await vi.waitFor(() => expect(shut()).toBe(true));
  });

  // ---- Esc ---------------------------------------------------------------------------------------------------------------------------------------------------
  const pinsSaid = () => said.filter((m) => m.mantaPins).at(-1)?.mantaPins;

  it("says whether the list is open, and an Esc from the page closes it and leaves the keys in the page", async () => {
    await open();
    await from({ tool: { ask: "move" } });
    expect(pinsSaid()).toMatchObject({ show: true, open: false });
    await press(bar("Notes") ?? dialog().querySelector(".wm-pbar button[popovertarget].wm-pnotes-btn") ?? byText(dialog().querySelector(".wm-pbar")!, /change|Note/));
    expect(pinsSaid()).toMatchObject({ open: true });
    const focused = vi.spyOn(HTMLElement.prototype, "focus");
    await from({ esc: true });
    expect(pinsSaid()).toMatchObject({ open: false });
    expect(focused).not.toHaveBeenCalled();
    focused.mockRestore();
  });

  it("closing a mockup's comment gives the keys back to the page", async () => {
    await open();
    await from({ tool: { ask: "comment" } });
    await from({ note: { target: target(), x: 5, y: 5 } });
    expect(pinsSaid()).toMatchObject({ open: true });
    const focused = vi.spyOn(frame(), "focus");
    await from({ esc: true });
    expect(pinsSaid()).toMatchObject({ open: false });
    expect(focused).toHaveBeenCalled();
  });

  it("after Undo or Redo pressed in the head, Esc goes to the mockup, not to the panel", async () => {
    await open();
    await from({ tool: { ask: "move" } });
    await from(resize(1));
    await from(resize(2, 260));
    const inPage = vi.spyOn(frame(), "focus");
    const esc = async () => {
      const e = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
      await act(async () => void (document.activeElement ?? document.body).dispatchEvent(e));
      return e.defaultPrevented;
    };
    // by pointer: the keys go back to the mockup at once
    await act(async () => void bar("Undo")!.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 })));
    expect(inPage).toHaveBeenCalledTimes(1);
    // by keyboard: the button keeps them, and the Esc that follows is not the panel's
    bar("Redo")!.focus();
    await press(bar("Redo"));
    expect(inPage).toHaveBeenCalledTimes(1);
    expect(await esc()).toBe(true);
    expect(inPage).toHaveBeenCalledTimes(2);
    expect(dialog().open).toBe(true);
  });

  const clickByMouse = async (el: Element) => {
    await act(async () => void el.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 })));
    await flush();
  };
  const escIn = async () => {
    const e = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    await act(async () => void (document.activeElement ?? document.body).dispatchEvent(e));
    return e.defaultPrevented;
  };
  const fullButton = () => dialog().querySelector<HTMLButtonElement>(".wm-pbar .wm-pfull")!;
  const presses = () => said.map((m) => m.mantaTools?.do?.kind).filter((k) => k === "full" || k === "unfull");
  const isFull = (full: boolean) => from({ canvas: { v: 1, boards: 2, narrow: false, full, zoom: true } });

  it("Full size pressed with the mouse hands the keys to the mockup, and Esc there leaves full size, not the panel", async () => {
    await open();
    const inPage = vi.spyOn(frame(), "focus");
    await clickByMouse(fullButton());
    expect(inPage).toHaveBeenCalledTimes(1);
    await isFull(true);
    await from({ esc: true });
    expect(presses()).toEqual(["full", "unfull"]);
    expect(dialog().open).toBe(true);
    await isFull(false);
    await from({ esc: true });
    expect(presses()).toEqual(["full", "unfull"]);
  });

  it("an Esc from the page closes what is open before it leaves full size", async () => {
    await open();
    await from({ tool: { ask: "move" } });
    await from(resize(1));
    await isFull(true);
    await press(bar("1 change"));
    await act(async () => void dialog().querySelector("dialog.wm-pnotes")!.dispatchEvent(Object.assign(new Event("toggle"), { newState: "open" })));
    await from({ esc: true });
    expect(presses()).toEqual([]);
    await from({ esc: true });
    expect(presses()).toEqual(["unfull"]);
  });

  it("Full size pressed by keyboard keeps the focus, and the next Esc goes to the mockup", async () => {
    await open();
    const inPage = vi.spyOn(frame(), "focus");
    fullButton().focus();
    await press(fullButton());
    expect(inPage).not.toHaveBeenCalled();
    expect(await escIn()).toBe(true);
    expect(inPage).toHaveBeenCalledTimes(1);
    expect(dialog().open).toBe(true);
  });

  it("Send pressed with the mouse or by keyboard leaves Esc with the mockup", async () => {
    await open();
    await from({ tool: { ask: "move" } });
    await from(resize(1));
    const inPage = vi.spyOn(frame(), "focus");
    await clickByMouse(sendButton()!);
    expect(inPage).toHaveBeenCalledTimes(1);
    await from({ tool: { ask: "move" } });
    await from(resize(2, 200, "body > p"));
    sendButton()!.focus();
    await press(sendButton());
    expect(inPage).toHaveBeenCalledTimes(1);
    // the list that opened by itself closes first
    await act(async () => void dialog().querySelector<HTMLElement>("dialog.wm-pnotes")!.hidePopover());
    await flush();
    (document.activeElement as HTMLElement | null)?.blur();
    expect(await escIn()).toBe(true);
    expect(inPage).toHaveBeenCalledTimes(2);
    expect(dialog().open).toBe(true);
  });

  it("switch off: today's note box still drops typed words when dismissed", async () => {
    setPageTools(false);
    await open(3, -1);
    await press(bar("Add a note"));
    await from({ pin: { x: 5, y: 5, rect: { x: 0, y: 0, w: 10, h: 10 }, anchor: target().anchor } });
    const pop = () => dialog().querySelector<HTMLDialogElement>("dialog.wm-pnote-pop");
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(pop()!.querySelector("textarea")!, "typed but dropped");
      pop()!.querySelector("textarea")!.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => void pop()!.hidePopover());
    await flush();
    expect(pop()).toBeNull();
    expect(notes()).toHaveLength(0);
  });

  it("switch off: nothing says `open`, and × closes at once", async () => {
    setPageTools(false);
    await open(3, -1);
    expect(said.filter((m) => m.mantaPins).some((m) => "open" in m.mantaPins)).toBe(false);
    await press(close());
    expect(asked()).toBeUndefined();
    await vi.waitFor(() => expect(shut()).toBe(true));
  });
});
