// @vitest-environment jsdom
import { act } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { installMockApi, mount, type Harness } from "../testHarness";
import { RequestCard } from "./RequestDetails";
import { cap, mockup } from "./fixtures.test-support";
import type { RequestRow, Work } from "./contracts";
let h: Harness | null = null;
const json = (result: unknown) => new Response(JSON.stringify({ result }));
const work = (over: Partial<Work> = {}): Work => ({ running: [], finishedCount: 0, latestCodeVersion: null, latestReport: null, unknownStart: false, ...over });
const withWork = (w: Work | undefined): RequestRow => ({ ...mockup, work: w });
beforeEach(() => { localStorage.setItem("manta_server", "https://box.example"); localStorage.setItem("manta_token", crypto.randomUUID()); installMockApi(); });
afterEach(() => { h?.unmount(); h = null; vi.restoreAllMocks(); });

it("a request row shows only recorded facts: who is running, how much finished, the newest code version and the newest report as its agent wrote it", () => {
  h = mount(<div className="request-list"><RequestCard row={withWork(work({
    running: [{ attemptId: "att_1", agent: "Dev", startedAt: 1800000000100 }, { attemptId: "att_2", agent: "qa-bot", startedAt: null }], finishedCount: 2,
    latestCodeVersion: { id: "ev_v", commitSha: "abcdef0123456789", attemptId: "att_0", agent: "Dev", recordedAt: 1800000000200 },
    latestReport: { id: "ev_r", label: "approved", firstLine: "It sorts both ways now", agent: "qa-bot", recordedAt: 1800000000300 },
  }))} /></div>);
  const text = h.text();
  expect(text).toContain("Running: Dev, qa-bot · 2 finished");
  expect(text).toContain("Latest code version abcdef0 · Dev");
  expect(text).toContain("Latest report: approved · qa-bot");
  expect(h.container.querySelector('[data-testid="session-dot"][data-status="run"]')).not.toBeNull();
  // Nothing in the row is a phase tracking made up; only the words an agent wrote may say "approved".
  expect(text.replace("approved", "")).not.toMatch(/reviewing|fixing|ready|deployed|verified|working on/i);
  const line = [...h.container.querySelectorAll("p")].find((p) => p.textContent?.startsWith("Latest report"))!;
  expect(line.className).toContain("request-oneline");
  expect(line.getAttribute("title")).toContain("It sorts both ways now");
});

it("a report without a label is shown by its first line; no work, no work line; work that couldn't be confirmed says so", () => {
  h = mount(<div className="request-list"><RequestCard row={withWork(work({ finishedCount: 1, latestReport: { id: "ev_r", label: null, firstLine: "Header is misaligned", agent: null, recordedAt: 1800000000300 } }))} /></div>);
  expect(h.text()).toContain("1 finished");
  expect(h.text()).toContain("Latest report: Header is misaligned");
  expect(h.container.querySelector('[data-testid="session-dot"]')).toBeNull();
  h.rerender(<div className="request-list"><RequestCard row={withWork(work())} /></div>);
  expect(h.text()).not.toMatch(/Running|finished|Latest/);
  h.rerender(<div className="request-list"><RequestCard row={withWork(undefined)} /></div>);
  expect(h.text()).not.toMatch(/Running|finished|Latest/);
  h.rerender(<div className="request-list"><RequestCard row={withWork(work({ unknownStart: true }))} /></div>);
  expect(h.text()).toContain("Couldn't confirm this started. Manta is checking; it hasn't started another");
});

it("Details lists the request's revisions, answers and recorded work as one timeline; reports keep their words, long ones fold, earlier records stay read-only, and no test-target or verification control exists", async () => {
  const long = `${"The sort order looks wrong on small screens. ".repeat(8)}`;
  const items = [
    { type: "revision", sequence: 0, item: { requestRevision: 1, title: "Make the table sortable", objective: "Make the table sortable", quote: "Make the table sortable", createdAt: 1800000000000 } },
    { type: "attempt", sequence: 1, item: { attemptId: "att_1", requestRevision: 1, agent: "Dev", status: "terminal", startedAt: 1800000000100 } },
    { type: "evidence", sequence: 2, item: { id: "ev_v", requestRevision: 1, kind: "code-version", agent: "Dev", recordedAt: 1800000000200, summary: "Committed output captured before cleanup", payload: { commitSha: "abcdef0123456789" } } },
    { type: "answer", sequence: 2.5, item: { id: "ans_1", requestRevision: 1, finding: "Sorted both ways", recordedAt: 1800000000250, artifacts: [{ id: "rcp_1", label: "rows.csv" }, { id: "rcp_2", label: "table.html" }] } },
    { type: "evidence", sequence: 3, item: { id: "ev_r", requestRevision: 1, kind: "report", agent: "qa-bot", recordedAt: 1800000000300, summary: "Short note", payload: { text: "Short note", label: "changes required", agent: "qa-bot", startedFromCodeVersion: true, checkoutUnchanged: true, refersTo: [] } } },
    { type: "evidence", sequence: 4, item: { id: "ev_long", requestRevision: 1, kind: "report", agent: "qa-bot", recordedAt: 1800000000400, summary: long.slice(0, 60), payload: { text: long, label: null, agent: "qa-bot", startedFromCodeVersion: null, checkoutUnchanged: false, refersTo: ["ev_r"] } } },
    { type: "evidence", sequence: 5, item: { id: "ev_end", requestRevision: 1, kind: "work-ended", agent: "Dev", recordedAt: 1800000000500, summary: "Work ended (done)", payload: { status: "done" } } },
    { type: "evidence", sequence: 6, item: { id: "ev_old", requestRevision: 1, kind: "legacy", recordedAt: 1800000000600, summary: "Deployed to the fixture", payload: { legacyKind: "deployment", original: { summary: "Deployed to the fixture", payload: {} } } } },
  ];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
    if (String(url).includes("capabilities")) return json(cap);
    if (String(url).includes("requests%3Adetail")) return json({ v: 1, projectionRevision: 1, asOf: 10, tracking: { state: "current", message: null }, request: { ...withWork(work({ finishedCount: 1 })), objective: "Make a table", enrollment: { id: "enr1", enabled: true, projectSlug: "fixture" } } });
    return json({ v: 1, projectionRevision: 1, asOf: 10, items, nextCursor: null });
  });
  h = mount(<div className="request-list"><RequestCard row={withWork(work({ finishedCount: 1 }))} /></div>);
  await act(async () => { [...document.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Details")!.click(); }); await h.flush();
  await act(async () => { const el = [...document.querySelectorAll("details")].find((d) => d.querySelector("summary")?.textContent === "Work and evidence")!; el.open = true; el.dispatchEvent(new Event("toggle")); }); await h.flush();
  const text = h.docText();
  expect(text).toContain("Code version abcdef0");
  expect(text).toContain("changes required");
  expect(text).toContain("Short note");
  expect(text).toContain("Started from the named code version · checkout unchanged");
  expect(text).toContain("checkout changed");
  expect(text).toContain("Work ended");
  expect(text).toContain("Earlier record");
  expect(text).toContain("Kept from an earlier version of tracking · read-only");
  const folded = [...document.querySelectorAll('[data-kind="report"] details')].find((d) => d.textContent?.includes("small screens"))!;
  expect(folded).toBeTruthy();
  expect(folded.querySelector("p")?.textContent).toBe(long);
  const entries = [...document.querySelectorAll("[data-kind]")].map((e) => e.getAttribute("data-kind"));
  expect(entries).toEqual(["revision", "attempt", "code-version", "answer", "report", "report", "work-ended", "legacy"]);
  expect(text).toContain("Asked");
  expect(document.querySelector('[data-kind="revision"] p')?.textContent).toBe("Make the table sortable");
  expect(document.querySelector('[data-kind="answer"]')?.textContent).toContain("Sorted both ways");
  expect(document.querySelector('[data-kind="answer"]')?.textContent).toContain("Files: rows.csv, table.html");
  expect(document.querySelector('[data-kind="answer"] button')).toBeNull();
  const buttons = [...document.querySelectorAll("button")].map((b) => b.textContent);
  expect(buttons.some((b) => /test target|verification/i.test(b ?? ""))).toBe(false);
});
