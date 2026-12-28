// The iPhone ports these words and groups; `src/shared/askWords.fixture.json` pins both.

import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AskFiled, AskLine, AskRun, AskState } from "../../shared/askTypes";
import type { OpencodeMessage, OpencodePart } from "../../shared/types";
import fixture from "../../shared/askWords.fixture.json";

type Model = typeof import("./model");

const RealDateTimeFormat = Intl.DateTimeFormat;
const realTimeZone = process.env.TZ;
const loaded = new Map<string, Model>();

/** model.ts as a device in that time zone and the fixture's locale runs it: its date formatter is made when the module loads. */
async function modelIn(timeZone: string): Promise<Model> {
  process.env.TZ = timeZone;
  let model = loaded.get(timeZone);
  if (!model) {
    vi.resetModules();
    Intl.DateTimeFormat = function (locales?: Intl.LocalesArgument, options?: Intl.DateTimeFormatOptions) {
      return new RealDateTimeFormat(locales ?? fixture.locale, options);
    } as unknown as typeof Intl.DateTimeFormat;
    try {
      model = await import("./model");
    } finally {
      Intl.DateTimeFormat = RealDateTimeFormat;
    }
    loaded.set(timeZone, model);
  }
  return model;
}

const lines = (asks: { id: string; state: string; dropped: boolean }[]) => asks as unknown as AskLine[];

describe("the list's words and groups the phone shares", () => {
  let model: Model;
  beforeEach(async () => {
    model = await modelIn("UTC");
  });
  afterAll(() => {
    if (realTimeZone === undefined) delete process.env.TZ;
    else process.env.TZ = realTimeZone;
  });

  it("has state words for every state", () => {
    expect(new Set(fixture.stateWords.map((c) => c.state))).toEqual(new Set(Object.keys(model.STATE_WORDS)));
  });

  it.each(fixture.stateWords)("state words: $name", ({ state, dropped, words, mark }) => {
    expect(model.stateWords({ state: state as AskState, dropped })).toBe(words);
    expect(model.STATE_MARK[state as AskState]).toBe(mark);
  });

  it.each(fixture.groups)("groups: $name", ({ asks, shownDone, expectedGroups, expectedEarlier }) => {
    const { groups, earlier } = model.groupAsks(model.holdDone(lines(asks), new Set(shownDone)));
    expect(groups.map((g) => ({ state: g.state, heading: g.heading, count: g.count, folded: !!g.folded, ids: g.lines.map((a) => a.id) }))).toEqual(expectedGroups);
    expect(earlier.map((a) => a.id)).toEqual(expectedEarlier);
  });

  it.each(fixture.holds)("held: $name", ({ asks, shownDone, expected }) => {
    expect(model.holdDone(lines(asks), new Set(shownDone)).map(({ id, state }) => ({ id, state }))).toEqual(expected);
  });

  it.each(fixture.lineText)("line text: $name", async ({ line, until, now, timeZone, expected }) => {
    const zoned = await modelIn(timeZone);
    expect(zoned.lineText({ line, until: until ?? undefined }, now)).toBe(expected);
  });

  it.each(fixture.closingWords)("closing words: $name", async ({ state, dropped, line, movedAt, until, hasQuestion, now, timeZone, expected }) => {
    const zoned = await modelIn(timeZone);
    const question = hasQuestion ? { id: "tq_1", text: "Which days?" } : undefined;
    expect(zoned.closingWords({ state: state as AskState, dropped, line, movedAt, until: until ?? undefined, question }, now)).toBe(expected);
  });

  it.each(fixture.placeholders)("text box: $name", ({ state, hasQuestion, expected }) => {
    expect(model.linePlaceholder({ state: state as AskState, question: hasQuestion ? { id: "tq_1", text: "Which days?" } : undefined })).toBe(expected);
  });

  it.each(fixture.filed)("Following and Added to: $name", ({ messages, drawn, filed, expected }) => {
    const transcript = messages.map((m) => ({
      info: { id: m.id, role: m.role, background: m.background },
      parts: [...(m.text ? [{ type: "text", text: m.text }] : []), ...(m.hasFile ? [{ type: "file" }] : [])],
    })) as unknown as OpencodeMessage[];
    expect(Object.fromEntries(model.filedByRow(transcript, new Set(drawn), filed as AskFiled[]))).toEqual(expected);
  });

  it.each(fixture.runs)("steps: $name", ({ messages, drawn, runs, expectedByRow, expectedAtEnd }) => {
    const transcript = messages.map((m) => ({
      info: { id: m.id, role: m.role },
      parts: m.tools.map(({ tool, output }) => ({ type: "tool", tool, state: { output } }) as unknown as OpencodePart),
    })) as unknown as OpencodeMessage[];
    const { byRow, atEnd } = model.runsByRow(transcript, new Set(drawn), runs.map((id) => ({ id })) as AskRun[]);
    expect(Object.fromEntries([...byRow].map(([row, placed]) => [row, placed.map((r) => r.id)]))).toEqual(expectedByRow);
    expect(atEnd.map((r) => r.id)).toEqual(expectedAtEnd);
  });
});
