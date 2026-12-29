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
  beforeEach(() => {
    resetStore();
    resetBoxCapabilities();
    resetDraftsForTest();
    resetNotesForTest();
    resetHistoryForTest();
    setPageTools(true);
    main.length = 0;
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
    ({ api } = installMockApi({ artifactsGet: ({ id }: { id: string }) => Promise.resolve(got(Number(id.slice(-1)) as N)), ...boxMocks(new Set()) }));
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
});
