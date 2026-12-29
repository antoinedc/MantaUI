// @vitest-environment jsdom
// The check of a new version (visual mockups T7b): a fake frame answers the P1.6 contract, and a fake box decides outcomes with the box's own `outcomeOf`.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { outcomeOf, type Found, type PageChange, type PageChangesDoc } from "../../shared/pageChanges.mjs";
import type { ArtifactGet } from "../../shared/workTypes";
import { installMockApi, mount, resetStore, type Harness } from "../testHarness";
import { resetBoxCapabilities } from "../hooks/useBoxCapabilities";
import { resetDraftsForTest } from "./pageDraftStore";
import { resetNotesForTest } from "./pageNotesStore";
import { closeArtifactPage } from "./pagePanelStore";
import { PagePanel } from "./PagePanel";
import { setPageTools } from "./pageTools";
import { resetHistoryForTest } from "./usePageTools";
import { boxMocks, byText, dialog, installPageShims, opener, pageGot, presser, rowOf, type N } from "./pagePanelTestKit";

beforeAll(() => installPageShims(() => {}));
const LINE = "lin_check";
const VIEW = { w: 800, h: 600 };
const id = (n: number) => `chg_${String(n).padStart(16, "0")}`;
const target = (name: string, over: object = {}) => ({ anchor: { tag: "button", path: "body > button", text: "Start", quote: { exact: "SECRETQUOTE", prefix: "", suffix: "" }, ox: 0, oy: 0 }, name, board: "A", shape: "button", screen: null, view: VIEW, ...over });
/** A change made and sent on v2, unless `over` says otherwise. */
const change = (n: number, over: Partial<PageChange> = {}): PageChange => ({
  id: id(n), n, on: "art_p2", version: 2, target: target(`Button “${n}”`), text: "", voices: [],
  edits: { size: { from: { w: 290, h: 40 }, to: { w: 274 } } }, draw: null, state: "sent", sent: { on: "art_p2", version: 2, at: 1 }, outcome: null, rev: 1, ...over,
});

describe("checking a new version", () => {
  let h: Harness | null = null;
  let api: ReturnType<typeof installMockApi>["api"];
  let doc: PageChangesDoc;
  let answers: { n: number; text: string }[] | undefined;
  let saveFails = false;
  let lost = false; // the older version can't be read any more
  let said: any[] = [];

  beforeEach(() => {
    resetStore();
    resetBoxCapabilities();
    resetDraftsForTest();
    resetNotesForTest();
    resetHistoryForTest();
    setPageTools(true);
    saveFails = false;
    lost = false;
    answers = undefined;
    said = [];
  });
  afterEach(() => {
    h?.unmount();
    h = null;
    closeArtifactPage();
    setPageTools(false);
  });

  const got = (n: N): ArtifactGet => pageGot(LINE, n, answers);
  const flush = async () => {
    await h!.flush();
    await h!.flush();
  };
  const press = presser(flush);
  const frames = () => [...dialog().querySelectorAll("iframe")];
  const shownFrame = () => dialog().querySelector<HTMLIFrameElement>("iframe.wm-pframe")!;
  const hidden = () => dialog().querySelector<HTMLIFrameElement>(".wm-pcheck iframe");
  const from = async (frame: HTMLIFrameElement, data: unknown) => {
    await act(async () => void window.dispatchEvent(new MessageEvent("message", { data, source: frame.contentWindow })));
    await flush();
  };
  const checks = () => said.filter((m) => m.mantaCheck).map((m) => m.mantaCheck);
  const loadHidden = async () => {
    const frame = hidden()!;
    vi.spyOn(frame.contentWindow!, "postMessage").mockImplementation(((m: any) => void said.push(m)) as never);
    await act(async () => void frame.dispatchEvent(new Event("load")));
    await flush();
  };
  const answer = async (results: Found[], seq = checks().at(-1).seq) => from(hidden()!, { checked: { seq, results } });
  const stored = () => (api.calls.artifactsPageChangesChecked ?? []) as Array<[{ id: string; results: Found[] }]>;
  const rows = () => [...dialog().querySelectorAll(".wm-pn-b")].map((e) => e.textContent ?? "");
  const list = () => dialog().querySelector("dialog.wm-pnotes")!.textContent ?? "";
  const bar = () => dialog().querySelector(".wm-pbar")!;

  const open = async (changes: PageChange[], n: N = 3, boards = 2) => {
    doc = { v: 1, lineage: LINE, rev: 1, changes, sentLine: null };
    ({ api } = installMockApi({
      ...boxMocks(new Set()),
      apiVersion: () => Promise.resolve({ capabilities: ["page-changes-1"] }),
      artifactsGet: (i: { id: string }) => (lost ? Promise.reject(new Error("down")) : Promise.resolve(got(Number(i.id.slice(-1)) as N))),
      artifactsPageChanges: () => Promise.resolve(doc),
      onPageChanges: () => () => {},
      artifactsPageChangesChecked: ({ id: on, results }: { id: string; results: Found[] }) => {
        if (saveFails) return Promise.reject(new Error("down"));
        const version = Number(on.slice(-1));
        doc = { ...doc, rev: doc.rev + 1, changes: doc.changes.map((c) => {
          const f = results.find((r) => r.id === c.id);
          return f ? { ...c, outcome: { on, version, at: 2, ...outcomeOf(c, f) } } : c;
        }) };
        return Promise.resolve(doc);
      },
    }));
    h = mount(<PagePanel />);
    await flush();
    await opener(flush)(rowOf(n));
    await act(async () => void shownFrame().dispatchEvent(new Event("load")));
    await flush();
    await from(shownFrame(), { canvas: { v: 1, boards, narrow: false, full: false, zoom: true } });
  };

  it("loads the latest version once more behind the page, out of reach, and asks it to measure", async () => {
    await open([change(1)]);
    const frame = hidden()!;
    expect(frames()).toHaveLength(2);
    expect(frame.src).toBe(shownFrame().src);
    expect(frame.getAttribute("sandbox")).toBe("allow-scripts");
    expect(frame.hasAttribute("inert")).toBe(true);
    expect(frame.getAttribute("aria-hidden")).toBe("true");
    expect(frame.tabIndex).toBe(-1);
    expect([frame.style.width, frame.style.height]).toEqual(["800px", "600px"]);
    await loadHidden();
    expect(checks()).toEqual([{ v: 1, seq: expect.any(Number), views: [], jobs: [{ id: id(1), target: target("Button “1”"), edits: change(1).edits }] }]);
    expect(said.every((m) => m.mantaCheck)).toBe(true); // no pins, no tools
  });

  it("hands the keys back when the checking page takes them", async () => {
    await open([change(1)]);
    await loadHidden();
    shownFrame().focus();
    await act(async () => void (await new Promise((ok) => setTimeout(ok, 120))));
    hidden()!.focus();
    await act(async () => void (await new Promise((ok) => setTimeout(ok, 120))));
    expect(document.activeElement).toBe(shownFrame());
    // taken right before the answer
    hidden()!.focus();
    await answer([{ id: id(1), how: "id", size: { w: 274, h: 40 } }]);
    expect(document.activeElement).toBe(shownFrame());
  });

  it("drops a link request, a wrong seq and a malformed answer; stores the right one and says what became of it", async () => {
    answers = [{ n: 1, text: "The row sets its own width." }];
    await open([change(1)]);
    await loadHidden();
    const preload = vi.fn();
    (window as any).__mantaPreload = { openPageLink: preload };
    await from(hidden()!, { open: "https://example.com/" });
    (window as any).__mantaPreload = null;
    expect(preload).not.toHaveBeenCalled();
    await answer([{ id: id(1), how: "id", size: { w: 290, h: 40 } }], checks()[0].seq + 1);
    await from(hidden()!, { checked: { seq: checks()[0].seq, results: [{ id: id(1), how: "maybe" }] } });
    expect(stored()).toHaveLength(0);
    await answer([{ id: id(1), how: "id", size: { w: 290, h: 40 } }]);
    expect(stored()).toEqual([[{ id: "art_p3", results: [{ id: id(1), how: "id", size: { w: 290, h: 40 } }] }]]);
    expect(hidden()).toBeNull();
    expect(rows()[0]).toContain("Still open: you asked for 274 px wide, v3 measures 290 px wide.@product-designer: The row sets its own width.");
    expect(dialog().querySelector(".wm-pn-o")!.getAttribute("data-tone")).toBe("open");
    expect(dialog().querySelector(".wm-pn-row .wm-pn-n")!.getAttribute("data-tone")).toBe("unplaced");
    expect(list()).toContain("Checked as built, without your previews: 1 not met.");
    expect(bar().textContent).toContain("v3 · 1 answer");
  });

  it("words every kind of outcome, and only built looks resolved", async () => {
    const place = { from: { in: { path: "body" }, before: null }, to: { in: { path: "body" }, before: null }, order: [], at: 0, words: "first in Body, before List", seq: 1, stuck: false };
    await open([
      change(1),
      change(2, { edits: { place } }),
      change(3, { edits: { text: { from: "Start a sandbox", to: "Start sandbox" } } }),
      change(4, { edits: { gone: true } }),
      change(5),
      change(6, { edits: null, text: "calmer" }),
      change(7, { edits: null, draw: { kind: "arrow", pts: [[0, 0, 0.5]], dx: 0, dy: 0, about: "from A to B" } }),
      change(8, { edits: { gone: true } }),
    ]);
    await loadHidden();
    // words and drawings are never measured
    expect(checks()[0].jobs.map((j: { id: string }) => j.id)).toEqual([1, 2, 3, 4, 5, 8].map(id));
    await answer([
      { id: id(1), how: "id", size: { w: 275, h: 40 } },
      { id: id(2), how: "id", place: { ok: true, words: "first in Body, before List" } },
      { id: id(3), how: "quote", text: "Start a sandbox" },
      { id: id(4), how: "none", fewer: true },
      { id: id(5), how: "none" },
      { id: id(8), how: "none" },
    ]);
    await loadHidden();
    await answer([{ id: id(4), how: "path" }]);
    const text = rows().join("\n");
    expect(text).toContain("Size built in v3: measured 275 px wide.");
    expect(text).toContain("Moved in v3: found first in Body, before List.");
    expect(text).toContain("Still open: you asked for “Start sandbox”, v3 reads “Start a sandbox”.");
    expect(text).toContain("Deleted in v3: Button “4” is no longer found.");
    expect(text).toContain("Not placed: Button “5” is not in v3, so nothing could be checked.");
    expect(text).toContain("Not checked: a note in words is yours to judge.");
    expect(text).toContain("Not checked: a drawing is a pointer, so only you can judge the answer.");
    expect(text).toContain("Not placed: v3 doesn’t show whether Button “8” was deleted, so nothing could be checked.");
    expect(list()).toContain("Checked as built, without your previews: 3 built as asked, 1 not met, 2 not placed, 2 not checked.");
    expect(dialog().querySelectorAll('.wm-pn-row .wm-pn-n[data-tone="resolved"]')).toHaveLength(3);
    expect(list()).not.toContain("SECRETQUOTE");
    expect(list()).not.toContain("Attach to a spot");
    expect(bar().textContent).toContain("v3 · 8 answers");
  });

  const deleted = (n: number) => change(n, { on: "art_p2", edits: { gone: true } });
  const gone = (n: number): Found => ({ id: id(n), how: "none", fewer: true });

  it("claims a delete only when the version it was made on does not say the same", async () => {
    await open([deleted(1), deleted(2), change(3)]);
    await loadHidden();
    await answer([gone(1), gone(2), { id: id(3), how: "id", size: { w: 274, h: 40 } }]);
    // nothing is stored yet: the version they were made on is asked, about the claimed deletes only
    expect(stored()).toHaveLength(0);
    expect(hidden()!.getAttribute("src")).toContain(got(2).page!.url!);
    await loadHidden();
    expect(checks()[1].jobs.map((j: { id: string }) => j.id)).toEqual([id(1), id(2)]);
    // change 1 is found there; change 2 is already out of sight on it (it shows only after a press)
    await answer([{ id: id(1), how: "path" }, gone(2)]);
    expect(stored()).toEqual([[{ id: "art_p3", results: [gone(1), { id: id(2), how: "none" }, { id: id(3), how: "id", size: { w: 274, h: 40 } }] }]]);
    expect(rows().join("\n")).toContain("Deleted in v3: Button “1” is no longer found.");
    expect(rows().join("\n")).toContain("Not placed: v3 doesn’t show whether Button “2” was deleted");
    expect(hidden()).toBeNull();
  });

  it("an ordinary delete among identical rows, not found on either version, stays claimed", async () => {
    await open([deleted(1)]);
    await loadHidden();
    await answer([gone(1)]);
    await loadHidden();
    await answer([{ id: id(1), how: "none", fewer: false }]);
    expect(stored()[0][0].results).toEqual([gone(1)]);
  });

  it.each([
    ["does not answer", async () => void (await act(async () => void (await vi.advanceTimersByTimeAsync(10_000))))],
    ["answers about nothing", async () => answer([])],
    ["cannot set the screen", async () => answer([{ id: id(1), how: "none", screenFailed: ["state"] }])],
  ])("a delete is not placed when the version it was made on %s", async (_, then) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      await open([deleted(1)]);
      await loadHidden();
      await answer([gone(1)]);
      await loadHidden();
      await then();
      await flush();
      expect(stored()).toEqual([[{ id: "art_p3", results: [{ id: id(1), how: "none" }] }]]);
      expect(list()).not.toContain("Not checked yet");
      expect(hidden()).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("a delete is not placed when the version it was made on cannot be loaded", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await open([deleted(1)]);
    await loadHidden();
    lost = true;
    await answer([gone(1)]);
    expect(stored()).toEqual([[{ id: "art_p3", results: [{ id: id(1), how: "none" }] }]]);
    vi.restoreAllMocks();
  });

  it("says a screen that could not be set", async () => {
    await open([change(1, { target: target("Button “1”", { screen: { state: "full" } }) })]);
    await loadHidden();
    await answer([{ id: id(1), how: "id", size: { w: 274, h: 40 }, screenFailed: ["state"] }]);
    expect(rows()[0]).toContain("Not placed: v3 couldn’t be switched to the screen you changed it on, so nothing could be checked.");
    expect(rows()[0]).not.toContain("built");
  });

  it("tells the shown page how to find an older change, marks only built as resolved, and shows the outcome in the bubble", async () => {
    await open([change(1), change(2, { edits: null, text: "pin words", target: null })]);
    const posted: any[] = [];
    vi.spyOn(shownFrame().contentWindow!, "postMessage").mockImplementation(((m: any) => void posted.push(m)) as never);
    const marks = () => posted.filter((m) => m.mantaPins).at(-1).mantaPins.marks;
    // nothing is known yet: not resolved
    await from(shownFrame(), { placed: { results: [] } });
    await press(bar().querySelector(".wm-pnotes-btn"));
    expect(marks()[0]).toMatchObject({ state: "sent", label: "Note 1, sent, not checked" });
    await loadHidden();
    await answer([{ id: id(1), how: "id", size: { w: 274, h: 40 } }]);
    expect(marks()).toEqual([expect.objectContaining({ n: 1, state: "resolved", label: "Note 1, built in v3", find: { id: id(1), target: target("Button “1”"), edits: change(1).edits } })]);
    await from(shownFrame(), { spot: { key: "note:1", x: 4, y: 4 } });
    expect(dialog().querySelector("dialog.wm-pnote-pop")!.textContent).toContain("Size built in v3: measured 274 px wide.");
    // the same name as in the list, not "Free pin"
    expect(dialog().querySelector("dialog.wm-pnote-pop .wm-pnote-t")!.textContent).toBe("Button “1”");
  });

  it("no answer in 10 s: says so, stores nothing, removes the frame, and the next opening tries again", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      await open([change(1)]);
      await loadHidden();
      await act(async () => void (await vi.advanceTimersByTimeAsync(10_000)));
      expect(hidden()).toBeNull();
      expect(list()).toContain("Not checked yet: the page didn’t answer.");
      expect(list()).not.toContain("Checked as built");
      expect(stored()).toHaveLength(0);
      await act(async () => void closeArtifactPage());
      await act(async () => void (await vi.advanceTimersByTimeAsync(1000)));
      expect(frames()).toHaveLength(0);
      await opener(flush)(rowOf(3));
      await act(async () => void shownFrame().dispatchEvent(new Event("load")));
      await flush();
      expect(hidden()).not.toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("an answer the box would not keep is said", async () => {
    saveFails = true;
    await open([change(1)]);
    await loadHidden();
    await answer([{ id: id(1), how: "id", size: { w: 274, h: 40 } }]);
    expect(hidden()).toBeNull();
    expect(list()).toContain("Not checked yet: the answer couldn’t be saved.");
    expect(list()).not.toContain("built in");
  });

  it("asks one view size at a time", async () => {
    await open([change(1), change(2, { target: target("Button “2”", { view: { w: 390, h: 700 } }) })]);
    await loadHidden();
    expect(checks()[0].jobs.map((j: { id: string }) => j.id)).toEqual([id(1)]);
    await answer([{ id: id(1), how: "id", size: { w: 274, h: 40 } }]);
    expect(hidden()!.style.width).toBe("390px");
    await loadHidden();
    expect(checks()[1].jobs.map((j: { id: string }) => j.id)).toEqual([id(2)]);
  });

  it("looks again at what was still open on an earlier version, not at what was built", async () => {
    const was = (result: "built" | "open") => ({ on: "art_p2", version: 2, at: 1, result, met: { size: result === "built" }, found: { id: "", how: "id" as const, size: { w: 1, h: 1 } } });
    const old = { on: "art_p1", version: 1, sent: { on: "art_p1", version: 1, at: 1 } };
    await open([change(1, { ...old, outcome: was("built") }), change(2, { ...old, outcome: was("open") })]);
    await loadHidden();
    expect(checks()[0].jobs.map((j: { id: string }) => j.id)).toEqual([id(2)]);
    expect(list()).not.toContain("Checked as built");
  });

  it("measures only the latest version on screen, and switching version removes the frame", async () => {
    await open([change(1, { on: "art_p1", version: 1, sent: { on: "art_p1", version: 1, at: 1 } })], 2);
    expect(hidden()).toBeNull();
    await press(byText(dialog().querySelector(".wm-pvers")!, /^v3/));
    await act(async () => void shownFrame().dispatchEvent(new Event("load")));
    await flush();
    expect(hidden()).not.toBeNull();
    await press(byText(dialog().querySelector(".wm-pvers")!, /^v2/));
    expect(hidden()).toBeNull();
  });

  it("switch off: no hidden frame, no find, today's resolved rule", async () => {
    setPageTools(false);
    await open([change(1, { outcome: { on: "art_p3", version: 3, at: 2, result: "open", met: { size: false }, found: { id: id(1), how: "id", size: { w: 290, h: 40 } } } })]);
    expect(frames()).toHaveLength(1);
    expect(list()).not.toContain("Checked");
    expect(dialog().querySelector(".wm-pn-o")).toBeNull();
  });
});
