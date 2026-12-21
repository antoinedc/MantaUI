// The pinned notes of a page, kept per lineage (HTML artifacts step 4, like the whole-page note's `pageDraftStore`): they survive whatever remounts the panel, and another page never sees them.

import { beforeEach, describe, expect, it, vi } from "vitest";
import { getPageNotes, getSentLine, markSent, patchNote, putNote, resetNotesForTest, setSentLine, subscribeNotes, type PageNote } from "./pageNotesStore";

const note = (n: number, over: Partial<PageNote> = {}): PageNote => ({
  n, version: 3, text: `note ${n}`, voices: [], sent: null,
  anchor: { tag: "p", path: "html > p", text: "x", quote: { exact: "x", prefix: "", suffix: "" }, ox: 0, oy: 0 },
  ...over,
});

describe("the page's pinned notes", () => {
  beforeEach(() => resetNotesForTest());

  it("are kept under the page's lineage, in the order they were made, and a page that has none has an empty list", () => {
    expect(getPageNotes("lin_a")).toEqual([]);
    putNote("lin_a", note(2));
    putNote("lin_a", note(1));
    expect(getPageNotes("lin_a").map((n) => n.n)).toEqual([2, 1]);
  });

  it("another page never sees them, and the first page's come back with it", () => {
    putNote("lin_onboarding", note(1, { text: "About onboarding" }));
    expect(getPageNotes("lin_pricing")).toEqual([]);
    putNote("lin_pricing", note(1, { text: "About pricing" }));
    expect(getPageNotes("lin_onboarding")[0].text).toBe("About onboarding");
    expect(getPageNotes("lin_pricing")[0].text).toBe("About pricing");
  });

  it("a note put again under its number replaces it (editing a draft), not a second one", () => {
    putNote("lin_a", note(1, { text: "first" }));
    putNote("lin_a", note(1, { text: "changed" }));
    expect(getPageNotes("lin_a")).toHaveLength(1);
    expect(getPageNotes("lin_a")[0].text).toBe("changed");
  });

  it("the list is the same array until something changes (a store snapshot), and a change tells every listener once", () => {
    const seen = vi.fn();
    const stop = subscribeNotes(seen);
    putNote("lin_a", note(1));
    const before = getPageNotes("lin_a");
    expect(getPageNotes("lin_a")).toBe(before);
    expect(getPageNotes("lin_other")).toBe(getPageNotes("lin_other2"));
    patchNote("lin_a", 1, { text: "x" });
    expect(getPageNotes("lin_a")).not.toBe(before);
    expect(seen).toHaveBeenCalledTimes(2);
    stop();
    putNote("lin_a", note(2));
    expect(seen).toHaveBeenCalledTimes(2);
  });

  it("sending marks exactly the notes sent as sent about that version, and the others stay drafts", () => {
    putNote("lin_a", note(1));
    putNote("lin_a", note(2));
    putNote("lin_a", note(3));
    const [one, , three] = getPageNotes("lin_a");
    markSent("lin_a", [one, three], 3);
    expect(getPageNotes("lin_a").map((n) => n.sent)).toEqual([{ version: 3 }, null, { version: 3 }]);
    markSent("lin_unknown", [one], 3);
    expect(getPageNotes("lin_unknown")).toEqual([]);
  });

  it("a note changed while its bundle was going out is NOT marked sent: only the revision that was bundled is, so the later edit stays a pending draft with its new words", () => {
    putNote("lin_a", note(1, { text: "as bundled" }));
    putNote("lin_a", note(2, { text: "untouched" }));
    const bundled = [...getPageNotes("lin_a")];
    putNote("lin_a", note(1, { text: "edited while sending" }));
    markSent("lin_a", bundled, 3);
    const after = getPageNotes("lin_a");
    expect(after.map((n) => [n.n, n.text, n.sent])).toEqual([[1, "edited while sending", null], [2, "untouched", { version: 3 }]]);
    // the same revision patched (a field of it changed) is not the revision that was bundled either
    const again = [...getPageNotes("lin_a")];
    patchNote("lin_a", 1, { text: "patched" });
    markSent("lin_a", again, 4);
    expect(getPageNotes("lin_a")[0]).toMatchObject({ text: "patched", sent: null });
  });

  it("patching a note that is not there does nothing", () => {
    const seen = vi.fn();
    const stop = subscribeNotes(seen);
    patchNote("lin_a", 9, { text: "x" });
    putNote("lin_a", note(1));
    patchNote("lin_a", 9, { text: "x" });
    expect(seen).toHaveBeenCalledTimes(1);
    stop();
  });

  it("the line a send leaves is the page's too", () => {
    expect(getSentLine("lin_a")).toBeNull();
    const line = { text: "Sent to @dev.", version: 3 };
    setSentLine("lin_a", line);
    expect(getSentLine("lin_a")).toBe(line);
    expect(getSentLine("lin_b")).toBeNull();
  });
});
