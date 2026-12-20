// The unsent note under a page is the page's (review item 5): kept per lineage, one message id per text, cleared only when the sent words are still what is there.
import { beforeEach, describe, expect, it } from "vitest";
import { clearIfUnchanged, getDraft, messageIdFor, resetDraftsForTest, setDraft } from "./pageDraftStore";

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
});
