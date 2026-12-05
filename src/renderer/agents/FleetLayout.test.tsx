// @vitest-environment jsdom
//
// The approved Fleet layout on the synthetic audit box (docs/superpowers/specs/2026-12-05-fleet-layout-and-chat-cleanup.md §3, §4, §7, §8):
// decisions first, each project once, at most one outcome sentence per project, nothing that scales with the number of requests.
// The fixture is invented (fleetAudit.fixture.mjs); nothing here reads a live box.

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import type { AgentInfo, FleetTasks, NeedsYou } from "../../shared/types";
import { resetPackageAgentsForTest } from "../packageAgents";
import { installMockApi, mount, resetStore, type Harness } from "../testHarness";
import type { RequestRow } from "../requests/contracts";
import type { AgentsRead } from "./useAgentsRead";
import { FleetPage } from "./FleetPage";
import { AUDIT_CAPABILITIES, AUDIT_DECISIONS, AUDIT_NOW, HISTORICAL_MARKER, auditNeeds, auditRequestRead, auditRequests, auditTasks } from "./fleetAudit.fixture.mjs";

const NOW = AUDIT_NOW;
const agent = (slug: string, name: string): AgentInfo => ({ slug, name, description: name, isolation: "none", model: null, color: "#336699", builtIn: false, role: "specialist", useWhen: null, notFor: null, notice: null });
const AGENTS = [agent("dev", "Dev"), agent("seo", "SEO"), agent("sales", "Sales")];
const read = <T,>(data: T | null, over: Partial<AgentsRead<T>> = {}): AgentsRead<T> => ({ data, error: null, refreshError: null, updatedAt: NOW, unsupported: false, loading: false, reload: () => Promise.resolve(), ...over });

beforeAll(() => {
  const proto = HTMLDialogElement.prototype as unknown as Record<string, unknown>;
  proto.showModal = function (this: HTMLDialogElement) { this.setAttribute("open", ""); };
  proto.close = function (this: HTMLDialogElement) { this.removeAttribute("open"); };
  Element.prototype.scrollIntoView = () => {};
});

describe("Fleet layout on the audit box", () => {
  let h: Harness | null = null;
  const onOpenNeeds = vi.fn();
  const json = (result: unknown, status = 200) => new Response(JSON.stringify({ result }), { status, headers: { "content-type": "application/json" } });

  /** Answers the pretend box: capabilities, and the request list from `rows` (honouring `limit`, like the box). `fail` makes every request read fail. */
  function pretendBox(rows: RequestRow[], { fail = false }: { fail?: boolean } = {}) {
    return vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      const u = String(url);
      if (fail) return new Response(JSON.stringify({ v: 1, ok: false, code: "unavailable" }), { status: 503 });
      if (u.includes("capabilities")) return json(AUDIT_CAPABILITIES);
      if (u.includes("requests%3Alist")) return json(auditRequestRead(rows, { limit: JSON.parse(String(init?.body)).args[0].limit ?? 20, now: NOW }));
      throw new Error(`unexpected call ${u}`);
    });
  }
  async function open(rows: RequestRow[], over: { tasks?: FleetTasks; needs?: NeedsYou; fail?: boolean } = {}) {
    installMockApi({ agentsList: () => Promise.resolve(AGENTS), agentsProjectSummaryRefresh: () => Promise.resolve({ ok: true }) });
    const fetcher = pretendBox(rows, { fail: over.fail });
    h = mount(<FleetPage tasks={read(over.tasks ?? auditTasks(NOW))} needs={read(over.needs ?? auditNeeds(NOW))} onOpenNeeds={onOpenNeeds} />);
    for (let i = 0; i < 4; i++) await h.flush();
    return fetcher;
  }
  const q = (sel: string) => h!.container.querySelector<HTMLElement>(sel);
  const qa = (sel: string) => [...h!.container.querySelectorAll<HTMLElement>(sel)];
  const column = () => q('[data-testid="fleet-column"]')!;
  const section = (slug: string) => q(`[data-testid="fleet-project"][data-project="${slug}"]`)!;
  const follows = (a: Element | null, b: Element | null) => !!a && !!b && !!(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);

  beforeEach(() => {
    localStorage.clear();
    localStorage.setItem("manta_server", "https://box.example");
    localStorage.setItem("manta_token", crypto.randomUUID()); // a new box identity: the request client's cached reads from an earlier test don't leak in
    resetStore({ usage: [], jobs: {}, jobSkew: {}, drafts: [], connectionState: { state: "connected" } } as never);
    resetPackageAgentsForTest();
    onOpenNeeds.mockClear();
    vi.spyOn(Date, "now").mockReturnValue(NOW);
  });
  afterEach(() => {
    h?.unmount();
    h = null;
    window.__mantaPreload = null;
    vi.restoreAllMocks();
  });

  it("A1/A2: decisions first, then each project once, Quiet last; the page has no request list, card, title or heading", async () => {
    await open(auditRequests({ requests: 50 }));
    const card = q('[data-testid="fleet-decisions"]')!;
    expect(card).toBeTruthy();
    expect(card.textContent).toContain("2 decisions are waiting for you");
    expect(card.textContent).toContain(AUDIT_DECISIONS.alder);
    expect(card.textContent).toContain(AUDIT_DECISIONS.birch);
    const blocks = qa('[data-testid="fleet-project"]');
    expect(blocks.map((b) => b.dataset.project)).toEqual(["alder", "birch", "cedar"]); // once each, waiting first
    for (const b of blocks) expect(follows(card, b)).toBe(true);
    expect(follows(blocks[2], q('[data-testid="fleet-quiet"]'))).toBe(true);
    expect(qa('[data-testid="fleet-quiet-row"]').map((r) => r.dataset.project)).toContain("box");
    expect([...column().querySelectorAll("h2")].some((e) => e.textContent === "Requests")).toBe(false);
    expect(column().querySelectorAll("article, .request-card, .request-row, blockquote")).toHaveLength(0);
    expect(column().textContent).not.toContain(HISTORICAL_MARKER);
  });

  it("A1: the Review buttons open Needs you; more than five decisions are counted, not all drawn", async () => {
    await open(auditRequests({ requests: 50 }));
    const first = q('[data-testid="fleet-decisions"] button')!;
    expect(first.textContent).toContain("Review");
    await act(async () => { first.click(); });
    expect(onOpenNeeds).toHaveBeenCalledTimes(1);
    h!.unmount();
    const many = { ...auditNeeds(NOW), reviews: Array.from({ length: 8 }, (_, i) => ({ ...auditNeeds(NOW).reviews[0], jobId: `r${i}`, name: `Decision number ${i}?`, finishedAt: NOW - (i + 1) * 60_000 })) } as NeedsYou;
    await open(auditRequests({ requests: 50 }), { needs: many });
    expect(qa('[data-testid="fleet-decisions"] li')).toHaveLength(5);
    expect(q('[data-testid="fleet-decisions"]')!.textContent).toContain("8 decisions are waiting for you");
    expect(q('[data-testid="fleet-decisions"]')!.textContent).toContain("and 3 more");
    await act(async () => { [...q('[data-testid="fleet-decisions"]')!.querySelectorAll("button")].find((b) => b.textContent?.includes("Review all"))!.click(); });
    expect(onOpenNeeds).toHaveBeenCalledTimes(2);
  });

  it("A3: at most one outcome sentence per project, as a plain second paragraph before More details, with the time of the evidence", async () => {
    await open(auditRequests({ requests: 50 }));
    const alder = section("alder");
    const outcome = alder.querySelector('[data-testid="fleet-outcome"]')!;
    expect(outcome.tagName).toBe("P");
    expect(outcome.textContent).toContain("The booking review drawer was reviewed for the test target.");
    expect(outcome.textContent).toContain("(reported 3 minutes ago)");
    const short = alder.querySelector('[data-testid="fleet-short"]')!;
    const more = alder.querySelector('[data-testid="fleet-more"]')!;
    expect(follows(short, outcome)).toBe(true);
    expect(follows(outcome, more)).toBe(true);
    expect(section("birch").querySelectorAll('[data-testid="fleet-outcome"]')).toHaveLength(1);
    expect(section("birch").querySelector('[data-testid="fleet-outcome"]')!.textContent).toContain("The annual plan now shows its monthly price.");
    // cedar's only usable sentences repeat its own summary: nothing is added
    expect(section("cedar").querySelector('[data-testid="fleet-outcome"]')).toBeNull();
    // the Box scope has 12 of the 20 newest requests and no block: it contributes nothing anywhere
    expect(column().textContent).not.toMatch(/grocery|packing|flight|birthday|tax summary/i);
    expect(qa('[data-testid="fleet-outcome"]')).toHaveLength(2);
    // no request machinery in the outcome: no tinted panel, no badge, no heading inside it
    expect(outcome.querySelector("h1,h2,h3,h4,[class*='bg-']")).toBeNull();
  });

  it("A7: 500 historical asks make exactly the page that 50 make", async () => {
    await open(auditRequests({ requests: 50 }));
    const fifty = column().innerHTML;
    const blocks = qa("section").length;
    h!.unmount();
    localStorage.setItem("manta_token", crypto.randomUUID());
    await open(auditRequests({ requests: 500 }));
    expect(column().innerHTML).toBe(fifty);
    expect(qa("section")).toHaveLength(blocks);
    expect(q('[data-testid="fleet-decisions"]')).toBeTruthy();
  });

  it("A7: a pending decision stays first and works when the request read fails or the box has no requests at all", async () => {
    await open(auditRequests({ requests: 500 }), { fail: true });
    expect(q('[data-testid="fleet-decisions"]')!.textContent).toContain("2 decisions are waiting for you");
    expect(qa('[data-testid="fleet-outcome"]')).toHaveLength(0);
    expect(qa('[data-testid="fleet-project"]')).toHaveLength(3);
    await act(async () => { q('[data-testid="fleet-decisions"] button')!.click(); });
    expect(onOpenNeeds).toHaveBeenCalledTimes(1);
    h!.unmount();
    await open([]);
    expect(q('[data-testid="fleet-decisions"]')).toBeTruthy();
    expect(qa('[data-testid="fleet-outcome"]')).toHaveLength(0);
  });

  it("A3/A7: no outcome while the request read is loading, and none once a read that had succeeded fails to refresh; the decision never waits on it", async () => {
    // loading: the request list never answers
    installMockApi({ agentsList: () => Promise.resolve(AGENTS) });
    vi.spyOn(globalThis, "fetch").mockImplementation((url) => (String(url).includes("capabilities") ? Promise.resolve(json(AUDIT_CAPABILITIES)) : new Promise<Response>(() => {})));
    h = mount(<FleetPage tasks={read(auditTasks(NOW))} needs={read(auditNeeds(NOW))} onOpenNeeds={onOpenNeeds} />);
    for (let i = 0; i < 4; i++) await h.flush();
    expect(qa('[data-testid="fleet-outcome"]')).toHaveLength(0);
    expect(q('[data-testid="fleet-decisions"]')!.textContent).toContain("2 decisions are waiting for you");
    h.unmount();
    vi.restoreAllMocks();
    vi.spyOn(Date, "now").mockReturnValue(NOW);
    localStorage.setItem("manta_token", crypto.randomUUID());

    // a successful read, then a refresh that fails: the earlier answers are kept by the client but are not shown
    const fetcher = await open(auditRequests({ requests: 50 }));
    expect(qa('[data-testid="fleet-outcome"]')).toHaveLength(2);
    fetcher.mockImplementation(async () => new Response(JSON.stringify({ v: 1, ok: false, code: "unavailable" }), { status: 503 }));
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    for (let i = 0; i < 4; i++) await h!.flush();
    expect(qa('[data-testid="fleet-outcome"]')).toHaveLength(0);
    expect(qa('[data-testid="fleet-project"]')).toHaveLength(3);
    expect(q('[data-testid="fleet-decisions"]')!.textContent).toContain("2 decisions are waiting for you");
    await act(async () => { q('[data-testid="fleet-decisions"] button')!.click(); });
    expect(onOpenNeeds).toHaveBeenCalledTimes(1);
    // the next read that works brings the sentences back
    fetcher.mockImplementation(async (url, init) => {
      const u = String(url);
      if (u.includes("capabilities")) return json(AUDIT_CAPABILITIES);
      return json(auditRequestRead(auditRequests({ requests: 50 }), { limit: JSON.parse(String(init?.body)).args[0].limit ?? 20, now: NOW }));
    });
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    for (let i = 0; i < 4; i++) await h!.flush();
    expect(qa('[data-testid="fleet-outcome"]')).toHaveLength(2);
  });

  it("the Agents view and a switched-away Projects view read no requests at all", async () => {
    const fetcher = pretendBox(auditRequests({ requests: 50 }));
    installMockApi({ agentsList: () => Promise.resolve(AGENTS) });
    localStorage.setItem("manta:fleet:view", "agents");
    h = mount(<FleetPage tasks={read(auditTasks(NOW))} needs={read(auditNeeds(NOW))} onOpenNeeds={onOpenNeeds} />);
    for (let i = 0; i < 4; i++) await h.flush();
    expect(fetcher.mock.calls.filter(([u]) => String(u).includes("requests"))).toEqual([]);
    expect(qa('[data-testid="fleet-outcome"]')).toHaveLength(0);
  });

  it("no decision, no card; a project with only an old request outcome shows none", async () => {
    const noDecisions = { ...auditNeeds(NOW), reviews: [], count: 0 } as NeedsYou;
    await open(auditRequests({ requests: 50 }).map((r) => ({ ...r, currentAnswer: r.currentAnswer && { ...r.currentAnswer, sources: r.currentAnswer.sources.map((s) => ({ ...s, sourceCompletedAt: NOW - 9 * 86_400_000 })), observedAt: NOW - 9 * 86_400_000 } })), { needs: noDecisions });
    expect(q('[data-testid="fleet-decisions"]')).toBeNull();
    expect(qa('[data-testid="fleet-outcome"]')).toHaveLength(0);
    expect(section("alder").querySelector('[data-testid="fleet-status"], [data-testid="fleet-project-status"]')!.textContent).toBe("In progress");
  });

  it("A6: in each block the summary column comes first and Working now second; the status is words with the sidebar's running dot", async () => {
    await open(auditRequests({ requests: 50 }));
    const alder = section("alder");
    const summary = alder.querySelector('[data-testid="fleet-summary"]')!;
    const working = alder.querySelector('[data-testid="fleet-working"]')!;
    expect(follows(summary, working)).toBe(true);
    const grid = alder.querySelector('[data-testid="fleet-body"]')!;
    expect(grid.className).toContain("grid");
    expect(grid.className).toContain("[@container(min-width:720px)]:grid-cols-2");
    expect(grid.contains(summary) && grid.contains(working)).toBe(true);
    expect(section("cedar").querySelector('[data-testid="fleet-project-status"]')!.textContent).toBe("In progress");
    expect(section("cedar").querySelector('[data-testid="fleet-project-status"] [data-testid="session-dot"][data-status="run"]')).not.toBeNull();
    expect(section("birch").querySelector('[data-testid="fleet-project-status"]')!.textContent).toBe("Waiting on you");
    // no "by Manta" attribution, only the relative freshness
    expect(section("alder").querySelector('[data-testid="fleet-summary-by"]')!.textContent).toBe("Updated 4 minutes ago");
    expect(section("alder").querySelector('[data-testid="fleet-summary-by"]')!.getAttribute("title")).toBeNull();
    expect(column().textContent).not.toMatch(/written by manta|summary by manta/i);
  });

  describe("the outcome link", () => {
    const csvRows = () => {
      const rows = auditRequests({ requests: 50 });
      rows[2] = { ...rows[2], currentAnswer: { ...rows[2].currentAnswer!, artifacts: [{ ...rows[2].currentAnswer!.artifacts[0], id: "rcp_csv", kind: "file", label: "drawer-rows.csv", mime: "text/csv" }] } };
      return rows;
    };
    const press = async (label: string) => {
      const b = [...h!.container.querySelectorAll<HTMLButtonElement>("button")].find((x) => x.textContent === label);
      expect(b, label).toBeTruthy();
      await act(async () => { b!.click(); });
      await h!.flush();
    };

    it("Open mockup is drawn only where the private viewer can work; the sentence stands without it", async () => {
      await open(auditRequests({ requests: 50 }));
      expect(qa("button").some((b) => b.textContent === "Open mockup")).toBe(false); // no desktop viewer guard here
      expect(section("alder").querySelector('[data-testid="fleet-outcome"]')!.textContent).toContain("was reviewed for the test target");
      h!.unmount();
      localStorage.setItem("manta_token", crypto.randomUUID());
      window.__mantaPreload = { requestViewerGuard: () => {} } as never;
      await open(auditRequests({ requests: 50 }));
      expect(qa("button").filter((b) => b.textContent === "Open mockup")).toHaveLength(1);
    });

    it("Download saves through the desktop bridge, names the folder, and says why when it fails; a press never ends silently", async () => {
      const bridge = vi.fn(async () => "/Users/test/Downloads/drawer-rows.csv");
      window.__mantaPreload = { downloadRequestFile: bridge } as never;
      const rows = csvRows();
      const fetcher = pretendBox(rows);
      installMockApi({ agentsList: () => Promise.resolve(AGENTS) });
      fetcher.mockImplementation(async (url, init) => {
        const u = String(url);
        if (u.includes("capabilities")) return json(AUDIT_CAPABILITIES);
        if (u.includes("requests%3Alist")) return json(auditRequestRead(rows, { limit: JSON.parse(String(init?.body)).args[0].limit ?? 20, now: NOW }));
        if (u.includes("/artifacts/rcp_csv/resolve")) return new Response(JSON.stringify({ v: 1, ok: true, artifact: rows[2].currentAnswer!.artifacts[0], contentPath: "/api/requests/x/artifacts/rcp_csv/content", checkedAt: NOW, viewer: null }));
        throw new Error(`unexpected call ${u}`);
      });
      h = mount(<FleetPage tasks={read(auditTasks(NOW))} needs={read(auditNeeds(NOW))} onOpenNeeds={onOpenNeeds} />);
      for (let i = 0; i < 4; i++) await h.flush();
      await press("Download drawer-rows.csv");
      expect(bridge).toHaveBeenCalledWith(expect.objectContaining({ requestId: rows[2].request.requestId, receiptId: "rcp_csv", requestRevision: 1, historical: false }));
      expect(q('[data-testid="fleet-outcome-saved"]')!.textContent).toContain("Saved drawer-rows.csv to /Users/test/Downloads");
      // a refusal from the bridge is reported at the sentence
      bridge.mockRejectedValueOnce(new Error("disk full"));
      await press("Download drawer-rows.csv").catch(() => {});
      expect(q('[data-testid="fleet-outcome-error"]')!.textContent).toContain("Couldn't save the file.");
    });

    it("a file that can't be saved on this device (no desktop bridge) draws no link at all", async () => {
      await open(csvRows());
      expect(qa("button").some((b) => /Download/.test(b.textContent ?? ""))).toBe(false);
      expect(section("alder").querySelector('[data-testid="fleet-outcome"]')).toBeTruthy();
    });
  });

  it("jobs a request is linked to are no longer hidden from Working now (the request cards that showed them are gone)", async () => {
    const tasks = auditTasks(NOW);
    const withLink = { ...tasks };
    resetStore({ usage: [], jobs: { "job-a1": { id: "job-a1", requestTracking: { request: { projectSlug: "alder", requestId: "req_002" } } } }, jobSkew: {}, drafts: [], connectionState: { state: "connected" } } as never);
    await open(auditRequests({ requests: 50 }), { tasks: withLink });
    expect(section("alder").textContent).toContain("Fixing the booking review");
    expect(qa('[data-testid="fleet-working-line"]').map((l) => l.textContent)).toEqual(expect.arrayContaining([expect.stringContaining("Fixing the booking review"), expect.stringContaining("Checking quote rules"), expect.stringContaining("Migrating nightly imports")]));
  });
});
