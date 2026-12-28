// The iPhone ports these words (mobile/native/MantaUI/TaskWords.swift); `src/shared/phoneWork.fixture.json` pins both. `{ms}` in it is a time as this device writes it.
import { describe, expect, it } from "vitest";
import fixture from "../../shared/phoneWork.fixture.json";
import type { ActivityRow, NextRow, WorkItem } from "../../shared/workTypes";
import { catalogueOf, earlierRowView, mergePages, nextRowViews, timeText } from "./projectView";
import { factsOf, historyViews, pillFor, startedLine } from "./taskPanelView";

const now = fixture.now;
const catalogue = catalogueOf(fixture.catalogue);
const at = (ms: number | null) => (ms == null ? "" : timeText(ms, now));
const filled = (s: string) => s.replace(/\{(\d+)\}/g, (_, ms) => timeText(Number(ms), now));

describe("the words the iPhone ports", () => {
  it("Next, without the free-slot row, and that row's count", () => {
    const rows = nextRowViews(fixture.next as NextRow[], now, catalogue);
    expect(rows.filter((r) => r.title === fixture.slotTitle)).toHaveLength(1);
    expect(rows.filter((r) => r.title !== fixture.slotTitle).map((r) => [r.logo, r.item, r.number, r.title, [r.sub, r.who].filter(Boolean).join(" · ") || null, r.time]))
      .toEqual(fixture.nextRows.map((r) => [r.logo, r.item, r.number, r.title, r.sub, at(r.at)]));
  });

  it("Earlier, newest first", () => {
    const rows = mergePages([fixture.activity as ActivityRow[]]).reverse().map((r) => earlierRowView(r, now, catalogue));
    expect(rows.map((r) => [r.logo, r.title, r.sub, r.time])).toEqual(fixture.earlierRows.map((r) => [r.logo, r.title, r.sub, at(r.at)]));
  });

  it.each(fixture.tasks)("the task sheet: $name", (c) => {
    const task = c.task as unknown as WorkItem;
    expect(pillFor(task).label).toBe(c.pill);
    expect(startedLine(task, now)).toBe(c.started && filled(c.started));
    expect(factsOf(task, now, catalogue).map((f) => [f.label, f.value, ...(f.note ? [f.note] : [])])).toEqual(c.facts.map((f) => f.map(filled)));
    expect(historyViews(task, now, catalogue).map((h) => [h.logo, h.label, [h.agent, h.model].filter(Boolean).join(" · ") || null])).toEqual(c.history);
  });
});
