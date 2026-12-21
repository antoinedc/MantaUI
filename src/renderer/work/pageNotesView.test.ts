// The pinned notes as rules (HTML artifacts step 4): the numbers a marker shows, the state of a note on the version on screen, the groups of the Notes list, the marks the frame is told, the crop asked for, and
// the one message a Send makes.

import { describe, expect, it } from "vitest";
import type { PageNote } from "./pageNotesStore";
import { askNumbers, cropRequest, marksFor, nextNumber, noteGroups, noteState, notesBlock, sendLabel, shortPath, CROP_MAX_H, CROP_MAX_W } from "./pageNotesView";
import { feedbackMessage, sentLine } from "./pageView";

const quote = (exact = "Get paid faster") => ({ exact, prefix: "", suffix: "" });
const note = (n: number, over: Partial<PageNote> = {}, anchor: Partial<PageNote["anchor"]> = {}): PageNote => ({
  n, version: 3, text: `words ${n}`, voices: [], crop: null, sent: null,
  anchor: { tag: "p", path: "html > body:nth-of-type(1) > p:nth-of-type(1)", text: "Some text", quote: quote(), ox: 0.5, oy: 0.5, ...anchor },
  ...over,
});
const SPOTS = [{ id: "headline", ask: "Does this say what we do?" }, { id: "steps", ask: "Right five steps?" }, { id: "cta" }];

describe("numbers", () => {
  it("a marked spot shows its place in the agent's list, from 1", () => {
    expect([...askNumbers(SPOTS, [])]).toEqual([["headline", 1], ["steps", 2], ["cta", 3]]);
  });

  it("a spot with a note shows that note's number, and no other marker takes a number a note has (a list that changed between versions)", () => {
    const notes = [note(3, {}, { id: "cta" }), note(1, {}, {})];
    // "headline" would be 1 and "steps" 2, but a free pin already is 1
    expect([...askNumbers(SPOTS, notes)]).toEqual([["headline", 2], ["steps", 4], ["cta", 3]]);
    const moved = [{ id: "new" }, { id: "cta" }];
    expect([...askNumbers(moved, [note(2, {}, { id: "cta" })])]).toEqual([["new", 1], ["cta", 2]]);
  });

  it("a free pin takes the next number after every number in use, never one a marked spot shows", () => {
    expect(nextNumber(SPOTS, [])).toBe(4);
    expect(nextNumber(SPOTS, [note(4), note(7)])).toBe(8);
    expect(nextNumber([], [])).toBe(1);
    expect(nextNumber(SPOTS, [], "steps")).toBe(2);
    expect(nextNumber(SPOTS, [], "gone")).toBe(4);
  });
});

describe("the state of a note on the version on screen", () => {
  it("is a draft until sent; sent while no newer version than the one it was sent about is on screen; resolved on a newer one", () => {
    expect(noteState(note(1), 3)).toBe("draft");
    expect(noteState(note(1, { sent: { version: 3 } }), 3)).toBe("sent");
    expect(noteState(note(1, { sent: { version: 3 } }), 2)).toBe("sent");
    expect(noteState(note(1, { sent: { version: 3 } }), 4)).toBe("resolved");
  });
});

describe("the groups of the Notes list", () => {
  const groups = (notes: PageNote[], over: Partial<Parameters<typeof noteGroups>[0]> = {}) => noteGroups({ notes, spots: SPOTS, shown: 3, latest: 3, placement: {}, ...over });

  it("your notes in order of number, then the marked spots nobody has written on, in the agent's order with their numbers", () => {
    const g = groups([note(5), note(2, {}, { id: "steps" })]);
    expect(g.yours.map((n) => n.n)).toEqual([2, 5]);
    expect(g.asks.map((a) => [a.id, a.n, a.ask])).toEqual([["headline", 1, "Does this say what we do?"], ["cta", 3, undefined]]);
    expect(g.notPlaced).toEqual([]);
    expect(g.earlier).toEqual([]);
  });

  it("a note sent about the latest version stays in your notes; once a newer version is the latest it is an earlier note", () => {
    const sent = note(1, { sent: { version: 3 } });
    expect(groups([sent]).yours).toEqual([sent]);
    const g = groups([sent, note(2, {}, {})], { latest: 4, shown: 4 });
    expect(g.earlier).toEqual([sent]);
    expect(g.yours.map((n) => n.n)).toEqual([2]);
  });

  it("a note the frame could not find on the version on screen is NOT PLACED, whether it is a draft or was sent (its words stay)", () => {
    const g = groups([note(1), note(2, { sent: { version: 3 } }), note(3)], { shown: 4, latest: 4, placement: { "note:1": "none", "note:2": "none", "note:3": "quote" } });
    expect(g.notPlaced.map((n) => n.n)).toEqual([1, 2]);
    expect(g.yours.map((n) => n.n)).toEqual([3]);
  });

  it("a note not answered for yet counts as placed; one made on a LATER version than the one on screen is never not placed", () => {
    expect(groups([note(1)], { placement: {} }).notPlaced).toEqual([]);
    const later = note(1, { version: 4 });
    expect(groups([later], { shown: 3, latest: 4, placement: { "note:1": "none" } }).notPlaced).toEqual([]);
  });

  it("a marked spot that has a note, of any kind, is not waiting any more", () => {
    const g = groups([note(1, { sent: { version: 3 } }, { id: "headline" })], { latest: 4, shown: 4 });
    expect(g.asks.map((a) => a.id)).toEqual(["steps", "cta"]);
  });
});

describe("the marks the frame is told", () => {
  it("the waiting spots first (hollow), then the notes: draft, sent, resolved, each with its number, whether its path is still good, and its place", () => {
    const notes = [note(4, {}, { id: "steps", path: "html > p" }), note(5, { sent: { version: 3 } }), note(6, { sent: { version: 2 }, version: 2 })];
    const marks = marksFor({ notes, spots: SPOTS, shown: 3 });
    expect(marks.map((m) => [m.key, m.n, m.state, m.fresh])).toEqual([
      ["ask:headline", 1, "ask", true],
      ["ask:cta", 3, "ask", true],
      ["note:4", 4, "draft", true],
      ["note:5", 5, "sent", true],
      ["note:6", 6, "resolved", false],
    ]);
    expect(marks[0].anchor).toEqual({ id: "headline", path: "", ox: 0, oy: 0, quote: null });
    expect(marks[2].anchor).toMatchObject({ id: "steps", path: "html > p", ox: 0.5, oy: 0.5, quote: quote() });
    expect(marks[2].label).toBe("Note 4");
    expect(marks[3].label).toBe("Note 5, sent");
    expect(marks[4].label).toBe("Note 6, resolved");
    expect(marks[0].label).toBe("Asked for feedback 1: headline");
  });

  it("a note made on a later version than the one on screen is not drawn there", () => {
    expect(marksFor({ notes: [note(1, { version: 4 })], spots: [], shown: 3 })).toEqual([]);
  });
});

describe("the crop asked for", () => {
  const view = { w: 1000, h: 700 };
  it("is the element's box, relative to the frame", () => {
    expect(cropRequest({ x: 150, y: 90, rect: { x: 100, y: 80, w: 300, h: 40 } }, view)).toEqual({ x: 100, y: 80, width: 300, height: 40 });
  });
  it("is at most 640 by 400, centred on the click when the element is larger", () => {
    expect(CROP_MAX_W).toBe(640);
    expect(CROP_MAX_H).toBe(400);
    const r = cropRequest({ x: 500, y: 350, rect: { x: 0, y: 0, w: 1000, h: 700 } }, view)!;
    expect(r).toEqual({ x: 180, y: 150, width: 640, height: 400 });
  });
  it("is kept inside what the frame shows, and is nothing when none of it shows", () => {
    expect(cropRequest({ x: 20, y: 20, rect: { x: -100, y: -50, w: 300, h: 200 } }, view)).toEqual({ x: 0, y: 0, width: 200, height: 150 });
    expect(cropRequest({ x: 10, y: 10, rect: { x: 900, y: 650, w: 300, h: 300 } }, view)).toEqual({ x: 900, y: 650, width: 100, height: 50 });
    expect(cropRequest({ x: 0, y: 0, rect: { x: 2000, y: 0, w: 10, h: 10 } }, view)).toBeNull();
    expect(cropRequest({ x: 0, y: 0, rect: { x: 0, y: 0, w: 0, h: 0 } }, view)).toBeNull();
  });
  it("a click near the edge of a huge element keeps the crop inside the element", () => {
    const r = cropRequest({ x: 5, y: 5, rect: { x: 0, y: 0, w: 1000, h: 700 } }, view)!;
    expect(r).toEqual({ x: 0, y: 0, width: 640, height: 400 });
  });
});

describe("the message of a Send", () => {
  const audioUrl = (id: string) => `https://box.test/api/voice/${id}`;
  const ctx = { shown: 3, spots: SPOTS, audioUrl };

  it("gives each note its number, the marked id and the agent's question or 'free pin', the element (tag, short path, text), the words, and where its screenshot is", () => {
    const text = notesBlock(
      [
        note(2, { text: "Too generic.\nSay what we do.", crop: { bytes: new Uint8Array(), mime: "image/jpeg", remotePath: "/home/dev/.manta-uploads/page-feedback/1/note-2.jpg" } }, { id: "headline", tag: "h1", path: "html > body:nth-of-type(1) > main:nth-of-type(1) > section:nth-of-type(2) > div:nth-of-type(1) > h1:nth-of-type(1)", text: "Get paid faster with Envie" }),
        note(4, { text: "Less prominent." }, { tag: "a", path: "html > body > a:nth-of-type(1)", text: "Skip for now" }),
      ],
      ctx,
    );
    expect(text).toBe(
      [
        "Notes pinned on the page (2):",
        "",
        '2. Marked spot "headline", the agent asked: "Does this say what we do?"',
        '   Element: <h1> main:nth-of-type(1) > section:nth-of-type(2) > div:nth-of-type(1) > h1:nth-of-type(1) — "Get paid faster with Envie"',
        "   Note: Too generic. Say what we do.",
        "   Screenshot of the spot: /home/dev/.manta-uploads/page-feedback/1/note-2.jpg",
        "",
        "4. Free pin",
        '   Element: <a> html > body > a:nth-of-type(1) — "Skip for now"',
        "   Note: Less prominent.",
      ].join("\n"),
    );
  });

  it("a voice note gives its transcript and an audio link for each recording; a note written on another version says so", () => {
    const text = notesBlock([note(1, { text: "Make it warmer.", version: 2, voices: [{ id: "a".repeat(32), durationMs: 7000 }, { id: "b".repeat(32), durationMs: 3000 }] })], ctx);
    expect(text).toContain("1. Free pin (written on v2)");
    expect(text).toContain('   Voice note, transcript: "Make it warmer."');
    expect(text).toContain(`   Audio: https://box.test/api/voice/${"a".repeat(32)}\n   Audio: https://box.test/api/voice/${"b".repeat(32)}`);
    expect(text).not.toContain("   Note:");
  });

  it("an element with no text says nothing of text; a marked spot with no question names only the id", () => {
    const text = notesBlock([note(3, {}, { id: "cta", tag: "img", text: "" })], ctx);
    expect(text).toContain('3. Marked spot "cta"\n   Element: <img> ');
    expect(text).not.toContain("—");
    expect(text).not.toContain("asked");
  });

  it("the whole message is ONE: the page, version and artifact first, then the whole-page note, then the notes; text-only is as it always was", () => {
    const notes = notesBlock([note(1)], ctx);
    expect(feedbackMessage({ title: "Onboarding", shown: 3, latest: 3, artifactId: "art_p3", text: "  Warmer overall.  ", notes })).toBe(
      `Feedback on the page "Onboarding" (v3, artifact art_p3). Deliver the next version with the same title.\n\nWarmer overall.\n\n${notes}`,
    );
    expect(feedbackMessage({ title: "Onboarding", shown: 3, latest: 3, artifactId: "art_p3", text: "", notes })).toBe(`Feedback on the page "Onboarding" (v3, artifact art_p3). Deliver the next version with the same title.\n\n${notes}`);
    expect(feedbackMessage({ title: "Onboarding", shown: 1, latest: 3, artifactId: "art_p1", text: "x" })).toBe('Feedback on the page "Onboarding" (v1, the latest is v3, artifact art_p1). Deliver the next version with the same title.\n\nx');
  });

  it("the short path is its last four steps", () => {
    expect(shortPath("a > b > c > d > e > f")).toBe("c > d > e > f");
    expect(shortPath("a > b", 4)).toBe("a > b");
  });

  it("the label counts the pinned notes and the whole-page note; with nothing pinned it is the plain one", () => {
    expect(sendLabel(0, true)).toBe("Send feedback on this page");
    expect(sendLabel(1, false)).toBe("Send 1 note");
    expect(sendLabel(2, true)).toBe("Send 3 notes");
  });

  it("the line after a send says how many notes went", () => {
    const target = { to: "task", running: false, agent: "dev", agentName: "Dev", number: 212, project: "envie" } as const;
    expect(sentLine(target, "Envie", { delivery: "continue" }, 3)).toBe("Sent to @dev · task #212 with 3 pinned notes. It started a new round.");
    expect(sentLine(target, "Envie", { delivery: "steer" }, 1)).toBe("Sent to @dev · task #212 with 1 pinned note.");
    expect(sentLine(target, "Envie", { delivery: "steer" })).toBe("Sent to @dev · task #212.");
  });
});
