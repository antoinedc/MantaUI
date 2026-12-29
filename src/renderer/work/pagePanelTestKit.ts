// What the two PagePanel test files share (`PagePanel.test.tsx`, `PagePanel.pins.test.tsx`): the page's rows and addresses, and the hands that press and type in the panel.
import { act } from "react";
import { vi } from "vitest";
import type { ArtifactFeedbackTarget, ArtifactGet, ArtifactRow } from "../../shared/workTypes";
import { installDialogShim } from "./dialogShim";
import { art } from "./homeFixtures";
import { openArtifactPage } from "./pagePanelStore";

export const NOW = Date.now();
export type N = 1 | 2 | 3 | 4;
export const rowOf = (n: N, over: Partial<ArtifactRow> = {}): ArtifactRow =>
  art({ id: `art_p${n}`, kind: "page", action: "open", title: "Onboarding checklist: mockup", itemId: "itm_212", number: 212, agent: "product-designer", agentName: "Product designer", createdAt: NOW - [20 * 60, 120, 25, 2][n - 1] * 60_000, ready: n === 3, ...over });
const address = (n: N) => "https://box.test/artifact-pages/" + String(n).repeat(64);
export const URLS = { 1: address(1), 2: address(2), 3: address(3), 4: address(4) } as const;
/** What the box answers for version `n` of one page with three versions (v3 the latest). */
export const pageGot = (lineage: string, n: N, answers?: { n: number; text: string }[]): ArtifactGet => ({
  row: rowOf(n), context: null, availability: "available",
  page: { url: URLS[n], lineage, version: n, latestId: "art_p3", versions: [3, 2, 1].map((v) => ({ id: `art_p${v}`, version: v, createdAt: 1 })), feedback: [], ...(answers ? { answers } : {}) },
});

export const dialog = () => document.querySelector<HTMLDialogElement>('dialog[data-testid="wm-artifact-page"]')!;
export const frame = () => dialog().querySelector<HTMLIFrameElement>("iframe")!;
export const byText = (scope: ParentNode, re: RegExp, sel = "button") => [...scope.querySelectorAll<HTMLElement>(sel)].find((b) => re.test(b.textContent ?? ""));
export const type = async (el: HTMLTextAreaElement, value: string) =>
  act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
/** Press, then let what it started settle (`flush` is the file's own harness). */
export const presser = (flush: () => Promise<void>) => async (el: Element | null | undefined) => {
  await act(async () => void (el as HTMLElement).click());
  await flush();
};

export const TASK: ArtifactFeedbackTarget = { to: "task", running: false, agent: "product-designer", agentName: "Product designer", number: 212, project: "envie" };
export const SENT = { ok: true, delivery: "continue", agent: "product-designer", agentName: "Product designer", number: 212 };

/** The box as both files stub it, beside `artifactsGet`; `heard` collects who listens for artifact changes. */
export const boxMocks = (heard: Set<(p: { project: string }) => void>) => ({
  onArtifactsChanged: (cb: (p: { project: string }) => void) => {
    heard.add(cb);
    return () => void heard.delete(cb);
  },
  artifactsFeedbackTarget: () => Promise.resolve(TASK),
  artifactsSendFeedback: () => Promise.resolve(SENT),
  artifactsSharePage: () => Promise.resolve({ ok: true, url: "https://box.test/pages/share-0123", expiresAt: NOW + 7 * 86_400_000 }),
});

/** Open a page in the panel, then let it settle. */
export const opener = (flush: () => Promise<void>) => async (row: ArtifactRow = rowOf(3)) => {
  await act(async () => void openArtifactPage(row));
  await flush();
  await flush();
};

const openPopovers = new WeakSet<Element>();
const toggled = (el: HTMLElement, newState: "open" | "closed") => el.dispatchEvent(Object.assign(new Event("toggle"), { newState }));
let popoverClicks = false;

/**
 * The dialog, and the browser's popover as far as the panel uses it: showing and hiding (with `toggle`), one `auto` popover at a time, and a button's `popovertarget` (unless the click was prevented).
 * `shown` hears each popover that opens.
 */
export const installPageShims = (shown: (el: HTMLElement) => void = () => {}) => {
  installDialogShim();
  Object.defineProperty(HTMLElement.prototype, "popover", { configurable: true, get: () => null, set: () => {} });
  const matches = Element.prototype.matches;
  if (!("shimmed" in matches)) {
    Element.prototype.matches = Object.assign(
      function (this: Element, selector: string) {
        return selector === ":popover-open" ? openPopovers.has(this) && this.isConnected : matches.call(this, selector);
      },
      { shimmed: true },
    ) as typeof matches;
  }
  HTMLElement.prototype.hidePopover = vi.fn(function (this: HTMLElement) {
    if (!openPopovers.delete(this)) return;
    toggled(this, "closed");
  });
  HTMLElement.prototype.showPopover = vi.fn(function (this: HTMLElement) {
    for (const other of document.querySelectorAll<HTMLElement>('[popover="auto"]')) if (other !== this && openPopovers.has(other)) other.hidePopover();
    openPopovers.add(this);
    shown(this);
    toggled(this, "open");
  });
  if (popoverClicks) return;
  popoverClicks = true;
  document.addEventListener("click", (e) => {
    const button = (e.target as Element).closest?.("button[popovertarget]");
    const target = button && document.getElementById(button.getAttribute("popovertarget")!);
    if (!target || e.defaultPrevented) return;
    if (openPopovers.has(target)) target.hidePopover();
    else target.showPopover();
  });
};
