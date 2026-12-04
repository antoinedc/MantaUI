// @vitest-environment jsdom
import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { FleetPage } from "../agents/FleetPage";
import { installMockApi, mount, resetStore, type Harness } from "../testHarness";
import { cap, report } from "./fixtures.test-support";
let h: Harness | null = null;
afterEach(() => { h?.unmount(); h = null; vi.restoreAllMocks(); });
it("Fleet reads requests independently of jobs or summary refresh and exposes the finding with its download", async () => {
  localStorage.setItem("manta_server", "https://box.example");
  localStorage.setItem("manta_token", "test-token");
  resetStore({ jobs: {}, projects: [], connectionState: { state: "connected" } } as never);
  installMockApi();
  const fetcher = vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => new Response(JSON.stringify({ result: String(url).includes("capabilities") ? cap : report() }), { headers: { "content-type": "application/json" } }));
  const read = <T,>(data: T) => ({ data, loading: false, unsupported: false, error: null, refreshError: null, updatedAt: 1, reload: async () => {} });
  h = mount(<FleetPage tasks={read({ asOf: 1, running: [], ended: [], cap: 10, full: false })} needs={read({ questions: [], changes: [], reviews: [], count: 0 })} onOpenNeeds={() => { throw new Error("must not need another page"); }} />);
  await act(async () => { await h!.flush(); await h!.flush(); });
  expect(h.container.textContent).toContain("Alpha has the most rows");
  expect([...h.container.querySelectorAll("button")].some((b) => b.textContent === "Download rows.csv")).toBe(true);
  expect(fetcher.mock.calls.some(([url]) => String(url).includes("requests%3Alist"))).toBe(true);
});
