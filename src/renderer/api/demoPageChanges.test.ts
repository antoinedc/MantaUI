// The demo transport's kept page changes (in memory): the box's answers in shape, for `?demo&wmpages=…`, the one demo state that has a page.

import { beforeAll, describe, expect, it, vi } from "vitest";
import type { PageChange } from "../../shared/pageChanges.mjs";

let demo: typeof import("./demoWork.js").demoWorkApi;
beforeAll(async () => {
  vi.stubGlobal("window", { location: { search: "?wmpages=http://box.example" } });
  demo = (await import("./demoWork.js")).demoWorkApi;
  vi.unstubAllGlobals();
});

const change = (over: Partial<PageChange>): PageChange => ({
  id: "chg_0000000000000001", n: 0, on: "art_p3", version: 3, target: null, text: "drop the banner", voices: [], edits: null, draw: null, state: "draft", sent: null, outcome: null, rev: 0, ...over,
});

describe("demo page changes", () => {
  it("writes, sends and checks like the box, and hints only when something changed", async () => {
    const hints: number[] = [];
    const off = demo.onPageChanges((p) => hints.push(p.rev));
    const c = change({ edits: { gone: true } });
    const written = await demo.artifactsPageChangesWrite({ id: "art_p1", set: [c], remove: [] });
    expect(written.changes).toMatchObject([{ id: c.id, n: 1, state: "draft", sent: null, outcome: null, rev: 1 }]);
    await demo.artifactsPageChangesWrite({ id: "art_p1", set: [c], remove: [] });
    expect(hints).toEqual([1]);

    const sent = await demo.artifactsPageChangesSent({ id: "art_p1", sent: [{ id: c.id, rev: 1 }], line: "1 change" });
    expect(sent.changes[0].state).toBe("sent");
    expect(sent.sentLine).toEqual({ text: "1 change", version: 3 });
    expect((await demo.artifactsPageChangesWrite({ id: "art_p3", set: [{ ...c, text: "again" }], remove: [] })).refused).toEqual([{ id: c.id, why: "sent" }]);

    // sent while v3 was the latest: v3 is not newer than that, so nothing is judged
    const same = await demo.artifactsPageChangesChecked({ id: "art_p3", results: [{ id: c.id, how: "none", fewer: true }] });
    expect(same.changes[0].outcome).toBeNull();
    expect((await demo.artifactsPageChanges({ id: "art_p2" })).rev).toBe(2);
    off();
  });
});
