// @vitest-environment jsdom
//
// Research artifacts (HTML artifacts step 3, spec §4.B; mockup research.html): a report from a task that saved a research-library entry says "Research · N sources" on its row, is found under Reports in Artifacts,
// and its Read panel renders the markdown (raw HTML stays text) with a "Research library" block: findings with their checked quotes and links, the entry's age and fresh / stale / thin, and a way to the agent's Research tab.

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import type { ArtifactGet, ArtifactResearch, ArtifactRow } from "../../shared/workTypes";
import { installMockApi, mount, resetStore, type Harness } from "../testHarness";
import { ArtifactPanels } from "./ArtifactPanels";
import { ArtifactRow as Row } from "./ArtifactRow";
import { ArtifactsScreen } from "./ArtifactsScreen";
import { closeArtifactRead } from "./artifactPanelStore";
import { installDialogShim } from "./dialogShim";
import { art, homeData } from "./homeFixtures";
import { ageText, entryMeta, researchTag } from "./researchView";

beforeAll(installDialogShim);

const REPORT: ArtifactRow = art({ id: "art_res", kind: "report", action: "read", title: "Rendering generated HTML safely in Electron", research: { sourceCount: 6 }, agent: "tech-lead", agentName: "Tech lead", itemId: "itm_214", number: 214 });
const PLAIN: ArtifactRow = art({ id: "art_plain", kind: "report", action: "read", title: "Box saturation" });
const ENTRY: Extract<ArtifactResearch, { state: "ok" }> = {
  state: "ok", id: "rl_1", topic: "Rendering generated HTML safely", scope: "global", status: "fresh", thin: false, ageDays: 2, checkedAt: "2026-12-19", checkedBy: "tech-lead", sourceCount: 6, privateFindings: 1,
  findings: [
    { claim: "Claude runs each artifact in a sandboxed iframe.", quote: "We use iFrame sandboxes with full-site process isolation", url: "https://newsletter.pragmaticengineer.com/p/how-anthropic-built-artifacts", date: "2024-08-01", publisher: "The Pragmatic Engineer" },
    { claim: "Never combine allow-scripts with allow-same-origin.", quote: null, url: null, date: "2026-11-02" },
  ],
};
const BODY = "# Answer\n\nLoad each page in an **iframe** sandboxed with scripts only.\n\n- one\n- two\n\n<img src=x onerror=\"window.__pwned = 1\">\n\n<script>window.__pwned = 2</script>";

describe("research artifacts", () => {
  let h: Harness | null = null;
  const q = (sel: string) => document.querySelector<HTMLElement>(sel);
  const read = () => document.querySelector<HTMLDialogElement>('dialog[data-testid="wm-artifact-read"]')!;
  const press = async (el: HTMLElement) => {
    await act(async () => void el.click());
    await h!.flush();
    await h!.flush();
  };
  const readBtn = () => [...h!.container.querySelectorAll<HTMLButtonElement>('[data-testid="wm-artifact"] .wm-aact button')].find((b) => b.textContent === "Read")!;

  beforeEach(() => {
    resetStore();
    delete (window as unknown as { __pwned?: number }).__pwned;
  });
  afterEach(() => {
    h?.unmount();
    h = null;
    closeArtifactRead();
  });

  const mountRow = async (row: ArtifactRow, got: Partial<ArtifactGet> = {}, overrides: Record<string, unknown> = {}) => {
    installMockApi({
      artifactsGet: () => Promise.resolve({ row, body: BODY, context: null, availability: "available", ...got }),
      artifactsSeen: () => Promise.resolve({ ok: true, row }),
      ...overrides,
    });
    h = mount(
      <>
        <Row row={row} acted={false} onActed={() => {}} />
        <ArtifactPanels onShowWhere={() => Promise.resolve()} />
      </>,
    );
    await h.flush();
  };

  it("the row of a research report says how many sources; a report with no library entry says nothing", async () => {
    await mountRow(REPORT);
    expect(q(".wm-am .wm-tag-research")!.textContent).toBe("Research · 6 sources");
    h!.unmount();
    await mountRow(PLAIN);
    expect(q(".wm-tag-research")).toBeNull();
    expect(researchTag({ sourceCount: 1 })).toBe("Research · 1 source");
    expect(researchTag({ sourceCount: 0 })).toBe("Research");
  });

  it("Artifacts finds it under Reports: the Reports chip asks for reports and the row shows its research marker", async () => {
    const all = vi.fn(async (input?: { kinds?: string[] }) => ({
      rows: input?.kinds?.includes("report") ? [REPORT] : [REPORT, art({ id: "t1", kind: "text", action: "copy", title: "Some text" })],
      nextCursor: null,
      counts: { byProject: { envie: 2 }, byKind: { text: 1, link: 0, file: 0, report: 1 } },
    }));
    installMockApi({ artifactsAll: all, workHome: () => Promise.resolve(homeData()) });
    vi.stubGlobal("IntersectionObserver", class { observe() {} unobserve() {} disconnect() {} });
    h = mount(<ArtifactsScreen />);
    await h.flush();
    await h.flush();
    const chip = [...h.container.querySelectorAll<HTMLButtonElement>(".wm-fchips button")].find((b) => b.firstChild!.textContent === "Reports")!;
    await press(chip);
    expect(all.mock.calls.at(-1)![0]).toMatchObject({ kinds: ["report"] });
    expect([...h.container.querySelectorAll(".wm-atitle")].map((t) => t.textContent)).toEqual([REPORT.title]);
    expect(h.container.querySelector(".wm-tag-research")!.textContent).toBe("Research · 6 sources");
    vi.unstubAllGlobals();
  });

  it("Read renders the report as markdown, and raw HTML in it stays text: nothing is executed or drawn as an element", async () => {
    await mountRow(REPORT);
    await press(readBtn());
    const body = read().querySelector(".wm-rd")!;
    expect(read().hasAttribute("open")).toBe(true);
    expect(body.querySelector("h1")!.textContent).toBe("Answer");
    expect(body.querySelector("strong")!.textContent).toBe("iframe");
    expect(body.querySelectorAll("li")).toHaveLength(2);
    expect(body.querySelector("img")).toBeNull();
    expect(body.querySelector("script")).toBeNull();
    expect(body.textContent).toContain("<script>window.__pwned = 2</script>");
    expect((window as unknown as { __pwned?: number }).__pwned).toBeUndefined();
  });

  it("a research report's Read panel has the Research library block: findings with quote and source link, the entry's age, Fresh, and no private finding listed", async () => {
    await mountRow(REPORT, { research: ENTRY });
    await press(readBtn());
    const block = read().querySelector('[data-testid="research-block"]')!;
    const findings = [...block.querySelectorAll('[data-testid="research-finding"]')];
    expect(findings).toHaveLength(2);
    expect(findings[0].querySelector(".wm-rlib-claim")!.textContent).toBe("Claude runs each artifact in a sandboxed iframe.");
    expect(findings[0].querySelector("blockquote")!.textContent).toBe("“We use iFrame sandboxes with full-site process isolation”");
    const link = findings[0].querySelector<HTMLAnchorElement>("a")!;
    expect(link.getAttribute("href")).toBe("https://newsletter.pragmaticengineer.com/p/how-anthropic-built-artifacts");
    expect(link.textContent).toBe("newsletter.pragmaticengineer.com");
    expect(findings[0].querySelector(".wm-rlib-src")!.textContent).toMatch(/^The Pragmatic Engineer · Aug 2024 · newsletter/);
    expect(findings[1].querySelector("blockquote")).toBeNull();
    expect(findings[1].querySelector("a")).toBeNull();
    const entry = block.querySelector('[data-testid="research-entry"]')!;
    expect(entry.querySelector(".wm-rlib-topic")!.textContent).toBe("Rendering generated HTML safely");
    expect(entry.querySelector(".wm-rlib-meta")!.textContent).toBe("Fresh6 sources · 2 days old · saved by @tech-lead");
    expect(block.textContent).toContain("1 finding rests on a private source and isn’t listed.");
    expect(block.querySelector('[data-testid="research-used-by"]')).toBeNull();
    expect([...block.querySelectorAll("button")].map((b) => b.textContent)).toEqual([]);
  });

  it("the card names who saved the entry and, apart, the agents that use it; who uses it unreadable is said", async () => {
    await mountRow(REPORT, { research: { ...ENTRY, usedBy: ["Dev", "Reviewer"] } });
    await press(readBtn());
    const card = read().querySelector('[data-testid="research-entry"]')!;
    expect(card.querySelector(".wm-rlib-meta")!.textContent).toContain("saved by @tech-lead");
    expect(card.querySelector(".wm-rlib-meta")!.textContent).not.toContain("Dev");
    expect(card.querySelector('[data-testid="research-used-by"]')!.textContent).toBe("Used by Dev, Reviewer");
    h!.unmount();
    closeArtifactRead();
    await mountRow(REPORT, { research: { ...ENTRY, usedBy: [], usedByError: true } });
    await press(readBtn());
    expect(read().querySelector('[data-testid="research-entry"] [role="alert"]')!.textContent).toBe("Couldn’t read which agents use it.");
  });

  it("an image in a report is never an image element: a remote one is a link showing its alt text, a relative or data: one is its alt text alone", async () => {
    const md = [
      "![remote chart](https://example.com/chart.png)",
      "",
      "![](https://example.com/noalt.png)",
      "",
      "![local shot](./shots/a.png)",
      "",
      "![inline dot](data:image/png;base64,iVBORw0KGgo=)",
      "",
      "![](./noalt-local.png)",
    ].join("\n");
    await mountRow(REPORT, { body: md });
    await press(readBtn());
    const body = read().querySelector(".wm-rd")!;
    expect(body.querySelectorAll("img")).toHaveLength(0);
    const links = [...body.querySelectorAll<HTMLAnchorElement>("a")];
    expect(links.map((a) => [a.textContent, a.getAttribute("href")])).toEqual([["remote chart", "https://example.com/chart.png"], ["https://example.com/noalt.png", "https://example.com/noalt.png"]]);
    expect(body.textContent).toContain("local shot");
    expect(body.textContent).toContain("inline dot");
    expect(body.textContent).toContain("image");
    expect(body.innerHTML).not.toContain("a.png\"");
    expect(body.innerHTML).not.toContain("data:image");
  });

  it("a stale and thin entry says so; a report with no research gets no block", async () => {
    await mountRow(REPORT, { research: { ...ENTRY, status: "stale", thin: true, sourceCount: 2, ageDays: 45 } });
    await press(readBtn());
    expect(read().querySelector(".wm-rlib-meta")!.textContent).toBe("StaleThin: 2 sources2 sources · 45 days old · saved by @tech-lead");
    h!.unmount();
    closeArtifactRead();
    await mountRow(PLAIN);
    await press(readBtn());
    expect(read().querySelector('[data-testid="research-block"]')).toBeNull();
  });

  it("an entry the library no longer has, and a library that can't be read, are each said in a line", async () => {
    await mountRow(REPORT, { research: { state: "missing", topic: "Rendering generated HTML safely" } });
    await press(readBtn());
    expect(read().querySelector('[data-testid="research-block"]')!.textContent).toContain("“Rendering generated HTML safely” is no longer in the research library.");
    h!.unmount();
    closeArtifactRead();
    await mountRow(REPORT, { research: { state: "unavailable", topic: "Rendering generated HTML safely" } });
    await press(readBtn());
    expect(read().querySelector('[data-testid="research-block"] [role="alert"]')!.textContent).toContain("Couldn’t read the research library");
  });

  it("the words: age and the entry's line", () => {
    expect(ageText(0)).toBe("today");
    expect(ageText(1)).toBe("1 day old");
    expect(entryMeta({ sourceCount: 1, ageDays: 3, checkedBy: null })).toBe("1 source · 3 days old");
  });
});
