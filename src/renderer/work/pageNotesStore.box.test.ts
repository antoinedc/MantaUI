import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
// @ts-ignore
import { createRequestStore } from "../../server/requests/store.mjs";
// @ts-ignore
import { createArtifactBook } from "../../server/work/artifactBook.mjs";
// @ts-ignore
import { createPageChanges } from "../../server/work/pageChanges.mjs";
// @ts-ignore
import { LABEL_MAX } from "../../server/work/pageViews.mjs";
import { CHANGE_CAPS } from "../../shared/pageChanges.mjs";
import { connectNotes, flushNotes, getPageNotes, getSaveState, markSent, patchNote, putNote, removeNote, resetNotesForTest, savedRevs, type PageNote } from "./pageNotesStore";
import { marksFor } from "./pageNotesView";
import { PIN_VALUE_MAX } from "./pagePins";
import { sendPageNotes } from "./sendPageNotes";
import { travel, withUndo } from "./usePageTools";

const sortKeys = (v: unknown): unknown => (Array.isArray(v) ? v.map(sortKeys) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b)).map(([k, x]) => [k, sortKeys(x)])) : v);
const note = (n: number, text: string): PageNote => ({ n, version: 1, text, voices: [], sent: null, anchor: { tag: "p", path: "p", text: "x", quote: { exact: "x", prefix: "", suffix: "" }, ox: 0, oy: 0, id: "a" } });
let saved: any[] = [];
let rev = 0;
let fail: ((set: any[]) => number | null) | null = null;
const doc = () => ({ v: 1, lineage: "l", rev, changes: structuredClone(saved), sentLine: null });
const api = {
  artifactsPageChanges: async () => doc(),
  artifactsPageChangesWrite: vi.fn(async ({ set }: { set: any[] }) => {
    const status = fail?.(set);
    if (status) throw Object.assign(new Error("That change can’t be kept: no."), { status });
    rev++;
    for (const c of set) saved = [...saved.filter((x) => x.id !== c.id), { ...(sortKeys(c) as object), rev }];
    return { ...doc(), refused: [] };
  }),
  artifactsPageChangesSent: vi.fn(async () => doc()),
};
const connect = () => connectNotes("l", { id: "art_1", versions: [{ id: "art_1", version: 1 }], keeps: true });

describe("notes kept on the box", () => {
  beforeEach(() => {
    (globalThis as any).window = { api };
    saved = [];
    rev = 0;
    fail = null;
    vi.useFakeTimers();
    api.artifactsPageChangesWrite.mockClear();
    api.artifactsPageChangesSent.mockClear();
  });
  afterEach(() => {
    resetNotesForTest();
    vi.useRealTimers();
  });

  it("a box away for a minute loses nothing and saves nothing twice", async () => {
    connect();
    fail = () => 503;
    putNote("l", note(1, "one"));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(getSaveState("l").saveFailed).toBe(true);
    expect(getPageNotes("l").map((n) => n.text)).toEqual(["one"]);
    fail = null;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(saved).toHaveLength(1);
    expect(getSaveState("l").saveFailed).toBe(false);
  });

  it("a 400 sets the refused change aside with its reason and saves the others", async () => {
    connect();
    fail = (set) => (set.some((c) => c.text === "bad") ? 400 : null);
    putNote("l", note(1, "bad"));
    putNote("l", note(2, "good"));
    await vi.advanceTimersByTimeAsync(10);
    expect(saved.map((c) => c.text)).toEqual(["good"]);
    expect(getPageNotes("l").find((n) => n.text === "bad")?.refused).toContain("can’t be kept");
  });

  it("marks a note sent when the box returns its fields in another order", async () => {
    connect();
    putNote("l", note(1, "one"));
    const built = getPageNotes("l")[0];
    await flushNotes("l");
    markSent("l", [built], 1, savedRevs("l"));
    expect(getPageNotes("l")[0].sent).toEqual({ version: 1 });
  });

  it("a change edited while Send is in flight stays a draft with its new words", async () => {
    connect();
    putNote("l", note(1, "one"));
    const built = getPageNotes("l")[0];
    await flushNotes("l");
    const revs = savedRevs("l");
    putNote("l", { ...built, text: "changed meanwhile" });
    markSent("l", [built], 1, revs);
    await flushNotes("l");
    expect(getPageNotes("l")[0]).toMatchObject({ text: "changed meanwhile", sent: null });
    expect(api.artifactsPageChangesSent).not.toHaveBeenCalled();
  });

  it("the queue goes on with no panel, and opening it again neither loses nor repeats a change", async () => {
    connect();
    fail = () => 503;
    putNote("l", note(1, "one"));
    await vi.advanceTimersByTimeAsync(100);
    // the panel is gone; it opens again while the box is still away
    connect();
    await vi.advanceTimersByTimeAsync(100);
    expect(getPageNotes("l")).toHaveLength(1);
    fail = null;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(saved).toHaveLength(1);
    expect(getPageNotes("l")).toHaveLength(1);
  });

  it("two pages opened one after the other never mix", async () => {
    connect();
    putNote("l", note(1, "one"));
    connectNotes("m", { id: "art_2", versions: [{ id: "art_2", version: 1 }], keeps: false });
    putNote("m", note(1, "two"));
    expect(getPageNotes("l").map((n) => n.text)).toEqual(["one"]);
    expect(getPageNotes("m").map((n) => n.text)).toEqual(["two"]);
  });

  it("an old box: kept in memory, nothing asked of it", async () => {
    connectNotes("l", { id: "art_1", versions: [], keeps: false });
    putNote("l", note(1, "one"));
    await vi.advanceTimersByTimeAsync(100);
    expect(api.artifactsPageChangesWrite).not.toHaveBeenCalled();
    expect(getPageNotes("l")).toHaveLength(1);
  });
});

// against the box's REAL change store on a real database
describe("notes against the box's own store", () => {
  let dir: string, box: any, ids: string[], lineage: string, sent: any[];
  const anchor = { tag: "p", path: "p", text: "x", quote: { exact: "x", prefix: "", suffix: "" }, ox: 0, oy: 0 };
  const pin = (n: number, text: string, over: Partial<PageNote> = {}): PageNote => ({ n, version: 1, text, voices: [], sent: null, anchor, ...over });
  const open = (keeps = true, v = ids.length) => connectNotes(lineage, { id: ids[v - 1], versions: ids.map((id, i) => ({ id, version: i + 1 })), keeps });
  const tick = () => new Promise((r) => setTimeout(r, 30));
  const send = () => sendPageNotes({ row: { id: ids[0], title: "T", project: "p" } as any, shown: 1, latest: { id: ids.at(-1)!, version: ids.length }, lineage, target: { to: "task", running: false, agent: "dev", agentName: "Dev", number: 1, project: "p" } as any, spots: [], audioBase: null }, getPageNotes(lineage), "");
  const onBox = () => box.read({ id: ids[0] }).changes.map((c: any) => [c.text, c.state]);

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "t6-"));
    const handle = createRequestStore({ path: join(dir, "s.sqlite") }).trackerHandle();
    let t = 1000;
    const book = createArtifactBook({ handle, warn: () => {}, hasPage: async () => true, now: () => ++t });
    for (const k of ["1", "2"]) book.record({ sourceKey: `page:${k}`, versionKey: "page:p:x", project: "p", kind: "page", source: "deliver", title: "T", payload: { pageId: k.repeat(64) }, forUser: true });
    ids = handle.all("SELECT id FROM artifact ORDER BY created_at, id").map((r: any) => r.id);
    box = createPageChanges({ handle, book });
    lineage = box.read({ id: ids[0] }).lineage;
    sent = [];
    const call = (n: string) => async (a: any) => {
      try {
        return structuredClone(box[n](a));
      } catch (e: any) {
        throw Object.assign(new Error(e.message), { status: e.rpcStatus ?? e.status });
      }
    };
    (globalThis as any).window = { api: { artifactsPageChanges: call("read"), artifactsPageChangesWrite: call("write"), artifactsPageChangesSent: call("sent"), artifactsSendFeedback: async (a: any) => (sent.push(a), { ok: true, delivery: "continue", agent: "dev", agentName: "Dev", number: 1 }) } };
  });
  afterEach(() => {
    resetNotesForTest();
    rmSync(dir, { recursive: true, force: true });
  });

  it("A: a note sent before the box could keep notes (old box, or not known yet) stays sent, and is never saved as a draft", async () => {
    open(false);
    putNote(lineage, pin(1, "one"));
    expect((await send())?.ok).toBe(true);
    open(true);
    await tick();
    expect(getPageNotes(lineage)[0].sent).toBeTruthy();
    expect(onBox()).toEqual([]);
  });

  it("undoing the removal of a sent note never saves it as a draft", async () => {
    open();
    putNote(lineage, pin(1, "one"));
    await tick();
    await send();
    await tick();
    const id = getPageNotes(lineage)[0].id!;
    withUndo(lineage, id, () => removeNote(lineage, 1));
    await tick();
    travel(lineage, "undo");
    await tick();
    expect(getPageNotes(lineage).map((n) => !!n.sent)).toEqual([true]);
    expect(onBox().filter(([, state]: string[]) => state === "draft")).toEqual([]);
  });

  it("B: a saved note attached to a spot on v2 stays attached on v2", async () => {
    open(true, 1);
    putNote(lineage, pin(1, "one", { on: ids[0] }));
    await tick();
    open(true, 2);
    await tick();
    patchNote(lineage, 1, { anchor: { ...anchor, path: "img", quote: { exact: "", prefix: "", suffix: "" } }, version: 2 });
    await tick();
    expect(marksFor({ notes: getPageNotes(lineage), spots: [], shown: 2 })[0].fresh).toBe(true);
  });

  it("I: attaching a note that was already sent leaves one sent note", async () => {
    open(true, 1);
    putNote(lineage, pin(1, "one", { on: ids[0] }));
    await tick();
    await send();
    await tick();
    open(true, 2);
    await tick();
    patchNote(lineage, 1, { anchor: { ...anchor, path: "img" }, version: 2 });
    await tick();
    expect(getPageNotes(lineage).map((n) => [n.n, n.text, !!n.sent, n.anchor?.path])).toEqual([[1, "one", true, "img"]]);
    expect(onBox()).toEqual([["one", "sent"]]);
  });

  it("C, J: a screen value as long as the page may declare is kept by the store", async () => {
    expect([CHANGE_CAPS.screenValue, PIN_VALUE_MAX]).toEqual([LABEL_MAX, LABEL_MAX]);
    open();
    putNote(lineage, pin(1, "one", { screen: { state: "x".repeat(LABEL_MAX) } }));
    await tick();
    expect(getPageNotes(lineage)[0].refused).toBeUndefined();
    expect(onBox()).toEqual([["one", "draft"]]);
  });

  it("D: with only a refused note no message goes, and why is said; with another, only that one is counted", async () => {
    open();
    putNote(lineage, pin(1, "x".repeat(4001)));
    await tick();
    const out = await send();
    expect(out).toMatchObject({ ok: false, message: expect.stringContaining("longer than 4,000 characters") });
    expect(sent).toHaveLength(0);
    putNote(lineage, pin(2, "two"));
    await tick();
    expect(await send()).toMatchObject({ ok: true, count: 1 });
  });
});
