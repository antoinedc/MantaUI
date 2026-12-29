// What a page's frame may say about pins (HTML artifacts step 4, spec §2 "a fixed message shape"): exactly one of three shapes, every field within bounds, nothing else. A page can send what it likes,
// so everything that is not what the script sends is nothing.

import { describe, expect, it } from "vitest";
import { endSpaceFromFrame, pinMessageFromFrame, PIN_ID_MAX, PIN_PATH_MAX, PIN_QUOTE_MAX, PIN_TEXT_MAX } from "./pagePins";

const anchor = (over: Record<string, unknown> = {}) => ({ tag: "h1", path: "html > body:nth-of-type(1) > h1:nth-of-type(1)", text: "Get paid faster", quote: { exact: "Get paid", prefix: "", suffix: " faster" }, ox: 0.5, oy: 0.25, ...over });
const pin = (over: Record<string, unknown> = {}, a: Record<string, unknown> = {}) => ({ pin: { x: 120, y: 80, rect: { x: 10, y: 20, w: 300, h: 40 }, anchor: anchor(a), ...over } });

describe("a pin", () => {
  it("is accepted in the shape the script sends, with or without a marked id", () => {
    expect(pinMessageFromFrame(pin())).toEqual({ kind: "pin", pin: { x: 120, y: 80, rect: { x: 10, y: 20, w: 300, h: 40 }, anchor: anchor() } });
    const marked = pinMessageFromFrame(pin({}, { id: "headline" }));
    expect(marked).toMatchObject({ kind: "pin", pin: { anchor: { id: "headline" } } });
  });

  it("is dropped when it is not exactly that shape: another key beside it, a missing or extra field, a wrong type", () => {
    expect(pinMessageFromFrame({ ...pin(), open: "https://x.test" })).toBeNull();
    expect(pinMessageFromFrame({ pin: { x: 1, y: 1, rect: { x: 0, y: 0, w: 1, h: 1 } } })).toBeNull();
    expect(pinMessageFromFrame(pin({ extra: 1 }))).toBeNull();
    expect(pinMessageFromFrame(pin({ rect: { x: 0, y: 0, w: 1, h: 1, z: 1 } }))).toBeNull();
    expect(pinMessageFromFrame(pin({}, { extra: "x" }))).toBeNull();
    expect(pinMessageFromFrame(pin({ x: "120" }))).toBeNull();
    expect(pinMessageFromFrame(pin({ rect: { x: 0, y: 0, w: -1, h: 1 } }))).toBeNull();
    expect(pinMessageFromFrame(pin({}, { tag: "H1" }))).toBeNull();
    expect(pinMessageFromFrame(pin({}, { tag: "script src=x" }))).toBeNull();
    expect(pinMessageFromFrame(pin({}, { quote: { exact: "a", prefix: "b" } }))).toBeNull();
    expect(pinMessageFromFrame(pin({}, { quote: "a" }))).toBeNull();
    expect(pinMessageFromFrame(pin({}, { id: "" }))).toBeNull();
    expect(pinMessageFromFrame(pin({}, { id: 5 }))).toBeNull();
  });

  it("is dropped for numbers a real script never sends: not finite, past a million, an offset outside 0..1", () => {
    for (const bad of [NaN, Infinity, -Infinity, 1e7, -1e7]) expect(pinMessageFromFrame(pin({ x: bad })), String(bad)).toBeNull();
    expect(pinMessageFromFrame(pin({}, { ox: 1.01 }))).toBeNull();
    expect(pinMessageFromFrame(pin({}, { oy: -0.01 }))).toBeNull();
    expect(pinMessageFromFrame(pin({}, { ox: 1, oy: 0 }))).not.toBeNull();
  });

  it("is dropped when a field is longer than the script ever makes it: text 120, each part of the quote 32, path 400, id 80", () => {
    expect(pinMessageFromFrame(pin({}, { text: "x".repeat(PIN_TEXT_MAX) }))).not.toBeNull();
    expect(pinMessageFromFrame(pin({}, { text: "x".repeat(PIN_TEXT_MAX + 1) }))).toBeNull();
    for (const part of ["exact", "prefix", "suffix"]) {
      const quote = { exact: "a", prefix: "b", suffix: "c" };
      expect(pinMessageFromFrame(pin({}, { quote: { ...quote, [part]: "x".repeat(PIN_QUOTE_MAX) } })), part).not.toBeNull();
      expect(pinMessageFromFrame(pin({}, { quote: { ...quote, [part]: "x".repeat(PIN_QUOTE_MAX + 1) } })), part).toBeNull();
    }
    expect(pinMessageFromFrame(pin({}, { path: "p".repeat(PIN_PATH_MAX + 1) }))).toBeNull();
    expect(pinMessageFromFrame(pin({}, { id: "i".repeat(PIN_ID_MAX + 1) }))).toBeNull();
  });

  it("the visible text has its line breaks and control characters turned to spaces (it goes into a message to the agent); control characters anywhere else drop the pin", () => {
    const out = pinMessageFromFrame(pin({}, { text: "Line one\nLine two\u0007\u2028end" }));
    expect(out).toMatchObject({ pin: { anchor: { text: "Line one Line two  end" } } });
    expect(pinMessageFromFrame(pin({}, { path: "html > a\n> b" }))).toBeNull();
    expect(pinMessageFromFrame(pin({}, { id: "head\nline" }))).toBeNull();
    expect(pinMessageFromFrame(pin({}, { quote: { exact: "a\u0000", prefix: "", suffix: "" } }))).toBeNull();
  });
});

describe("a spot", () => {
  it("is { spot: { key, x, y } } and nothing else", () => {
    expect(pinMessageFromFrame({ spot: { key: "note:3", x: 40, y: 50 } })).toEqual({ kind: "spot", key: "note:3", x: 40, y: 50 });
    expect(pinMessageFromFrame({ spot: { key: "", x: 1, y: 1 } })).toBeNull();
    expect(pinMessageFromFrame({ spot: { key: "k".repeat(101), x: 1, y: 1 } })).toBeNull();
    expect(pinMessageFromFrame({ spot: { key: "k", x: "1", y: 1 } })).toBeNull();
    expect(pinMessageFromFrame({ spot: { key: "k", x: 1 } })).toBeNull();
    expect(pinMessageFromFrame({ spot: { key: "k", x: 1, y: 1, z: 2 } })).toBeNull();
    expect(pinMessageFromFrame({ spot: { key: "k", x: 1, y: 1 }, height: 5 })).toBeNull();
  });
});

describe("placed", () => {
  it("is { placed: { results } }: where each mark was found (a position), or none (no position)", () => {
    expect(pinMessageFromFrame({ placed: { results: [{ key: "a", how: "id", x: 1, y: 2 }, { key: "b", how: "quote", x: 3, y: 4 }, { key: "c", how: "path", x: 5, y: 6 }, { key: "d", how: "none" }] } })).toEqual({
      kind: "placed",
      results: [{ key: "a", how: "id", x: 1, y: 2 }, { key: "b", how: "quote", x: 3, y: 4 }, { key: "c", how: "path", x: 5, y: 6 }, { key: "d", how: "none" }],
    });
    expect(pinMessageFromFrame({ placed: { results: [] } })).toEqual({ kind: "placed", results: [] });
  });

  it("is dropped as a whole for one bad result: an unknown way, a position missing or given to none, a bad key, too many", () => {
    expect(pinMessageFromFrame({ placed: { results: [{ key: "a", how: "guess", x: 1, y: 2 }] } })).toBeNull();
    expect(pinMessageFromFrame({ placed: { results: [{ key: "a", how: "id" }] } })).toBeNull();
    expect(pinMessageFromFrame({ placed: { results: [{ key: "a", how: "none", x: 1, y: 2 }] } })).toBeNull();
    expect(pinMessageFromFrame({ placed: { results: [{ key: "", how: "none" }] } })).toBeNull();
    expect(pinMessageFromFrame({ placed: { results: [{ key: "ok", how: "none" }, { key: 5, how: "none" }] } })).toBeNull();
    expect(pinMessageFromFrame({ placed: { results: Array.from({ length: 201 }, (_, i) => ({ key: `k${i}`, how: "none" })) } })).toBeNull();
    expect(pinMessageFromFrame({ placed: { results: "nope" } })).toBeNull();
    expect(pinMessageFromFrame({ placed: { results: [], extra: 1 } })).toBeNull();
  });
});

describe("Esc from inside the page", () => {
  it("is accepted as exactly { esc: true }, and nothing else with it", () => {
    expect(pinMessageFromFrame({ esc: true })).toEqual({ kind: "esc" });
    for (const bad of [{ esc: false }, { esc: 1 }, { esc: "true" }, { esc: {} }, { esc: true, open: "https://x.test" }]) expect(pinMessageFromFrame(bad), JSON.stringify(bad)).toBeNull();
  });
});

describe("anything else", () => {
  it("is nothing: not an object, an array, no key, two keys, an unknown key, the other messages of a frame", () => {
    for (const bad of [null, undefined, 5, "pin", true, [], [{ pin: {} }], {}, { other: 1 }, { height: 120 }, { open: "https://x.test" }, { pin: null }, { pin: 5 }, { spot: null }, { placed: null }]) {
      expect(pinMessageFromFrame(bad), JSON.stringify(bad)).toBeNull();
    }
  });
});

describe("endSpaceFromFrame: the page's answer about the room at its end", () => {
  it("takes exactly { endSpace: a whole number from 0 to 1000 }", () => {
    expect(endSpaceFromFrame({ endSpace: 0 })).toBe(0);
    expect(endSpaceFromFrame({ endSpace: 1000 })).toBe(1000);
    for (const bad of [null, "x", [], {}, { endSpace: -1 }, { endSpace: 1001 }, { endSpace: 1.5 }, { endSpace: "3" }, { endSpace: NaN }, { endSpace: 3, pin: 1 }]) expect(endSpaceFromFrame(bad), JSON.stringify(bad)).toBeNull();
  });
});

describe("a screen (step 1b)", () => {
  it("is accepted on a pin, also an empty one (nothing could be told)", () => {
    expect(pinMessageFromFrame(pin({ screen: { state: "full", density: "Sold out" } }))).toMatchObject({ kind: "pin", pin: { screen: { state: "full", density: "Sold out" } } });
    expect(pinMessageFromFrame(pin({ screen: {} }))).toMatchObject({ kind: "pin" });
  });

  it.each([
    ["too long a value", { state: "x".repeat(81) }],
    ["too long a name", { ["a".repeat(41)]: "x" }],
    ["9 choices", Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`c${i}`, "v"]))],
    ["a value that is not text", { state: 1 }],
    ["a line break in a value", { state: "a\nb" }],
    ["a list", ["full"]],
    ["text", "full"],
    ["null", null],
  ])("drops the message for a screen with %s", (_name, screen) => expect(pinMessageFromFrame(pin({ screen }))).toBeNull());

  it("a spot may say which choices could not be set: at most 8 names", () => {
    const spot = (failed: unknown) => pinMessageFromFrame({ spot: { key: "note:1", x: 1, y: 2, failed } });
    expect(spot(["state"])).toEqual({ kind: "spot", key: "note:1", x: 1, y: 2, failed: ["state"] });
    for (const bad of [["State!"], [1], "state", Array.from({ length: 9 }, (_, i) => `c${i}`)]) expect(spot(bad)).toBeNull();
  });

  it("a mark on another screen is 'away', with no position", () => {
    expect(pinMessageFromFrame({ placed: { results: [{ key: "note:1", how: "away" }] } })).toMatchObject({ results: [{ how: "away" }] });
    expect(pinMessageFromFrame({ placed: { results: [{ key: "note:1", how: "away", x: 1, y: 1 }] } })).toBeNull();
  });
});
