// @vitest-environment jsdom
import { act } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mount, installMockApi, type Harness } from "../testHarness";
import { useStore } from "../store";
import { FleetOutcome } from "../agents/FleetOutcome";
import { useFleetRequests } from "./fleetRequests";
import { cap, report, mockup } from "./fixtures.test-support";
let h: Harness | null = null;
const json = (result: unknown) => new Response(JSON.stringify({ result }));
/** The read layer as Fleet consumes it: titles, and whether the last refresh failed. */
function View() {
  const read = useFleetRequests();
  return <div><span data-testid="stale">{read.stale ? "stale" : ""}</span>{read.data?.requests.map((r) => <p key={r.request.requestId}>{r.title}</p>)}</div>;
}
beforeEach(() => {
  localStorage.setItem("manta_server", "https://box.example"); localStorage.setItem("manta_token", crypto.randomUUID()); installMockApi();
  HTMLDialogElement.prototype.showModal = function () { this.setAttribute("open", ""); };
  HTMLDialogElement.prototype.close = function () { this.removeAttribute("open"); };
});
afterEach(() => { h?.unmount(); h = null; window.__mantaPreload = null; vi.restoreAllMocks(); });
it("asks for the newest 50 requests in one page and never for another", async () => {
  const inputs: unknown[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
    if (String(url).includes("capabilities")) return json(cap);
    inputs.push(JSON.parse(String(init?.body)).args[0]);
    return json({ ...report([mockup]), nextCursor: "page-2" });
  });
  h = mount(<View />); await h.flush(); await h.flush();
  expect(inputs).toEqual([{ projectSlug: null, limit: 50 }]);
  await act(async () => { useStore.getState().beginRunConnection(); }); await h.flush();
  expect(inputs.every((i) => (i as { cursor?: string }).cursor === undefined)).toBe(true);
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
  expect(h.container.querySelector('[data-testid="stale"]')?.textContent).toBe("stale");
  expect(h.text()).toContain("New connection report");
});
it("refuses a foreign viewer URL without putting a token or untrusted bytes in a frame", async () => {
  window.__mantaPreload = { requestViewerGuard: true } as never;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
    if (String(url).includes("capabilities")) return json(cap);
    return json({ v: 1, ok: true, artifact: mockup.currentAnswer!.artifacts[0], contentPath: "/unused", viewer: { url: "https://foreign.example/api/requests/view/" + "x".repeat(43), viewId: "v1", expiresAt: 100 }, checkedAt: 10 });
  });
  const outcome = { text: "The drawer is reviewed.", at: Date.now() - 60_000, kind: "text" as const, link: { row: mockup, answer: mockup.currentAnswer!, artifact: mockup.currentAnswer!.artifacts[0] } };
  h = mount(<FleetOutcome outcome={outcome} now={Date.now()} />);
  await act(async () => { [...document.querySelectorAll<HTMLButtonElement>("button")].find(b => b.textContent === "Open mockup")!.click(); }); await h.flush();
  expect(document.querySelector("iframe")).toBeNull();
  expect(h.docText()).toContain("secure same-box viewer");
  expect(h.docText()).not.toContain("foreign.example");
  // the viewer names the file, never the request's title
  expect(document.querySelector("dialog h2")?.textContent).toBe("table.html");
  expect(h.docText()).not.toContain(mockup.title);
});
