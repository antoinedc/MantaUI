// @vitest-environment jsdom
//
// The sidebar shell after the cut-over (UI build plan P11): the rail it is handed, the provider-limit pill, the ⌘K session palette with the Inbox entry, hiding it,
// and ⌘T (the imperative handle): a workspace with a conversation opens it and asks for the cursor in its message box; one without it is a new-session draft.

import { describe, it, expect, afterEach, vi } from "vitest";
import { act, createRef } from "react";
import { Sidebar, type SidebarHandle } from "./Sidebar";
import { installMockApi, resetStore, mount, type Harness } from "./testHarness";
import { useStore } from "./store";
import { FOCUS_COMPOSER_EVENT } from "./composerFocus";
import type { Project, TmuxWindow } from "../shared/types";

const win = (index: number, name: string, sid: string | null): TmuxWindow => ({ index, name, active: index === 0, paneCurrentPath: "/x", opencodeSessionId: sid });
type Conv = NonNullable<Project["conversation"]>;
const envie = (): Project => ({
  tmuxSession: "envie",
  defaultCwd: "~",
  attached: false,
  windows: [win(0, "Fix address wrapping", "ses_env"), win(1, "shell", null)],
  conversation: { sessionId: "ses_env", windowIndex: 0, kind: "project", dot: "idle" } as Conv,
});
const vcto = (): Project => ({
  tmuxSession: "vcto",
  defaultCwd: "~",
  attached: false,
  windows: [],
  conversation: { sessionId: "ses_vcto", windowIndex: null, kind: "workspace", dot: "idle" } as Conv,
});
const legacy = (): Project => ({ tmuxSession: "newbie", defaultCwd: "~", attached: false, windows: [win(0, "chat one", "ses_l1")] });

describe("Sidebar", () => {
  let h: Harness | null = null;
  let newSession: ReturnType<typeof vi.fn<(projectName: string) => void>>;
  const ref = createRef<SidebarHandle>();
  afterEach(() => {
    h?.unmount();
    h = null;
  });

  const seed = (projects: Project[], over: Parameters<typeof resetStore>[0] = {}) =>
    resetStore({ pinnedWindows: [], appToasts: [], drafts: [], activeDraftId: null, activeProjectName: null, activeWindowByProject: {}, projects, ...over });
  const mountSidebar = async (props: Partial<Parameters<typeof Sidebar>[0]> = {}): Promise<Harness> => {
    newSession = vi.fn();
    h = mount(<Sidebar ref={ref} onNewProject={() => {}} onNewSessionInProject={newSession} onOpenResumeModal={() => {}} rail={<nav data-testid="the-rail">rail</nav>} {...props} />);
    await h.flush();
    return h;
  };

  it("draws the rail it is given, and hides itself (inert) on ⌘B without unmounting it", async () => {
    seed([]);
    await mountSidebar();
    expect(h!.container.querySelector('[data-testid="the-rail"]')).not.toBeNull();
    expect(h!.container.querySelector("aside")!.hasAttribute("inert")).toBe(false);
    h!.unmount();
    await mountSidebar({ hidden: true });
    const aside = h!.container.querySelector("aside")!;
    expect(aside.hasAttribute("inert")).toBe(true);
    expect(aside.getAttribute("aria-hidden")).toBe("true");
    expect(h!.container.querySelector('[data-testid="the-rail"]')).not.toBeNull();
  });

  describe("the provider-limit pill", () => {
    it("shows how many conversations a limit stopped, and opens the resume modal", async () => {
      seed([], { usageStopped: [{ conversation: "a", armed: false }, { conversation: "b", armed: false }, { conversation: "c", armed: true }] as never });
      const onOpenResumeModal = vi.fn();
      await mountSidebar({ onOpenResumeModal });
      const pill = h!.container.querySelector<HTMLButtonElement>("button[title*='stopped by a provider limit']")!;
      expect(pill.title).toBe("2 conversations stopped by a provider limit");
      await act(async () => pill.click());
      expect(onOpenResumeModal).toHaveBeenCalledTimes(1);
    });
    it("is not drawn when nothing is stopped", async () => {
      seed([], { usageStopped: [] });
      await mountSidebar();
      expect(h!.container.querySelector("button[title*='provider limit']")).toBeNull();
    });
  });

  describe("⌘K", () => {
    it("lists the sessions, Inbox first; typing narrows them; Enter opens the one chosen", async () => {
      seed([envie(), legacy()], { activeProjectName: "envie", activeWindowByProject: { envie: 0 } });
      installMockApi({ tmuxSelectWindow: () => Promise.resolve() });
      await mountSidebar();
      act(() => ref.current!.openPalette());
      await h!.flush();
      const rows = () => [...document.body.querySelectorAll('[role="dialog"][aria-label="Command palette"] button')].map((b) => b.textContent ?? "").filter((t) => t !== "ESC");
      expect(rows()[0]).toContain("Inbox");
      expect(rows().join("|")).toContain("chat one");
      const input = h!.docQuery<HTMLInputElement>('[role="dialog"][aria-label="Command palette"] input')!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set?.call(input, "chat one");
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
      expect(rows().join("|")).not.toContain("Fix address wrapping");
      const chat = [...document.body.querySelectorAll<HTMLElement>('[role="dialog"][aria-label="Command palette"] button')].find((b) => b.textContent?.includes("chat one"))!;
      await act(async () => void chat.click());
      expect(useStore.getState().activeProjectName).toBe("newbie");
    });
  });

  describe("⌘T", () => {
    const pressNewSession = async (): Promise<unknown[]> => {
      const heard: unknown[] = [];
      const on = (e: Event) => heard.push((e as CustomEvent).detail);
      window.addEventListener(FOCUS_COMPOSER_EVENT, on);
      try {
        await act(async () => {
          ref.current!.openNewSessionInActive();
        });
        await h!.flush();
      } finally {
        window.removeEventListener(FOCUS_COMPOSER_EVENT, on);
      }
      return heard;
    };

    it("on a workspace with a conversation opens it and asks for the cursor in its message box; no new chat is made", async () => {
      seed([envie()], { activeProjectName: "envie", activeWindowByProject: { envie: 1 } });
      const { api } = installMockApi({ tmuxSelectWindow: () => Promise.resolve() });
      await mountSidebar();
      const heard = await pressNewSession();
      expect(newSession).not.toHaveBeenCalled();
      expect(useStore.getState().drafts).toEqual([]);
      expect(useStore.getState().activeWindowByProject.envie).toBe(0);
      expect(api.calls.tmuxNewWindow).toBeUndefined();
      expect(heard).toEqual([{ sessionId: "ses_env" }]);
    });

    it("says why when the conversation can't be opened, and does not ask for focus", async () => {
      installMockApi({ sessionsMaterialize: () => Promise.resolve({ ok: false, reason: "not-found", message: "That conversation is gone." }) });
      seed([vcto()], { activeProjectName: "vcto" });
      await mountSidebar();
      const heard = await pressNewSession();
      expect(heard).toEqual([]);
      expect(useStore.getState().appToasts.map((t) => String(t.message))).toEqual(["That conversation is gone."]);
    });

    it("on a workspace without one is a new-session draft in that workspace", async () => {
      seed([legacy()], { activeProjectName: "newbie", activeWindowByProject: { newbie: 0 } });
      await mountSidebar();
      act(() => ref.current!.openNewSessionInActive());
      expect(newSession).toHaveBeenCalledWith("newbie");
    });
  });
});
