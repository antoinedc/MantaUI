// @vitest-environment jsdom
//
// A page's Open (HTML artifacts step 1, spec §4.A): on a Ready row, an Artifacts row and the chat's artifact card (all `ArtifactRow`) it opens the page panel, expanded, in Manta: never a browser. The row is marked seen
// once the page is open. The panel itself is PagePanel.test.tsx.

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import type { ArtifactRow } from "../../shared/workTypes";
import { installMockApi, mount, resetStore, type Harness, type MockApi } from "../testHarness";
import { useStore } from "../store";
import { ArtifactRow as Row } from "./ArtifactRow";
import { ArtifactsScreen } from "./ArtifactsScreen";
import { ChatArtifactCards } from "./ChatArtifactCard";
import { resetExpandedPanels } from "./expandPanel";
import { installDialogShim } from "./dialogShim";
import { art, homeData } from "./homeFixtures";
import { closeArtifactPage } from "./pagePanelStore";
import { PagePanel } from "./PagePanel";
import { ReadySection } from "./ReadySection";
import { KIND_LABEL, perform } from "./readyView";
import type { AgentsRead } from "../agents/useAgentsRead";
import type { ArtifactsReady } from "../../shared/workTypes";

beforeAll(() => {
  installDialogShim();
  Object.defineProperty(HTMLElement.prototype, "popover", { configurable: true, get: () => null, set: () => {} });
  HTMLElement.prototype.hidePopover = vi.fn();
});

const PAGE = art({ id: "art_p3", kind: "page", action: "open", title: "Onboarding checklist: mockup", itemId: "itm_212", number: 212, agent: "product-designer", agentName: "Product designer" });
const URL3 = `https://box.test/artifact-pages/${"3".repeat(64)}`;
const GOT = { row: PAGE, context: null, availability: "available", page: { url: URL3, lineage: "lin_1", version: 1, latestId: "art_p3", versions: [{ id: "art_p3", version: 1, createdAt: PAGE.createdAt }], feedback: [] } };

describe("Open on a page", () => {
  let h: Harness | null = null;
  let api: MockApi;
  let openExternal: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    resetStore();
    resetExpandedPanels();
    useStore.setState({ appToasts: [] });
    openExternal = vi.fn(() => Promise.resolve());
  });
  afterEach(() => {
    h?.unmount();
    h = null;
    closeArtifactPage();
  });

  const mountWith = async (el: JSX.Element, overrides: Record<string, unknown> = {}) => {
    ({ api } = installMockApi({
      artifactsGet: () => Promise.resolve(GOT),
      artifactsSeen: () => Promise.resolve({ ok: true, row: PAGE }),
      artifactsFeedbackTarget: () => Promise.resolve({ to: "task", running: false, agent: "product-designer", agentName: "Product designer", number: 212, project: "envie" }),
      artifactsAll: () => Promise.resolve({ rows: [PAGE], nextCursor: null, counts: { byProject: { envie: 1 }, byKind: { page: 1 } } }),
      workHome: () => Promise.resolve(homeData()),
      openExternal,
      ...overrides,
    }));
    h = mount(
      <>
        {el}
        <PagePanel />
      </>,
    );
    await h.flush();
    await h.flush();
  };
  const dialog = () => document.querySelector<HTMLDialogElement>('dialog[data-testid="wm-artifact-page"]')!;
  const openButton = () => [...h!.container.querySelectorAll<HTMLButtonElement>('[data-testid="wm-artifact"] .wm-aact button')].find((b) => b.textContent === "Open")!;
  const pressOpen = async () => {
    await act(async () => void openButton().click());
    await h!.flush();
    await h!.flush();
  };
  const ready = (rows: ArtifactRow[]): AgentsRead<ArtifactsReady> => ({ data: { rows, counts: { byProject: {}, total: rows.length } }, error: null, refreshError: null, updatedAt: 1, unsupported: false, loading: false, reload: vi.fn(() => Promise.resolve()) });

  it("a Ready for you row: Open opens the page expanded over the main section, marks the row seen, and opens no browser", async () => {
    await mountWith(<ReadySection ready={ready([PAGE])} showProject />);
    expect(openButton().textContent).toBe("Open");
    await pressOpen();
    expect(dialog().open).toBe(true);
    expect(dialog().hasAttribute("data-expanded")).toBe(true);
    expect(dialog().querySelector("iframe")!.getAttribute("src")).toBe(URL3);
    expect(api.calls.artifactsSeen).toEqual([[{ id: "art_p3" }]]);
    expect(openExternal).not.toHaveBeenCalled();
  });

  it("the chat's artifact card: Open opens the page the same way", async () => {
    await mountWith(<ChatArtifactCards rows={[PAGE]} />);
    await pressOpen();
    expect(dialog().open).toBe(true);
    expect(dialog().hasAttribute("data-expanded")).toBe(true);
    expect(openExternal).not.toHaveBeenCalled();
  });

  it("an Artifacts row: Open opens the page the same way", async () => {
    await mountWith(<ArtifactsScreen />);
    await pressOpen();
    expect(dialog().open).toBe(true);
    expect(dialog().querySelector("iframe")!.getAttribute("src")).toBe(URL3);
    expect(openExternal).not.toHaveBeenCalled();
  });

  it("the row says it is a page (the tile's name), and `perform` of a page opens the panel and is done at once (no download, no copy, no browser)", async () => {
    expect(KIND_LABEL.page).toBe("Page");
    await mountWith(<Row row={PAGE} acted={false} onActed={() => {}} />);
    expect(h!.container.querySelector(".wm-akind")!.getAttribute("title")).toBe("Page");
    const done = await perform(PAGE);
    expect(done).toEqual({ note: "" });
    await h!.flush();
    expect(dialog().open).toBe(true);
    expect(openExternal).not.toHaveBeenCalled();
    expect(api.calls.agentPullFile ?? []).toHaveLength(0);
  });
});
