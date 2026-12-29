import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { connectNotes, flushNotes, getPageNotes, getSaveState, markSent, putNote, resetNotesForTest, savedRevs, type PageNote } from "./pageNotesStore";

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
});
