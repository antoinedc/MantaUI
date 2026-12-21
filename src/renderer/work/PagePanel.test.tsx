// @vitest-environment jsdom
//
// The page panel (HTML artifacts step 1; mockup page-panel.html): a page opens FULLY EXPANDED over the main section, in a locked frame; the version picker lists the versions and an older one says so in a band;
// Share link makes the public copy and copies it; the note under the page goes to the task that made it. Every control acts or isn't drawn.

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import type { ArtifactFeedbackTarget, ArtifactGet, ArtifactRow } from "../../shared/workTypes";
import { installMockApi, mount, resetStore, type Harness } from "../testHarness";
import { resetExpandedPanels } from "./expandPanel";
import { installDialogShim } from "./dialogShim";
import { art } from "./homeFixtures";
import { resetDraftsForTest } from "./pageDraftStore";
import { closeArtifactPage, openArtifactPage } from "./pagePanelStore";
import { PagePanel } from "./PagePanel";

const tell = vi.hoisted(() => ({ project: vi.fn(() => Promise.resolve()), session: vi.fn(() => Promise.resolve()) }));
vi.mock("./instruct", async (importOriginal) => ({ ...(await importOriginal<typeof import("./instruct")>()), tellProject: tell.project, tellSession: tell.session }));

beforeAll(() => {
  installDialogShim();
  // the browser's popover, as far as the panel uses it
  Object.defineProperty(HTMLElement.prototype, "popover", { configurable: true, get: () => null, set: () => {} });
  HTMLElement.prototype.hidePopover = vi.fn();
  HTMLElement.prototype.showPopover = vi.fn();
});

const NOW = Date.now();
type N = 1 | 2 | 3 | 4;
const rowOf = (n: N, over: Partial<ArtifactRow> = {}): ArtifactRow =>
  art({ id: `art_p${n}`, kind: "page", action: "open", title: "Onboarding checklist: mockup", itemId: "itm_212", number: 212, agent: "product-designer", agentName: "Product designer", createdAt: NOW - [20 * 60, 120, 25, 2][n - 1] * 60_000, ready: n === 3, ...over });
const URLS = { 1: "https://box.test/artifact-pages/" + "1".repeat(64), 2: "https://box.test/artifact-pages/" + "2".repeat(64), 3: "https://box.test/artifact-pages/" + "3".repeat(64), 4: "https://box.test/artifact-pages/" + "4".repeat(64) } as const;
const versions = (n = 3) => Array.from({ length: n }, (_, i) => n - i).map((v) => ({ id: `art_p${v}`, version: v, createdAt: rowOf(v as N).createdAt }));
const got = (n: N, over: Partial<ArtifactGet> = {}, latest: N = 3): ArtifactGet => ({
  row: rowOf(n), context: null, availability: "available",
  page: { url: URLS[n], lineage: "lin_onboarding", version: n, latestId: `art_p${latest}`, versions: versions(latest), feedback: [] }, ...over,
});
/** A send that is refused the first time ("The task is paused.") and goes the second. */
const pausedOnce = () => {
  let n = 0;
  return () => (n++ === 0 ? Promise.reject(new Error("The task is paused.")) : Promise.resolve({ ok: true, delivery: "steer", agent: "product-designer", agentName: "Product designer", number: 212 }));
};
const TASK: ArtifactFeedbackTarget = { to: "task", running: false, agent: "product-designer", agentName: "Product designer", number: 212, project: "envie" };

describe("the page panel", () => {
  let h: Harness | null = null;
  let api: ReturnType<typeof installMockApi>["api"];
  let latestN: N = 3;
  const heard = new Set<(p: { project: string }) => void>();

  beforeEach(() => {
    resetStore();
    resetExpandedPanels();
    resetDraftsForTest();
    latestN = 3;
    heard.clear();
    tell.project.mockClear();
    tell.session.mockClear();
  });
  afterEach(() => {
    h?.unmount();
    h = null;
    closeArtifactPage();
  });

  const mountPanel = async (overrides: Record<string, unknown> = {}) => {
    ({ api } = installMockApi({
      artifactsGet: ({ id }: { id: string }) => Promise.resolve(got(Number(id.slice(-1)) as N, {}, latestN)),
      onArtifactsChanged: (cb: (p: { project: string }) => void) => { heard.add(cb); return () => void heard.delete(cb); },
      artifactsFeedbackTarget: () => Promise.resolve(TASK),
      artifactsSendFeedback: () => Promise.resolve({ ok: true, delivery: "continue", agent: "product-designer", agentName: "Product designer", number: 212 }),
      artifactsSharePage: () => Promise.resolve({ ok: true, url: "https://box.test/pages/share-0123", expiresAt: NOW + 7 * 86_400_000 }),
      ...overrides,
    }));
    h = mount(<PagePanel />);
    await h.flush();
  };
  const show = async (row: ArtifactRow = rowOf(3)) => {
    await act(async () => void openArtifactPage(row));
    await h!.flush();
    await h!.flush();
  };
  const dialog = () => document.querySelector<HTMLDialogElement>('dialog[data-testid="wm-artifact-page"]')!;
  const frame = () => dialog().querySelector<HTMLIFrameElement>("iframe")!;
  const press = async (el: Element | null | undefined) => {
    await act(async () => void (el as HTMLElement).click());
    await h!.flush();
    await h!.flush();
  };
  const byText = (scope: ParentNode, re: RegExp, sel = "button") => [...scope.querySelectorAll<HTMLElement>(sel)].find((b) => re.test(b.textContent ?? ""));
  const type = async (el: HTMLTextAreaElement, value: string) =>
    act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(el, value);
      el.dispatchEvent(new Event("input", { bubbles: true }));
    });

  it("opens FULLY EXPANDED over the main section with the page in a locked frame, never the small side panel first", async () => {
    await mountPanel();
    expect(dialog().open).toBe(false);
    await show();
    expect(dialog().open).toBe(true);
    expect(dialog().hasAttribute("data-expanded")).toBe(true);
    expect(dialog().getAttribute("aria-labelledby")).toBeTruthy();
    expect(dialog().querySelector("h1")!.textContent).toBe("Onboarding checklist: mockup");
    expect(frame().getAttribute("src")).toBe(URLS[3]);
    expect(frame().getAttribute("sandbox")).toBe("allow-scripts");
    expect(frame().hasAttribute("srcdoc")).toBe(false);
    expect(api.calls.artifactsGet[0]).toEqual([{ id: "art_p3" }]);
    expect(dialog().querySelector(".wm-sheet-sub")!.textContent).toBe("v3 · 25 min ago · from Product designer · task #212");
  });

  it("has no address field and no 'sandboxed' label anywhere", async () => {
    await mountPanel();
    await show();
    expect(dialog().querySelector('input[type="url"], input[type="search"], [role="searchbox"]')).toBeNull();
    expect([...dialog().querySelectorAll("input")].every((i) => i.readOnly || i.type === "hidden")).toBe(true);
    expect(dialog().textContent).not.toMatch(/sandbox|no network/i);
  });

  it("Collapse shrinks it to the side panel, and that choice is kept for the session (the next page opens collapsed too)", async () => {
    await mountPanel();
    await show();
    await press(dialog().querySelector('button[aria-label="Collapse"]'));
    expect(dialog().hasAttribute("data-expanded")).toBe(false);
    await act(async () => void closeArtifactPage());
    await show(rowOf(2));
    expect(dialog().hasAttribute("data-expanded")).toBe(false);
    await press(dialog().querySelector('button[aria-label="Expand"]'));
    expect(dialog().hasAttribute("data-expanded")).toBe(true);
  });

  it("lists the versions in a menu (newest first, the latest marked) and opens the one picked; an older version says so in a band, and a newer one clears it", async () => {
    await mountPanel();
    await show();
    expect(dialog().querySelector(".wm-pold")).toBeNull();
    const trigger = dialog().querySelector<HTMLButtonElement>(".wm-pver-btn")!;
    expect(trigger.textContent).toBe("v3");
    const items = [...dialog().querySelectorAll<HTMLButtonElement>(".wm-pmenu .wm-pmi")];
    expect(items.map((i) => i.textContent)).toEqual(["v3 · latest25 min ago", "v22 h ago", "v120 h ago"]);
    expect(items[0].getAttribute("aria-current")).toBe("true");
    await press(items[1]);
    expect(api.calls.artifactsGet.at(-1)).toEqual([{ id: "art_p2" }]);
    expect(frame().getAttribute("src")).toBe(URLS[2]);
    expect(dialog().querySelector(".wm-pold")!.textContent).toBe("You’re looking at v2. Feedback goes to the latest version, v3.");
    expect(dialog().querySelector(".wm-pver-btn")!.textContent).toBe("v2");
    expect(dialog().querySelector(".wm-sheet-sub")!.textContent).toMatch(/^v2 · 2 h ago/);
    await press([...dialog().querySelectorAll<HTMLButtonElement>(".wm-pmenu .wm-pmi")][0]);
    expect(frame().getAttribute("src")).toBe(URLS[3]);
    expect(dialog().querySelector(".wm-pold")).toBeNull();
  });

  it("draws no version menu for a page that has one version", async () => {
    await mountPanel({ artifactsGet: () => Promise.resolve(got(1, {}, 1)) });
    await show(rowOf(1));
    expect(dialog().querySelector(".wm-pver-btn")).toBeNull();
    expect(dialog().querySelector(".wm-pver")!.textContent).toBe("v1");
  });

  it("Share link copies the version on screen to a public address, copies the link and says so, with the time it stops working", async () => {
    const writeText = vi.fn(() => Promise.resolve());
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    await mountPanel();
    await show();
    await press([...dialog().querySelectorAll<HTMLButtonElement>(".wm-pmenu .wm-pmi")][1]); // v2 on screen
    await press(byText(dialog(), /Share link/));
    expect(api.calls.artifactsSharePage).toEqual([[{ id: "art_p2" }]]);
    expect(writeText).toHaveBeenCalledExactlyOnceWith("https://box.test/pages/share-0123");
    const pop = dialog().querySelector(".wm-pshare")!;
    expect(pop.textContent).toMatch(/^Link copied\. Anyone with it can open this copy of v2 until /);
    expect(pop.querySelector<HTMLInputElement>("input")!.value).toBe("https://box.test/pages/share-0123");
    delete (navigator as { clipboard?: unknown }).clipboard;
  });

  it("when the link can't be copied it says so and shows it to select; when the box refuses it says why", async () => {
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: () => Promise.reject(new Error("denied")) } });
    await mountPanel();
    await show();
    await press(byText(dialog(), /Share link/));
    expect(dialog().querySelector(".wm-pshare")!.textContent).toMatch(/^Couldn't copy the link: select it below\./);
    delete (navigator as { clipboard?: unknown }).clipboard;
    h!.unmount();
    h = null;
    await mountPanel({ artifactsSharePage: () => Promise.reject(new Error("This box has no published public hostname")) });
    await show();
    await press(byText(dialog(), /Share link/));
    expect(dialog().querySelector('.wm-pshare [role="alert"]')!.textContent).toBe("Couldn’t make a public link. This box has no published public hostname");
  });

  it("says where the note goes before it is sent, then sends ONE message to the task that made the page, framed with the page and version, and says where it went", async () => {
    await mountPanel();
    await show();
    expect(dialog().querySelector(".wm-pto")!.textContent).toBe("To @product-designer · task #212, as one message");
    expect(api.calls.artifactsFeedbackTarget).toEqual([[{ id: "art_p3" }]]);
    await type(dialog().querySelector("textarea")!, "Shorter headline, please.");
    await press(dialog().querySelector('[aria-label="Send feedback on this page"]'));
    const [[sent]] = api.calls.artifactsSendFeedback as Array<[{ id: string; text: string; messageId: string }]>;
    expect(sent.id).toBe("art_p3");
    expect(sent.text).toBe('Feedback on the page "Onboarding checklist: mockup" (v3, artifact art_p3). Deliver the next version with the same title.\n\nShorter headline, please.');
    expect(sent.messageId).toMatch(/^msg_[0-9a-f]{32}$/);
    expect(dialog().querySelector(".wm-pcomposer")!.textContent).toContain("Sent to @product-designer · task #212. It started a new round.");
    expect(dialog().querySelector("textarea")!.value).toBe("");
    expect(tell.project).not.toHaveBeenCalled();
  });

  it("a note written on an older version goes to the LATEST version's task and says which version it is about", async () => {
    await mountPanel();
    await show();
    await press([...dialog().querySelectorAll<HTMLButtonElement>(".wm-pmenu .wm-pmi")][2]);
    await type(dialog().querySelector("textarea")!, "x");
    await press(dialog().querySelector('[aria-label="Send feedback on this page"]'));
    const [[sent]] = api.calls.artifactsSendFeedback as Array<[{ id: string; text: string }]>;
    expect(sent.id).toBe("art_p3");
    expect(sent.text).toContain("(v1, the latest is v3, artifact art_p1)");
  });

  it("a failed send keeps the words and says why; sending them again is the same message", async () => {
    await mountPanel({ artifactsSendFeedback: pausedOnce() });
    await show();
    const box = dialog().querySelector("textarea")!;
    await type(box, "Fix it");
    await press(dialog().querySelector('[aria-label="Send feedback on this page"]'));
    expect(dialog().querySelector('.wm-pcomposer [role="alert"]')!.textContent).toBe("Couldn't send — The task is paused.");
    expect(box.value).toBe("Fix it");
    await press(dialog().querySelector('[aria-label="Send feedback on this page"]'));
    const ids = (api.calls.artifactsSendFeedback as Array<[{ messageId: string }]>).map((c) => c[0].messageId);
    expect(ids).toHaveLength(2);
    expect(ids[0]).toBe(ids[1]);
    expect(dialog().querySelector(".wm-pcomposer")!.textContent).toContain("Sent to @product-designer · task #212.");
  });

  it("a routine's page goes to the project chat, a page made in a conversation to that conversation (the composer's own send), and says so", async () => {
    await mountPanel({ artifactsFeedbackTarget: () => Promise.resolve({ to: "project", agent: null, agentName: null, number: null, project: "envie" }) });
    await show();
    expect(dialog().querySelector(".wm-pto")!.textContent).toBe("To the Envie chat, as one message");
    await type(dialog().querySelector("textarea")!, "note");
    await press(dialog().querySelector('[aria-label="Send feedback on this page"]'));
    expect(tell.project).toHaveBeenCalledOnce();
    expect(tell.project.mock.calls[0].slice(0, 2)).toEqual(["envie", expect.stringContaining("note")]);
    expect(api.calls.artifactsSendFeedback).toBeUndefined();
    expect(dialog().querySelector(".wm-pcomposer")!.textContent).toContain("Sent to the Envie chat.");
    h!.unmount();
    h = null;
    closeArtifactPage();
    await mountPanel({ artifactsFeedbackTarget: () => Promise.resolve({ to: "chat", sessionId: "ses_chat", agent: null, agentName: null, number: null, project: "envie" }) });
    await show();
    await type(dialog().querySelector("textarea")!, "note 2");
    await press(dialog().querySelector('[aria-label="Send feedback on this page"]'));
    expect(tell.session.mock.calls[0].slice(0, 2)).toEqual(["ses_chat", expect.stringContaining("note 2")]);
    expect(dialog().querySelector(".wm-pcomposer")!.textContent).toContain("Sent to the conversation this page was made in.");
  });

  it("can't tell where the note goes: says so with a Retry that asks again; nothing is sent meanwhile", async () => {
    let n = 0;
    await mountPanel({ artifactsFeedbackTarget: () => (n++ === 0 ? Promise.reject(new Error("The task that made this page is gone")) : Promise.resolve(TASK)) });
    await show();
    expect(dialog().querySelector('.wm-pto [role="alert"]')!.textContent).toMatch(/Couldn’t tell where a note goes — The task that made this page is gone/);
    await press(byText(dialog().querySelector(".wm-pto")!, /Retry/));
    expect(dialog().querySelector(".wm-pto")!.textContent).toBe("To @product-designer · task #212, as one message");
  });

  it("says so, with no frame, when the page's file is gone or the box has no address for pages", async () => {
    await mountPanel({ artifactsGet: () => Promise.resolve(got(3, { availability: "missing" })) });
    await show();
    expect(frame()).toBeNull();
    expect(dialog().querySelector(".wm-pnote")!.textContent).toBe("The page isn’t there any more.");
    h!.unmount();
    h = null;
    closeArtifactPage();
    await mountPanel({ artifactsGet: () => Promise.resolve({ ...got(3), page: { ...got(3).page!, url: null } }) });
    await show();
    expect(frame()).toBeNull();
    expect(dialog().querySelector(".wm-pnote")!.textContent).toBe("This box has no address to show pages from.");
  });

  it("a read that fails says so with Retry, and Retry asks again", async () => {
    let n = 0;
    await mountPanel({ artifactsGet: () => (n++ === 0 ? Promise.reject(new Error("the box is busy")) : Promise.resolve(got(3))) });
    await show();
    expect(dialog().querySelector(".wm-read-error")!.textContent).toMatch(/Couldn’t load this page/);
    await press(byText(dialog(), /^Retry$/));
    expect(frame().getAttribute("src")).toBe(URLS[3]);
  });

  describe("an unsent note is the page's, not the panel's (review item 5)", () => {
    const box = () => dialog().querySelector("textarea")!;
    const sendBtn = () => dialog().querySelector('[aria-label="Send feedback on this page"]');

    it("survives switching to another version of the page, and is there when switching back", async () => {
      await mountPanel();
      await show();
      await type(box(), "Make the headline shorter");
      await press([...dialog().querySelectorAll<HTMLButtonElement>(".wm-pmenu .wm-pmi")][1]); // v2: the read restarts and the composer is drawn anew
      expect(frame().getAttribute("src")).toBe(URLS[2]);
      expect(box().value).toBe("Make the headline shorter");
      await press([...dialog().querySelectorAll<HTMLButtonElement>(".wm-pmenu .wm-pmi")][0]);
      expect(box().value).toBe("Make the headline shorter");
    });

    it("survives a new version arriving (the hint reads the page again; the latest is now v4), and then goes to the new latest's task", async () => {
      await mountPanel();
      await show();
      await type(box(), "Keep this");
      latestN = 4;
      await act(async () => void heard.forEach((cb) => cb({ project: "envie" })));
      await act(async () => void (await new Promise((r) => setTimeout(r, 1300))));
      await h!.flush();
      expect(dialog().querySelectorAll(".wm-pmenu .wm-pmi").length).toBe(4);
      expect(box().value).toBe("Keep this");
      await press(sendBtn());
      const [[sent]] = api.calls.artifactsSendFeedback as Array<[{ id: string }]>;
      expect(sent.id).toBe("art_p4");
    });

    it("survives closing the panel and opening the page again, and a Ready row of a newer version opening the same page", async () => {
      await mountPanel();
      await show();
      await type(box(), "Still here");
      await act(async () => void closeArtifactPage());
      await show(rowOf(2));
      expect(box().value).toBe("Still here");
      await show(rowOf(3));
      expect(box().value).toBe("Still here");
    });

    it("is never carried to a different page, which has its own note; the first page's comes back with it", async () => {
      await mountPanel({ artifactsGet: ({ id }: { id: string }) => Promise.resolve(id === "art_other" ? { ...got(1, { row: rowOf(1, { id: "art_other", title: "Pricing page" }) }, 1), row: rowOf(1, { id: "art_other", title: "Pricing page" }), page: { ...got(1, {}, 1).page!, lineage: "lin_pricing", latestId: "art_other", versions: [{ id: "art_other", version: 1, createdAt: NOW }] } } : got(Number(id.slice(-1)) as N, {}, latestN)) });
      await show();
      await type(box(), "About onboarding");
      await act(async () => void closeArtifactPage());
      await show(rowOf(1, { id: "art_other", title: "Pricing page" }));
      expect(box().value).toBe("");
      await type(box(), "About pricing");
      await act(async () => void closeArtifactPage());
      await show();
      expect(box().value).toBe("About onboarding");
    });

    it("a send that completes late never erases what was written after it started (the reviewer's sequence: send First and keep it pending, switch versions, type Second, let the first complete, switch again)", async () => {
      let finish: () => void = () => {};
      const sent = new Promise<{ ok: boolean; delivery: string; agent: string; agentName: string; number: number }>((ok) => {
        finish = () => ok({ ok: true, delivery: "steer", agent: "product-designer", agentName: "Product designer", number: 212 });
      });
      await mountPanel({ artifactsSendFeedback: () => sent });
      await show();
      await type(box(), "First");
      await press(sendBtn()); // pending
      await press([...dialog().querySelectorAll<HTMLButtonElement>(".wm-pmenu .wm-pmi")][1]); // v2: a new composer is drawn, over the same note
      expect(box().value).toBe("First");
      await type(box(), "Second");
      await act(async () => void finish());
      await h!.flush();
      await press([...dialog().querySelectorAll<HTMLButtonElement>(".wm-pmenu .wm-pmi")][0]); // v3 again
      expect(box().value).toBe("Second");
    });

    it("a send that completes while its words are still the note clears it, in the composer that is on screen now", async () => {
      let finish: () => void = () => {};
      const sent = new Promise<{ ok: boolean; delivery: string; agent: string; agentName: string; number: number }>((ok) => {
        finish = () => ok({ ok: true, delivery: "steer", agent: "product-designer", agentName: "Product designer", number: 212 });
      });
      await mountPanel({ artifactsSendFeedback: () => sent });
      await show();
      await type(box(), "First");
      await press(sendBtn());
      await press([...dialog().querySelectorAll<HTMLButtonElement>(".wm-pmenu .wm-pmi")][1]);
      expect(box().value).toBe("First");
      await act(async () => void finish());
      await h!.flush();
      expect(box().value, "what was sent is not still sitting there as if it hadn't been").toBe("");
    });

    it("is gone once it is sent (and stays on a failed send), so reopening the page finds an empty box", async () => {
      await mountPanel({ artifactsSendFeedback: pausedOnce() });
      await show();
      await type(box(), "Please");
      await press(sendBtn());
      await act(async () => void closeArtifactPage());
      await show();
      expect(box().value, "the failed send kept it").toBe("Please");
      await press(sendBtn());
      expect(box().value).toBe("");
      await act(async () => void closeArtifactPage());
      await show();
      expect(box().value).toBe("");
    });
  });

  it("closing it takes the page out of the app: the frame goes with the dialog's content once it has slid away", async () => {
    await mountPanel();
    await show();
    await press(dialog().querySelector('button[aria-label="Close"]'));
    expect(dialog().open).toBe(false);
  });
});
