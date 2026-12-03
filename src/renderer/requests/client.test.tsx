// @vitest-environment jsdom
import { act } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mount, installMockApi, type Harness } from "../testHarness";
import { useStore } from "../store";
import { useFleetRequests, RequestsSection } from "./RequestsSection";
import { cap, report, mockup, csv } from "./fixtures.test-support";
import { RequestCard } from "./RequestDetails";
let h: Harness | null = null;
const json = (result: unknown) => new Response(JSON.stringify({ result }));
function View() { const read = useFleetRequests(); return <RequestsSection read={read} />; }
beforeEach(() => {
  localStorage.setItem("manta_server", "https://box.example"); localStorage.setItem("manta_token", crypto.randomUUID()); installMockApi();
  HTMLDialogElement.prototype.showModal = function () { this.setAttribute("open", ""); };
  HTMLDialogElement.prototype.close = function () { this.removeAttribute("open"); };
});
afterEach(() => { h?.unmount(); h = null; window.__mantaPreload = null; vi.restoreAllMocks(); });
it("rebuilds every opened request page atomically on reconnect without removing the focused export", async () => {
  let revision = 1;
  const cursors: string[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
    if (String(url).includes("capabilities")) return json(cap);
    const input = JSON.parse(String(init?.body)).args[0];
    if (input.cursor) { cursors.push(input.cursor); return json(report([csv], revision)); }
    return json({ ...report([{ ...mockup, title: revision === 1 ? "First page" : "Refreshed first page" }], revision), nextCursor: `revision-${revision}-page-2` });
  });
  h = mount(<View />); await h.flush(); await h.flush();
  await act(async () => { [...document.querySelectorAll<HTMLButtonElement>("button")].find(b => b.textContent === "Load more requests")!.click(); }); await h.flush();
  const download = [...document.querySelectorAll<HTMLButtonElement>("button")].find(b => b.textContent === "Download rows.csv")!;
  download.focus(); revision = 2;
  await act(async () => { useStore.getState().beginRunConnection(); }); await h.flush();
  expect(h.text()).toContain("Refreshed first page"); expect(h.text()).toContain("Alpha has the most rows");
  expect(document.activeElement).toBe(download);
  expect(cursors).toEqual(["revision-1-page-2", "revision-2-page-2"]);
});
it("keeps last data on refresh failure and discards a late prior-connection read even with a higher watermark", async () => {
  let release: ((response: Response) => void) | null = null, calls = 0;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
    if (String(url).includes("capabilities")) return json(cap);
    calls++;
    if (calls === 2) return new Promise<Response>((resolve) => { release = resolve; });
    if (calls >= 4) return new Response(JSON.stringify({ v: 1, ok: false, code: "unavailable" }), { status: 503 });
    return json(report([{ ...mockup, title: calls === 1 ? "First report" : "New connection report" }], calls));
  });
  h = mount(<View />); await h.flush(); await h.flush();
  expect(h.text()).toContain("First report");
  await act(async () => { useStore.getState().beginRunConnection(); }); await h.flush(); // read #2 remains in flight
  await act(async () => { useStore.getState().beginRunConnection(); }); await h.flush();
  expect(h.text()).toContain("New connection report");
  await act(async () => { release!(json(report([{ ...mockup, title: "Late dead connection" }], 99))); }); await h.flush();
  expect(h.text()).not.toContain("Late dead connection");
  await act(async () => { useStore.getState().beginRunConnection(); }); await h.flush();
  expect(h.text()).toContain("Couldn't refresh — showing the last report");
  expect(h.text()).toContain("New connection report");
});
it("detects a stale evidence cursor without appending mixed reports and preserves the request", async () => {
  vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
    if (String(url).includes("capabilities")) return json(cap);
    const input = JSON.parse(String(init?.body)).args[0];
    if (String(url).includes("requests%3Adetail")) return json({ v: 1, projectionRevision: 1, asOf: 10, tracking: { state: "current", message: null }, request: { ...mockup, objective: "Make a table", enrollment: { id: "enr1", enabled: true, projectSlug: "fixture" } } });
    if (input.cursor) return new Response(JSON.stringify({ v: 1, ok: false, code: "stale_cursor" }), { status: 409 });
    return json({ v: 1, projectionRevision: 1, asOf: 10, items: [{ type: "evidence", sequence: 1, item: { id: "ev1", requestRevision: 1, kind: "review", summary: "First evidence page" } }], nextCursor: "signed-page-2" });
  });
  h = mount(<div className="request-list"><RequestCard row={mockup} /></div>);
  const click = async (label: string) => { await act(async () => { [...document.querySelectorAll<HTMLButtonElement>("button")].find(b => b.textContent === label)!.click(); }); await h!.flush(); };
  await click("Details"); await h.flush();
  await act(async () => { const el = [...document.querySelectorAll("details")].find(d => d.querySelector("summary")?.textContent === "Work and evidence")!; el.open = true; el.dispatchEvent(new Event("toggle")); }); await h.flush();
  expect(h.docText()).toContain("First evidence page");
  await click("Load earlier entries");
  expect(h.docText()).toContain("The report changed. Reload its pages."); expect(h.docText()).not.toContain("First evidence page");
  expect(h.docText()).toContain("Try the private table");
});
it("refuses a foreign viewer URL without putting a token or untrusted bytes in a frame", async () => {
  window.__mantaPreload = { requestViewerGuard: true } as never;
  vi.spyOn(globalThis, "fetch").mockResolvedValue(json({ v: 1, ok: true, artifact: mockup.currentAnswer!.artifacts[0], contentPath: "/unused", viewer: { url: "https://foreign.example/api/requests/view/" + "x".repeat(43), viewId: "v1", expiresAt: 100 }, checkedAt: 10 }));
  h = mount(<div className="request-list"><RequestCard row={mockup} /></div>);
  await act(async () => { [...document.querySelectorAll<HTMLButtonElement>("button")].find(b => b.textContent === "Open mockup")!.click(); }); await h.flush();
  expect(document.querySelector("iframe")).toBeNull();
  expect(h.docText()).toContain("secure same-box viewer");
  expect(h.docText()).not.toContain("foreign.example");
});
