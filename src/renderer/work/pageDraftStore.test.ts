// The unsent note under a page is the page's (review item 5): kept per lineage, one message id per text, cleared only when the sent words are still what is there.
import { beforeEach, describe, expect, it } from "vitest";
import { clearIfUnchanged, getDraft, messageIdFor, resetDraftsForTest, setDraft, subscribeDrafts } from "./pageDraftStore";

beforeEach(resetDraftsForTest);

describe("pageDraftStore", () => {
  it("keeps a note per page and nothing for a page that has none; emptying it drops it", () => {
    setDraft("a", "about a");
    setDraft("b", "about b");
    expect([getDraft("a"), getDraft("b"), getDraft("c")]).toEqual(["about a", "about b", ""]);
    setDraft("a", "");
    expect(getDraft("a")).toBe("");
  });

  it("gives the same words the same message id (a retry is the same message) and other words a new one", () => {
    let n = 0;
    const mint = () => `msg_${++n}`;
    setDraft("a", "x");
    expect(messageIdFor("a", "framed x", mint)).toBe("msg_1");
    expect(messageIdFor("a", "framed x", mint)).toBe("msg_1");
    expect(messageIdFor("a", "framed y", mint)).toBe("msg_2");
    expect(messageIdFor("b", "framed y", mint), "another page has its own").toBe("msg_3");
  });

  it("sent: the note goes, unless more was typed while it was going out (that stays, under a new id)", () => {
    let n = 0;
    const mint = () => `msg_${++n}`;
    setDraft("a", "first");
    messageIdFor("a", "framed first", mint);
    setDraft("a", "first and more");
    clearIfUnchanged("a", "first");
    expect(getDraft("a")).toBe("first and more");
    expect(messageIdFor("a", "framed first and more", mint)).toBe("msg_2");
    clearIfUnchanged("a", "first and more");
    expect(getDraft("a")).toBe("");
  });

  it("a late completion clears only a note that still is what was sent: the note of the SAME page written meanwhile survives (the store decides, not the composer that sent)", () => {
    setDraft("a", "First");
    setDraft("a", "Second"); // typed in the composer that replaced the one that sent "First"
    clearIfUnchanged("a", "First");
    expect(getDraft("a")).toBe("Second");
    clearIfUnchanged("a", "Second");
    expect(getDraft("a")).toBe("");
  });

  it("tells the composers on screen when the note changes, and says nothing when nothing changed", () => {
    let n = 0;
    const off = subscribeDrafts(() => void n++);
    setDraft("a", "x");
    setDraft("a", "x");
    clearIfUnchanged("a", "other");
    clearIfUnchanged("a", "x");
    clearIfUnchanged("a", "x");
    off();
    setDraft("a", "y");
    expect(n).toBe(2);
  });
});
