// @vitest-environment jsdom
//
// The voice call inside the real App, against a fake box (spec 2026-12-27-voice-mode-v1.md §2, §5): Talk only where voice is available, the bar in place of the composer on every screen, and
// the window commands done through the functions the clicks use.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { installCanvasStub, mount, resetStore, type Harness } from "./testHarness";
import { pairEnvie } from "./work/appTestSupport";
import { useStore } from "./store";
import { resetPackageAgentsForTest } from "./packageAgents";
import { installWork } from "./work/conversationTestSupport";
import { installPageShims } from "./work/pagePanelTestKit";
import { closeArtifactPage, openArtifactPage } from "./work/pagePanelStore";
import { closeWorkItem, openWorkItem } from "./work/taskPanelStore";
import { endVisit } from "./work/projectVisit";
import { art, countsData, homeData } from "./work/homeFixtures";
import { itemData, projectData } from "./work/projectFixtures";
import { endCall, getCall, setCallDeps, startCall } from "./voiceCall/call";
import { resetWindowCommands, runWindowCommand } from "./voiceCall/windowCommands";
import { fakeCall } from "./voiceCall/fakeCall";

const platform = vi.hoisted(() => ({ mac: true }));
vi.mock("./platform", async (real) => ({
  ...(await real<typeof import("./platform")>()),
  get IS_MAC() {
    return platform.mac;
  },
}));

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).__MANTA_CHANNEL__ = "prod";
installCanvasStub();
const { App } = await import("./App");
const explorerStore = await import("./explorer/explorerStore");

const PROJECTS = [
  {
    tmuxSession: "envie",
    defaultCwd: "/home/u/envie",
    attached: false,
    windows: [{ index: 0, name: "Manta", active: true, paneCurrentPath: "/home/u/envie", opencodeSessionId: "ses_envie" }],
  },
];
const PAGE = art({ id: "art_login", kind: "page", action: "open", title: "Login page" });

describe("a voice call in App", () => {
  let h: Harness | null = null;
  const all = <T extends HTMLElement = HTMLElement>(sel: string) => [...document.querySelectorAll<T>(sel)];
  const q = <T extends HTMLElement = HTMLElement>(sel: string) => document.querySelector<T>(sel);
  const buttons = (name: string) => all<HTMLButtonElement>("button").filter((b) => b.textContent === name);
  const talk = () => buttons("Talk")[0];
  const bar = () => q('[data-testid="voice-bar"]');
  const barButton = (name: string) => [...bar()!.querySelectorAll("button")].find((b) => b.textContent === name)!;
  const settle = async () => {
    await h!.flush();
    await h!.flush();
  };
  const press = async (el: HTMLElement) => {
    await act(async () => void el.click());
    await settle();
  };
  const composerBox = () => q('[data-testid="voice-bar"]') && all<HTMLTextAreaElement>(".manta-composer textarea")[0];

  const activate = vi.fn((tmuxSession: string, windowIndex: number) => {
    useStore.setState((s) => ({ activeProjectName: tmuxSession, activeWindowByProject: { ...s.activeWindowByProject, [tmuxSession]: windowIndex }, navSeq: s.navSeq + 1, activeDraftId: null }));
    return Promise.resolve();
  });

  async function mountApp(overrides: Record<string, unknown> = {}, absent: string[] = []) {
    await installWork({
      voiceStatus: () => Promise.resolve({ available: true }),
      workCounts: () => Promise.resolve(countsData()),
      workHome: () => Promise.resolve(homeData()),
      workProject: () => Promise.resolve(projectData()),
      workItem: () => Promise.resolve(itemData()),
      artifactsReady: () => Promise.resolve({ rows: [], counts: { byProject: {}, total: 0 } }),
      workActivity: () => Promise.resolve({ rows: [], nextCursor: null }),
      artifactsGet: () =>
        Promise.resolve({
          row: PAGE,
          availability: "available",
          page: { url: "https://box.test/artifact-pages/login", version: 1, latestId: "art_login", lineage: "login", versions: [{ id: "art_login", version: 1, createdAt: 0 }] },
        }),
      artifactsFeedbackTarget: () => Promise.resolve({ to: "project", sessionId: "ses_envie" }),
      agentsList: () => Promise.resolve([]),
      agentsOpenProjectChat: () => Promise.resolve({ tmuxSession: "envie", windowIndex: 0 }),
      ...overrides,
    }, absent);
    resetPackageAgentsForTest();
    act(() => pairEnvie(PROJECTS, activate));
    h = mount(<App />);
    await settle();
    await settle();
  }

  /** Opens the project's conversation the way the rail does, then presses Talk. */
  async function startTalking() {
    const f = fakeCall({ command: runWindowCommand });
    await act(async () => void (await runWindowCommand("open_project", { project: "envie" })));
    await settle();
    await press(q('nav[aria-label="Project view"] button:nth-of-type(2)')!);
    // (the opened conversation focuses its message box a frame later; a browser ignores that once the call hides the box, jsdom doesn't)
    await act(() => new Promise<void>((done) => requestAnimationFrame(() => done())));
    await press(talk());
    await act(async () => f.answer());
    await settle();
    return f;
  }

  beforeEach(() => {
    platform.mac = true;
    installPageShims();
    localStorage.clear();
    explorerStore.resetExplorerStore();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (window as any).__mantaPreload = null;
    resetStore();
    resetWindowCommands();
  });
  afterEach(() => {
    act(() => {
      endCall();
      closeArtifactPage();
      closeWorkItem();
    });
    setCallDeps(null);
    h?.unmount();
    h = null;
    endVisit("envie");
  });

  async function toConversation() {
    await mountApp();
    await press(q('[data-testid="wm-project-card"][data-slug="envie"]')!);
    await press(q('nav[aria-label="Project view"] button:nth-of-type(2)')!);
  }

  it("draws Talk in the conversation's composer when voice is available on a Mac", async () => {
    await toConversation();
    expect(buttons("Talk")).toHaveLength(1);
    expect(talk().closest(".manta-composer")).not.toBeNull();
    expect(bar()).toBeNull();
  });

  it.each([
    ["voice is off", { voiceStatus: () => Promise.resolve({ available: false, reason: "off" }) }, true],
    ["the box is older", { voiceStatus: () => Promise.reject(new Error("unknown rpc channel: voice:status")) }, true],
    ["this is not a Mac", {}, false],
  ])("draws nothing when %s", async (_why, overrides, mac) => {
    platform.mac = mac;
    await mountApp(overrides);
    await press(q('[data-testid="wm-project-card"][data-slug="envie"]')!);
    await press(q('nav[aria-label="Project view"] button:nth-of-type(2)')!);
    expect(q(".manta-composer textarea")).not.toBeNull();
    expect(buttons("Talk")).toHaveLength(0);
    expect(bar()).toBeNull();
  });

  it("puts the bar in the composer's place, and gives the composer and its draft back at the end", async () => {
    await toConversation();
    const box = q<HTMLTextAreaElement>(".manta-composer textarea")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, "half a thought");
      box.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const f = fakeCall({ command: runWindowCommand });
    await press(talk());
    await act(async () => f.answer());
    expect(bar()).not.toBeNull();
    expect(bar()!.closest("main")).not.toBeNull();
    expect(composerBox()!.closest<HTMLElement>(".manta-composer")!.hidden).toBe(true);
    await press(barButton("End"));
    expect(bar()).toBeNull();
    expect(q<HTMLTextAreaElement>(".manta-composer textarea")!.value).toBe("half a thought");
    expect(q<HTMLElement>(".manta-composer")!.hidden).toBe(false);
  });

  it("Talk moves the focus to the bar, and a bar that only changes panel leaves the focus alone", async () => {
    await toConversation();
    await act(() => new Promise<void>((r) => setTimeout(r, 50))); // (the conversation focuses its composer a frame after it opens)
    const f = fakeCall({ command: runWindowCommand });
    talk().focus(); // Chromium focuses a pressed button; jsdom's click() doesn't
    await press(talk());
    await act(async () => f.answer());
    await settle();
    expect(document.activeElement).toBe(bar());
    bar()!.blur();
    await act(async () => openArtifactPage(PAGE));
    await settle();
    expect(bar()!.closest('dialog[data-testid="wm-artifact-page"]')).not.toBeNull();
    expect(document.activeElement).not.toBe(bar());
    await act(async () => closeArtifactPage());
    await settle();
    expect(bar()!.closest("dialog")).toBeNull();
    expect(document.activeElement).not.toBe(bar());
  });

  it("leaves the focus with someone typing elsewhere when the call starts", async () => {
    await toConversation();
    fakeCall({ command: runWindowCommand });
    await act(() => new Promise<void>((r) => setTimeout(r, 50))); // (the conversation focuses its composer a frame after it opens)
    const elsewhere = document.body.appendChild(document.createElement("textarea"));
    elsewhere.focus();
    await act(async () => void (await startCall()));
    await settle();
    expect(bar()).not.toBeNull();
    expect(document.activeElement).toBe(elsewhere);
    elsewhere.remove();
  });

  it("shows the bar inside the page panel, in place of the page's composer", async () => {
    await mountApp();
    const f = await startTalking();
    await act(async () => openArtifactPage(PAGE));
    await settle();
    expect(all('[data-testid="voice-bar"]')).toHaveLength(1);
    expect(bar()!.closest('dialog[data-testid="wm-artifact-page"]')).not.toBeNull();
    expect(q(".wm-pcard")!.hidden).toBe(true); // the page's composer stays mounted, out of sight
    expect(q('.wm-pcard [data-testid="page-composer"]')).not.toBeNull();
    await press(barButton("Mute"));
    expect(barButton("Mute").getAttribute("aria-pressed")).toBe("true");
    expect(f.ofType("mute")).toEqual([{ t: "mute", on: true }]);
    await act(async () => closeArtifactPage());
    await settle();
    expect(bar()!.closest("dialog")).toBeNull();
    expect(barButton("Mute").getAttribute("aria-pressed")).toBe("true");
  });

  it("shows the bar inside a task panel, and in Settings", async () => {
    await mountApp();
    const f = await startTalking();
    await act(async () => openWorkItem({ item: "itm_1", project: "envie" }));
    await settle();
    expect(all('[data-testid="voice-bar"]')).toHaveLength(1);
    expect(bar()!.closest('dialog[data-testid="wm-task-panel"]')).not.toBeNull();
    await act(async () => closeWorkItem());
    await act(async () => void window.dispatchEvent(new CustomEvent("manta-open-settings")));
    await settle();
    expect(all('[data-testid="voice-bar"]')).toHaveLength(1);
    expect(bar()!.closest(".wm-set")).not.toBeNull();
    await press(barButton("End"));
    expect(f.ofType("end")).toHaveLength(1);
  });

  it("the dictation shortcut starts nothing while the composer is off screen", async () => {
    // (dictation is offered only where the page can record)
    vi.stubGlobal("MediaRecorder", class {});
    Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: { getUserMedia: () => Promise.reject(new Error("unused")) } });
    await mountApp();
    act(() => useStore.setState({ groqApiKey: "test-key" }));
    await press(q('[data-testid="wm-project-card"][data-slug="envie"]')!);
    await press(q('nav[aria-label="Project view"] button:nth-of-type(2)')!);
    // (the shortcut is taken, its default prevented, only while it would start a take; keyup alone starts none)
    const shortcutTaken = () => {
      const e = new KeyboardEvent("keyup", { key: "m", code: "KeyM", metaKey: true, shiftKey: true, bubbles: true, cancelable: true });
      window.dispatchEvent(e);
      return e.defaultPrevented;
    };
    expect(shortcutTaken()).toBe(true);
    const f = fakeCall({ command: runWindowCommand });
    await press(talk());
    await act(async () => f.answer());
    expect(shortcutTaken()).toBe(false);
  });

  it("Type opens one field: Enter sends it, Esc closes it", async () => {
    await mountApp();
    const f = await startTalking();
    await press(barButton("Type"));
    const field = q<HTMLInputElement>('input[aria-label="Type to Manta"]')!;
    expect(document.activeElement).toBe(field);
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, "open home");
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => void field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })));
    expect(f.ofType("text")).toMatchObject([{ text: "open home" }]);
    const esc = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    await act(async () => void field.dispatchEvent(esc));
    expect(esc.defaultPrevented).toBe(true);
    expect(q('input[aria-label="Type to Manta"]')).toBeNull();
    expect(document.activeElement).toBe(barButton("Type"));
  });

  it("does the box's window commands, answering only once the screen changed, and tells the box each screen", async () => {
    await mountApp();
    const f = await startTalking();
    const did = async (id: string, name: string, args: object) => {
      await act(async () => f.box({ t: "do", id, name, args }));
      await settle();
      await settle();
      return f.ofType("did").find((m) => m.t === "did" && m.id === id);
    };
    const lastScreen = () => {
      const m = f.ofType("screen").at(-1);
      return m?.t === "screen" ? m.screen : null;
    };

    expect(await did("d1", "open_home", {})).toEqual({ t: "did", id: "d1", ok: true });
    expect(q('[data-screen="wm-home"]')).not.toBeNull();
    expect(lastScreen()).toEqual({ view: "home", project: null, page: null });

    expect(await did("d2", "open_page", { row: PAGE })).toEqual({ t: "did", id: "d2", ok: true });
    expect(q('dialog[data-testid="wm-artifact-page"][open]')).not.toBeNull();
    expect(lastScreen()).toEqual({ view: "page", project: PAGE.project, page: { id: "art_login", title: "Login page", current: null, notes: [] } });

    expect(await did("d3", "go_back", {})).toEqual({ t: "did", id: "d3", ok: true });
    expect(q('dialog[data-testid="wm-artifact-page"][open]')).toBeNull();
    expect(q('[data-screen="wm-home"]')).not.toBeNull();

    // back to the conversation the call started in
    expect(await did("d4", "go_back", {})).toEqual({ t: "did", id: "d4", ok: true });
    expect(q('[data-screen="wm-home"]')).toBeNull();
    expect(lastScreen()).toEqual({ view: "conversation", project: "envie", page: null });
  });

  it("go back with nothing left says there is nothing to go back to", async () => {
    await mountApp();
    const f = fakeCall({ command: runWindowCommand });
    await act(async () => void (await runWindowCommand("open_home", {})));
    expect(await runWindowCommand("go_back", {})).toMatchObject({ ok: false, code: "nothing_there" });
    expect(f.sent).toEqual([]);
    expect(getCall().phase).toBe("idle");
  });
});
