// @vitest-environment jsdom
//
// The page panel (HTML artifacts step 1; mockup page-panel.html): a page opens FULLY EXPANDED over the main section, in a locked frame; the version picker lists the versions and an older one says so in a band;
// Share link makes the public copy and copies it; the note under the page goes to the task that made it. Every control acts or isn't drawn.

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import type { ArtifactGet } from "../../shared/workTypes";
import { installMockApi, mount, resetStore, type Harness } from "../testHarness";
import { useStore } from "../store";
import { resetExpandedPanels } from "./expandPanel";
import { resetDraftsForTest } from "./pageDraftStore";
import { resetExplorerStore, setSidebarHidden, toggleSidebarHidden, useSidebarHidden } from "../explorer/explorerStore";
import { SIDEBAR_HIDDEN_KEY } from "../explorer/layout";
import { NARROW_QUERY } from "../shell/WmNarrow";
import { closeArtifactPage } from "./pagePanelStore";
import { PagePanel } from "./PagePanel";
import { boxMocks, installPageShims, byText, dialog, frame, NOW, opener, presser, rowOf, type, URLS, TASK, type N } from "./pagePanelTestKit";

const tell = vi.hoisted(() => ({ project: vi.fn(() => Promise.resolve()), session: vi.fn(() => Promise.resolve()) }));
vi.mock("./instruct", async (importOriginal) => ({ ...(await importOriginal<typeof import("./instruct")>()), tellProject: tell.project, tellSession: tell.session }));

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
/** A send that stays pending until `finish()` is called. */
const pendingSend = () => {
  let finish: () => void = () => {};
  let fail: (e: Error) => void = () => {};
  const sent = new Promise<{ ok: boolean; delivery: string; agent: string; agentName: string; number: number }>((ok, no) => {
    finish = () => ok({ ok: true, delivery: "steer", agent: "product-designer", agentName: "Product designer", number: 212 });
    fail = no;
  });
  return { send: () => sent, finish, fail };
};

describe("the page panel", () => {
  beforeAll(() => installPageShims());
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
      ...boxMocks(heard),
      ...overrides,
    }));
    h = mount(<PagePanel />);
    await h.flush();
  };
  const show = opener(() => h!.flush());
  const press = presser(async () => {
    await h!.flush();
    await h!.flush();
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
    expect(dialog().querySelector(".wm-sheet-sub")).toBeNull();
    expect(dialog().querySelector(".wm-pver-btn")!.getAttribute("title")).toBe("Made 25 min ago");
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
    expect(dialog().querySelector(".wm-pver-btn")!.getAttribute("title")).toBe("Made 2 h ago");
    await press([...dialog().querySelectorAll<HTMLButtonElement>(".wm-pmenu .wm-pmi")][0]);
    expect(frame().getAttribute("src")).toBe(URLS[3]);
    expect(dialog().querySelector(".wm-pold")).toBeNull();
  });

  it("says what changed in the version on screen, under the head and under each version in the menu; an older version says both in one band; text with HTML in it shows as text", async () => {
    const texts: Partial<Record<N, string>> = { 2: "The <b>headline</b> is **shorter**.", 3: "Step 2 moved up." };
    const withChanges = (n: N) => {
      const out = got(n);
      out.page = { ...out.page!, ...(texts[n] ? { changes: texts[n] } : {}), versions: out.page!.versions.map((v) => ({ ...v, ...(texts[v.version as N] ? { changes: texts[v.version as N] } : {}) })) };
      return out;
    };
    await mountPanel({ artifactsGet: ({ id }: { id: string }) => Promise.resolve(withChanges(Number(id.slice(-1)) as N)) });
    await show();
    const band = () => [...dialog().querySelectorAll(".wm-pold")].map((p) => [...p.children].map((c) => c.textContent));
    const items = () => [...dialog().querySelectorAll<HTMLButtonElement>(".wm-pmenu .wm-pmi")];
    expect(band()).toEqual([["Changed since v2: Step 2 moved up."]]);
    expect(items().map((i) => i.querySelector(".wm-pmi-changes")?.textContent)).toEqual(["Step 2 moved up.", "The <b>headline</b> is **shorter**.", undefined]);
    await press(items()[1]);
    expect(band()).toEqual([["You’re looking at v2. Feedback goes to the latest version, v3.", "Changed since v1: The <b>headline</b> is **shorter**."]]);
    expect(dialog().querySelector(".wm-pold b, .wm-pold strong, .wm-pvers b, .wm-pvers strong")).toBeNull();
    await press(items()[2]);
    expect(band()).toEqual([["You’re looking at v1. Feedback goes to the latest version, v3."]]);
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

    /** Send "First" and keep it pending, then switch to v2 (a new composer is drawn over the same note). */
    const sendFirstThenSwitch = async () => {
      const pending = pendingSend();
      await mountPanel({ artifactsSendFeedback: pending.send });
      await show();
      await type(box(), "First");
      await press(sendBtn());
      await press([...dialog().querySelectorAll<HTMLButtonElement>(".wm-pmenu .wm-pmi")][1]);
      expect(box().value).toBe("First");
      return async () => {
        await act(async () => void pending.finish());
        await h!.flush();
      };
    };

    it("a send that completes late never erases what was written after it started (the reviewer's sequence: send First and keep it pending, switch versions, type Second, let the first complete, switch again)", async () => {
      const complete = await sendFirstThenSwitch();
      await type(box(), "Second");
      await complete();
      await press([...dialog().querySelectorAll<HTMLButtonElement>(".wm-pmenu .wm-pmi")][0]); // v3 again
      expect(box().value).toBe("Second");
    });

    it("a send that completes while its words are still the note clears it, in the composer that is on screen now", async () => {
      const complete = await sendFirstThenSwitch();
      await complete();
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

  describe("the one-row head", () => {
    it("says each thing once: the title (full in its tooltip) names the dialog and takes focus, no Page pill, no subtitle, the version only in its control", async () => {
      await mountPanel();
      await show();
      const head = dialog().querySelector(".wm-sheet-head")!;
      const heading = document.getElementById(dialog().getAttribute("aria-labelledby")!)!;
      expect(heading.textContent).toBe("Onboarding checklist: mockup");
      expect(heading.querySelector("[title]")!.getAttribute("title")).toBe("Onboarding checklist: mockup");
      expect(document.activeElement).toBe(heading);
      expect(head.querySelector(".wm-sheet-bar .wm-pbar")).not.toBeNull();
      expect(head.querySelector(".wm-sheet-sub, .wm-pill")).toBeNull();
      expect(head.textContent!.match(/v3/g)!.length, "in the control and its menu's line only").toBe(2);
      expect([...head.querySelectorAll('button[aria-label="Collapse"], button[aria-label="Close"]')]).toHaveLength(2);
    });
  });

  describe("the sidebar makes room", () => {
    const hidden = () => document.querySelector("output")!.textContent;
    function Sidebar() {
      return <output>{useSidebarHidden() ? "hidden" : "shown"}</output>;
    }
    let writes: string[];
    beforeEach(() => {
      localStorage.clear();
      resetExplorerStore();
      writes = [];
      vi.spyOn(Storage.prototype, "setItem").mockImplementation((k) => void writes.push(k));
    });
    afterEach(() => {
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    });
    const mountWithSidebar = async () => {
      await mountPanel();
      const panel = h!;
      const side = mount(<Sidebar />);
      h = { ...panel, unmount: () => { side.unmount(); panel.unmount(); } };
    };
    const close = () => press(dialog().querySelector('button[aria-label="Close"]'));

    it("was showing: hidden while the page is open (also from page to page), back on close, and nothing is saved", async () => {
      await mountWithSidebar();
      expect(hidden()).toBe("shown");
      await show();
      expect(hidden()).toBe("hidden");
      await show(rowOf(2, { id: "art_p2" }));
      expect(hidden()).toBe("hidden");
      await close();
      expect(hidden()).toBe("shown");
      expect(writes).not.toContain(SIDEBAR_HIDDEN_KEY);
    });

    it("collapsed to the side it comes back; expanded again it goes", async () => {
      await mountWithSidebar();
      await show();
      await press(dialog().querySelector('button[aria-label="Collapse"]'));
      expect(hidden()).toBe("shown");
      await press(dialog().querySelector('button[aria-label="Expand"]'));
      expect(hidden()).toBe("hidden");
    });

    it("was hidden by the person: still hidden after", async () => {
      await mountWithSidebar();
      await act(async () => void setSidebarHidden(true));
      await show();
      await close();
      expect(hidden()).toBe("hidden");
    });

    it("the person's choice while the page is open wins: reopened then stays shown; hidden again stays hidden", async () => {
      await mountWithSidebar();
      await show();
      await act(async () => void toggleSidebarHidden());
      expect(hidden()).toBe("shown");
      await close();
      expect(hidden()).toBe("shown");
      await show();
      await act(async () => void toggleSidebarHidden());
      await act(async () => void toggleSidebarHidden());
      expect(hidden()).toBe("hidden");
      await close();
      expect(hidden()).toBe("hidden");
    });

    it("closed any way (the page closed from outside): it comes back", async () => {
      await mountWithSidebar();
      await show();
      await act(async () => void closeArtifactPage());
      expect(hidden()).toBe("shown");
    });

    it("the narrow layout has no sidebar to collapse: nothing happens", async () => {
      vi.stubGlobal("matchMedia", (q: string) => ({ matches: q === NARROW_QUERY, addEventListener() {}, removeEventListener() {} }));
      await mountWithSidebar();
      await show();
      expect(hidden()).toBe("shown");
    });
  });

  describe("sending", () => {
    const sendBtn = () => dialog().querySelector<HTMLButtonElement>('.wm-pcomposer button[aria-label^="Send"]')!;
    const typeNote = async (words: string) => {
      const box = dialog().querySelector<HTMLTextAreaElement>(".wm-pcomposer textarea")!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, words);
        box.dispatchEvent(new Event("input", { bubbles: true }));
      });
    };

    it("the send button shows a spinner, is named Sending… and can't be pressed twice", async () => {
      const { send, finish } = pendingSend();
      await mountPanel({ artifactsSendFeedback: send });
      await show();
      await typeNote("Shorter.");
      const btn = sendBtn();
      expect(btn.getAttribute("aria-busy")).toBeNull();
      await act(async () => {
        btn.click();
        btn.click();
      });
      await h!.flush();
      expect(btn.getAttribute("aria-label")).toBe("Sending…");
      expect(btn.getAttribute("aria-busy")).toBe("true");
      expect(btn.disabled).toBe(true);
      expect(btn.querySelector(".animate-spin.motion-reduce\\:animate-none")).not.toBeNull();
      expect(api.calls.artifactsSendFeedback).toHaveLength(1);
      await act(async () => void finish());
      await h!.flush();
      expect(sendBtn().getAttribute("aria-busy")).toBeNull();
    });

    /** Send "First" and keep it pending. The composer that sent is then replaced by the version menu, or by closing and reopening. */
    const sendAndKeepPending = async () => {
      const pending = pendingSend();
      await mountPanel({ artifactsSendFeedback: pending.send });
      await show();
      await typeNote("First");
      await press(sendBtn());
      return pending;
    };
    const switchToV2 = () => press([...dialog().querySelectorAll<HTMLButtonElement>(".wm-pmenu .wm-pmi")][1]);
    const closeAndReopen = async () => {
      await act(async () => closeArtifactPage());
      await act(async () => void (await new Promise((r) => setTimeout(r, 400))));
      await show();
    };

    for (const [how, replace] of [["a version switch", switchToV2], ["closing and reopening", closeAndReopen]] as const) {
      it(`after ${how} the send in flight is still shown and can't be sent again; when it completes the button is free`, async () => {
        const { finish } = await sendAndKeepPending();
        await replace();
        expect(sendBtn().getAttribute("aria-label")).toBe("Sending…");
        expect(sendBtn().disabled).toBe(true);
        await press(sendBtn());
        await act(async () => void dialog().querySelector(".wm-pcomposer textarea")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })));
        expect(api.calls.artifactsSendFeedback).toHaveLength(1);
        await act(async () => void finish());
        await h!.flush();
        expect(sendBtn().getAttribute("aria-busy")).toBeNull();
      });

      it(`a send that fails after ${how} says so, keeps the words, and typing clears the line`, async () => {
        const { fail } = await sendAndKeepPending();
        await replace();
        await act(async () => void fail(new Error("the box said no")));
        await h!.flush();
        expect(dialog().querySelector<HTMLTextAreaElement>(".wm-pcomposer textarea")!.value).toBe("First");
        expect(dialog().querySelector(".wm-pcomposer")!.textContent).toContain("Couldn't send — the box said no");
        expect(sendBtn().getAttribute("aria-busy")).toBeNull();
        await typeNote("First, again");
        expect(dialog().querySelector(".wm-pcomposer")!.textContent).not.toContain("Couldn't send");
      });
    }

    it("still finding who made the page is not sending: disabled, no spinner", async () => {
      await mountPanel({ artifactsFeedbackTarget: () => new Promise(() => {}) });
      await show();
      expect(sendBtn().disabled).toBe(true);
      expect(sendBtn().getAttribute("aria-busy")).toBeNull();
      expect(sendBtn().querySelector(".animate-spin")).toBeNull();
    });
  });

  // a toast is held while this modal is open, so what became of a link is said in the panel itself
  describe("a link pressed in the page that doesn't open", () => {
    const BLOCKED = "The page tried to open a link without a click on it, so it was blocked.";
    const alerts = () => [...dialog().querySelectorAll('[role="alert"]')].map((e) => e.textContent);
    const toasts = () => useStore.getState().appToasts;
    const desktop = (openPageLink: () => Promise<{ opened: boolean }>) => void ((window as unknown as { __mantaPreload: unknown }).__mantaPreload = { openPageLink });
    const pressLink = async () => {
      await act(async () => void window.dispatchEvent(new MessageEvent("message", { data: { open: "https://example.com/docs" }, source: frame().contentWindow })));
      await h!.flush();
    };
    beforeEach(() => useStore.setState({ appToasts: [] }));
    afterEach(() => void ((window as unknown as { __mantaPreload: unknown }).__mantaPreload = null));

    it("blocked: the panel says so, and no toast is queued for later", async () => {
      desktop(() => Promise.resolve({ opened: false }));
      await mountPanel();
      await show();
      await pressLink();
      expect(alerts()).toEqual([BLOCKED]);
      expect(toasts()).toEqual([]);
    });

    it("failed: the panel says so", async () => {
      desktop(() => Promise.reject(new Error("boom")));
      await mountPanel();
      await show();
      await pressLink();
      expect(alerts()).toEqual(["Couldn’t open the link in your browser."]);
      expect(toasts()).toEqual([]);
    });

    it("the sentence goes when a later link opens", async () => {
      let opened = false;
      desktop(() => Promise.resolve({ opened }));
      await mountPanel();
      await show();
      await pressLink();
      expect(alerts()).toEqual([BLOCKED]);
      opened = true;
      await pressLink();
      expect(alerts()).toEqual([]);
    });

    it("the sentence is the version's own: another version doesn't carry it", async () => {
      desktop(() => Promise.resolve({ opened: false }));
      await mountPanel();
      await show();
      await pressLink();
      expect(alerts()).toEqual([BLOCKED]);
      await press([...dialog().querySelectorAll<HTMLButtonElement>(".wm-pmenu .wm-pmi")][1]);
      expect(frame().getAttribute("src")).toBe(URLS[2]);
      expect(alerts()).toEqual([]);
    });
  });

  describe("room at the page's end for the floating composer", () => {
    const posted: unknown[] = [];
    const loadedFrame = async () => {
      posted.length = 0;
      Object.defineProperty(HTMLElement.prototype, "offsetHeight", { configurable: true, get() { return (this as HTMLElement).classList.contains("wm-pfloat") ? 150 : 0; } });
      await mountPanel();
      await show();
      vi.spyOn(frame().contentWindow!, "postMessage").mockImplementation(((m: unknown) => void posted.push(m)) as never);
      await act(async () => void frame().dispatchEvent(new Event("load")));
      await h!.flush();
    };
    const answer = async (data: unknown) => {
      await act(async () => void window.dispatchEvent(new MessageEvent("message", { data, source: frame().contentWindow })));
    };
    const wait = () => act(async () => void (await new Promise((r) => setTimeout(r, 1700))));
    const view = () => dialog().querySelector<HTMLElement>(".wm-pview")!;
    afterEach(() => {
      delete (HTMLElement.prototype as { offsetHeight?: number }).offsetHeight;
      vi.restoreAllMocks();
    });

    it("asks the loaded page for the composer's height plus the blur's reach, and leaves the frame full height once it answers", async () => {
      await loadedFrame();
      expect(posted).toContainEqual({ mantaEndSpace: { px: 174 } });
      await answer({ endSpace: 174 });
      await wait();
      expect(view().hasAttribute("data-noroom")).toBe(false);
    });

    it("a box without the script never answers (a malformed answer is none): the frame stops above the composer", async () => {
      await loadedFrame();
      await answer({ endSpace: "174" });
      await answer({ endSpace: 174, more: 1 });
      await wait();
      expect(view().hasAttribute("data-noroom")).toBe(true);
      expect(view().style.getPropertyValue("--wm-pfloat-h")).toBe("150px");
    });
  });

});
