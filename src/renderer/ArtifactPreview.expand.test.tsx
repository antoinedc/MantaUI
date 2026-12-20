// @vitest-environment jsdom
//
// The Expand control on the artifact preview and the conversation Artifacts panel (the same button and rule as the work-modes side panels, `work/expandPanel.tsx`): the button is in the header next
// to the close, named Expand / Collapse; expanded, the card takes the main area (from `<main>`'s left edge, so the sidebar stays uncovered) and a prose file is read in one column; Esc and focus are
// as before; the choice is remembered for the session per kind of panel.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { installMockApi, mount, resetStore, type Harness } from "./testHarness";
import { ArtifactPreview } from "./ArtifactPreview";
import { ArtifactsPanel } from "./ArtifactsPanel";
import { resetExpandedPanels } from "./work/expandPanel";
import type { Artifact } from "./artifacts";

const file = (label: string, mime: string): Artifact => ({ id: label, kind: "file", origin: "agent", label, href: `/home/dev/outbox/${label}`, mime, size: null, at: 0, messageId: null, context: null, isHosted: false, expiry: null, plan: null });
const NOTES = "# Notes\n\nA long line of prose that, in a narrow card, would have to scroll sideways to be read at all, but in a column should wrap where the column ends.\n";

const stubText = (text: string) =>
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_u: string, init?: RequestInit) =>
      init?.method === "HEAD" ? new Response(null, { status: 200, headers: { "content-length": String(text.length) } }) : new Response(text, { status: 200 }),
    ),
  );

const rect = (left: number, width: number): DOMRect => ({ left, right: left + width, top: 0, bottom: 900, width, height: 900, x: left, y: 0, toJSON() {} });
/** The shell's main area, as App draws it: right of a 256 px sidebar. */
const mainAt = (left: number, windowWidth = 1200) => {
  document.querySelector("main")?.remove();
  const main = document.createElement("main");
  document.body.appendChild(main);
  vi.spyOn(main, "getBoundingClientRect").mockReturnValue(rect(left, windowWidth - left));
  Object.defineProperty(window, "innerWidth", { configurable: true, value: windowWidth });
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  resetExpandedPanels();
  document.querySelector("main")?.remove();
  Object.defineProperty(window, "innerWidth", { configurable: true, value: 1024 });
});

describe("ArtifactPreview: Expand", () => {
  let h: Harness | null = null;
  afterEach(() => {
    h?.unmount();
    h = null;
  });
  const open = async (a: Artifact, props: Partial<Parameters<typeof ArtifactPreview>[0]> = {}) => {
    h = mount(<ArtifactPreview artifacts={[a]} index={0} onClose={() => {}} onDownload={() => {}} onAttach={null} {...props} />);
    await h.flush();
    await h.flush();
  };
  const btn = () => h!.container.querySelector<HTMLButtonElement>('button[aria-label="Expand"], button[aria-label="Collapse"]')!;
  const card = () => h!.container.querySelector<HTMLElement>("[data-expanded], .max-w-\\[560px\\]")!;
  const press = (b: HTMLElement) => act(() => void b.click());

  it("has an Expand button in the header, right before the close button, named by what it does", async () => {
    stubText(NOTES);
    await open(file("notes.md", "text/markdown"));
    expect(btn().getAttribute("aria-label")).toBe("Expand");
    expect(btn().nextElementSibling).toBe(h!.container.querySelector('button[aria-label="Close preview"]'));
    expect(btn().className).toContain("wm-sheet-expand"); // the side panels' button, not a second design
    expect(card().hasAttribute("data-expanded")).toBe(false);
  });

  it("expanded, the card covers the main area, from main's left edge (the sidebar is not under it) to the window's right edge, and full height", async () => {
    stubText(NOTES);
    mainAt(256);
    await open(file("notes.md", "text/markdown"));
    press(btn());
    expect(btn().getAttribute("aria-label")).toBe("Collapse");
    expect(card().hasAttribute("data-expanded")).toBe(true);
    expect(card().style.left).toBe("256px");
    expect(card().style.width).toBe("944px");
    expect(card().style.top).toBe("0px");
    expect(card().style.bottom).toBe("0px");
    mainAt(0, 700); // the narrow layout: main is the whole window
    act(() => void window.dispatchEvent(new Event("resize")));
    expect(card().style.left).toBe("0px");
    expect(card().style.width).toBe("700px");
    press(btn());
    expect(card().hasAttribute("data-expanded")).toBe(false);
    expect(card().style.left).toBe("");
    expect(card().style.width).toBe("");
  });

  it("a markdown file is read in one column of at most 40rem with its long lines wrapped, only while expanded; code keeps the full width", async () => {
    stubText(NOTES);
    mainAt(256);
    await open(file("notes.md", "text/markdown"));
    const text = () => h!.container.querySelector<HTMLElement>('[data-testid="artifact-preview-text"]')!;
    const pre = () => text().querySelector("pre")!;
    expect(text().className).not.toContain("max-w-[40rem]");
    expect(pre().className).toContain("whitespace-pre");
    expect(pre().className).not.toContain("whitespace-pre-wrap");
    press(btn());
    expect(text().className).toContain("max-w-[40rem]");
    expect(pre().className).toContain("whitespace-pre-wrap");
    h!.unmount();
    stubText("const a = 1;\n");
    await open(file("a.ts", "text/plain"));
    expect(btn().getAttribute("aria-label")).toBe("Collapse"); // remembered, below
    expect(text().className).not.toContain("max-w-[40rem]");
    expect(pre().className).not.toContain("whitespace-pre-wrap");
  });

  it("Esc closes it while expanded, and focus stays on the button that was pressed", async () => {
    stubText(NOTES);
    const onClose = vi.fn();
    await open(file("notes.md", "text/markdown"), { onClose });
    const b = btn();
    b.focus();
    press(b);
    expect(document.activeElement).toBe(b);
    expect(btn()).toBe(b); // relabelled, not replaced
    act(() => void b.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("is remembered for the session: the next preview opens expanded", async () => {
    stubText(NOTES);
    await open(file("notes.md", "text/markdown"));
    press(btn());
    h!.unmount();
    await open(file("other.md", "text/markdown"));
    expect(btn().getAttribute("aria-label")).toBe("Collapse");
    expect(card().hasAttribute("data-expanded")).toBe(true);
  });
});

describe("ArtifactsPanel: Expand", () => {
  let h: Harness | null = null;
  afterEach(() => {
    h?.unmount();
    h = null;
  });
  const NOW = Date.now();
  const open = async (isOpen = true) => {
    installMockApi({ artifactsList: () => Promise.resolve({ sessionId: "ses_x", generatedAt: NOW, items: [], counts: { link: 0, image: 0, file: 0, plan: 0 }, degraded: [] }) });
    resetStore();
    h = mount(<ArtifactsPanel sessionId="ses_x" cwd="/proj" open={isOpen} />);
    await h.flush();
  };
  const btn = () => h!.container.querySelector<HTMLButtonElement>('button[aria-label="Expand"], button[aria-label="Collapse"]')!;
  const inner = () => h!.container.querySelector<HTMLElement>(".manta-artifacts-panel > div")!;
  const handle = () => h!.container.querySelector(".cursor-col-resize");

  it("has an Expand button in the header's top right, after Search", async () => {
    await open();
    expect(btn().getAttribute("aria-label")).toBe("Expand");
    expect(btn().previousElementSibling?.getAttribute("aria-label")).toBe("Search artifacts");
    expect(handle()).not.toBeNull();
  });

  it("expanded, the panel is the main area's width (the sidebar stays uncovered) and has no resize handle; collapsed it is its own width again", async () => {
    mainAt(256);
    await open();
    const before = inner().style.width;
    act(() => void btn().click());
    expect(btn().getAttribute("aria-label")).toBe("Collapse");
    expect(inner().style.width).toBe("944px");
    expect(handle()).toBeNull();
    act(() => void btn().click());
    expect(inner().style.width).toBe(before);
    expect(handle()).not.toBeNull();
  });

  it("a closed panel is not expanded, whatever was remembered; the memory applies when it opens", async () => {
    mainAt(256);
    await open();
    act(() => void btn().click());
    h!.unmount();
    await open(false);
    expect(inner().style.width).not.toBe("944px");
    h!.rerender(<ArtifactsPanel sessionId="ses_x" cwd="/proj" open={true} />);
    await h!.flush();
    expect(btn().getAttribute("aria-label")).toBe("Collapse");
    expect(inner().style.width).toBe("944px");
  });

  it("keeps focus on the button it pressed", async () => {
    await open();
    const b = btn();
    b.focus();
    act(() => void b.click());
    expect(document.activeElement).toBe(b);
  });
});

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem("manta_server", "https://box.test"); // the preview reads text from /api/peek on the box
});
