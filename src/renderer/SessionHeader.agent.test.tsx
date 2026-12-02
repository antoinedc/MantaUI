// @vitest-environment jsdom
//
// The session header of an AGENT's conversation: "Dev" (and the conversation's name), no branch chip or Explorer, a Profile button, a
// New conversation button (no confirmation, no refusal: the old conversation stays listed) and a menu that holds only
// "Summarize earlier messages now" and the ordinary "Delete session" (with its confirmation).

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { installDialogPolyfill, installMockApi, mountSessionHeader, resetStore, type Harness } from "./testHarness";
import { useStore } from "./store";
import * as store from "./explorer/explorerStore";

beforeAll(installDialogPolyfill);
let h: Harness | null = null;
beforeEach(() => {
  localStorage.clear();
  store.resetExplorerStore();
  installMockApi();
  resetStore();
  act(() => {
    useStore.setState({
      projects: [{ tmuxSession: "manta-agents", defaultCwd: "/a/dev/home", attached: false, windows: [{ index: 0, name: "Dev", active: true, paneCurrentPath: "/a/dev/home", opencodeSessionId: "ses_dev" }] }] as never,
    });
  });
});
afterEach(() => {
  h?.unmount();
  h = null;
  document.body.innerHTML = "";
});

const onOpenProfile = vi.fn();
const onCompact = vi.fn();
const onClear = vi.fn();
const onNew = vi.fn();
const onFork = vi.fn();
const onDelete = vi.fn();
const agent = { name: "Dev", onOpenProfile, onNew };
const mountAgent = (over: Record<string, unknown> = {}) =>
  (h = mountSessionHeader({
    sessionId: "ses_dev",
    branch: "main",
    breadcrumb: { project: "manta-agents", window: "Dev" },
    agentConversation: agent,
    artifactsOpen: false,
    onToggleArtifacts: () => {},
    onCompact,
    onClear,
    onFork,
    onDelete,
    ...over,
  } as never));
const labels = () => [...h!.container.querySelectorAll("button")].map((b) => b.getAttribute("aria-label") ?? (b.textContent ?? "").trim());
const byText = (text: string, within = "body") => [...document.querySelectorAll<HTMLElement>(`${within} button, ${within} [role=menuitem]`)].find((b) => (b.textContent ?? "").trim() === text);
async function openMenu() {
  await act(async () => h!.container.querySelector<HTMLElement>('[aria-label="Session actions"]')!.click());
}

describe("SessionHeader — an agent's conversation", () => {
  beforeEach(() => {
    [onOpenProfile, onCompact, onClear, onNew, onFork, onDelete].forEach((f) => f.mockClear());
  });

  it("names where you are as the agent, then the conversation's name; never the hidden workspace's name", () => {
    mountAgent();
    expect(h!.container.textContent).toContain("Dev");
    expect(h!.container.textContent).not.toContain("Team /");
    expect(h!.container.textContent).not.toContain("manta-agents");
    h!.unmount();
    mountAgent({ breadcrumb: { project: "manta-agents", window: "Fix the flaky upload test" } });
    expect(h!.container.textContent).toContain("Dev / Fix the flaky upload test");
  });

  it("has no branch chip and no file explorer; keeps the Artifacts toggle", () => {
    mountAgent();
    expect(h!.container.textContent).not.toContain("main");
    expect(labels()).not.toContain("Show file explorer");
    expect(labels()).toContain("Show artifacts");
  });

  it("keeps the context pill", () => {
    mountAgent({ ctxBreakdown: { freshInput: 100, cacheRead: 200, cacheWrite: 50, totalInput: 350, pct: 38, hasLimit: true, segments: [] }, ctxLimit: 1000 });
    expect(h!.container.querySelector(".manta-ctx-pill")).toBeTruthy();
  });

  it("a Profile button is the way back to the agent's profile", async () => {
    mountAgent();
    const profile = [...h!.container.querySelectorAll("button")].find((b) => (b.textContent ?? "").trim() === "Profile")!;
    expect(profile).toBeTruthy();
    await act(async () => profile.click());
    expect(onOpenProfile).toHaveBeenCalledTimes(1);
  });

  it("the menu holds only 'Summarize earlier messages now' and 'Delete session'", async () => {
    mountAgent();
    await openMenu();
    const items = [...document.body.querySelectorAll('[role="menuitem"]')].map((e) => (e.textContent ?? "").trim());
    expect(items).toEqual(["Summarize earlier messages now", "Delete session"]);
    expect(document.body.textContent).not.toMatch(/Fork|Terminal|Mode|Previous sessions/);
  });

  it("Delete session asks first, naming the conversation; Cancel leaves it alone", async () => {
    mountAgent({ breadcrumb: { project: "manta-agents", window: "Fix the flaky upload test" } });
    await openMenu();
    await act(async () => byText("Delete session")!.click());
    expect(onDelete).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain("Delete this session?");
    expect(document.body.textContent).toContain("“Fix the flaky upload test” and its tmux window will be killed on the server. This can't be undone.");
    await act(async () => byText("Cancel")!.click());
    expect(onDelete).not.toHaveBeenCalled();
  });

  it("the confirmation says a continued conversation goes whole: its name and the number of earlier parts; none → today's wording", async () => {
    mountAgent({ breadcrumb: { project: "manta-agents", window: "LLM orchestration" }, agentConversation: { ...agent, earlierParts: 2 } });
    await openMenu();
    await act(async () => byText("Delete session")!.click());
    expect(document.body.textContent).toContain("Delete this conversation and its 2 earlier parts?");
    expect(document.body.textContent).toContain("“LLM orchestration”, its 2 earlier parts and their windows will be deleted on the server. This can't be undone.");
    await act(async () => byText("Cancel")!.click());
    h!.unmount();
    mountAgent({ breadcrumb: { project: "manta-agents", window: "LLM orchestration" }, agentConversation: { ...agent, earlierParts: 1 } });
    await openMenu();
    await act(async () => byText("Delete session")!.click());
    expect(document.body.textContent).toContain("Delete this conversation and its 1 earlier part?");
    await act(async () => byText("Cancel")!.click());
    h!.unmount();
    mountAgent({ breadcrumb: { project: "manta-agents", window: "LLM orchestration" }, agentConversation: { ...agent, earlierParts: 0 } });
    await openMenu();
    await act(async () => byText("Delete session")!.click());
    expect(document.body.textContent).toContain("Delete this session?");
    expect(document.body.textContent).toContain("“LLM orchestration” and its tmux window will be killed on the server.");
  });

  it("confirming Delete session deletes (the ordinary flow's handler)", async () => {
    mountAgent();
    await openMenu();
    await act(async () => byText("Delete session")!.click());
    await act(async () => byText("Delete session", '[role="dialog"]')!.click());
    expect(onDelete).toHaveBeenCalledTimes(1);
  });

  it("Summarize uses the existing compact", async () => {
    mountAgent();
    await openMenu();
    await act(async () => byText("Summarize earlier messages now")!.click());
    expect(onCompact).toHaveBeenCalledTimes(1);
  });

  it("New conversation is a header button: it starts one at once, with no dialog to confirm", async () => {
    mountAgent();
    await act(async () => byText("New conversation")!.click());
    expect(onNew).toHaveBeenCalledTimes(1);
    expect(onClear).not.toHaveBeenCalled(); // the generic Clear path isn't used
    expect(document.body.querySelector('[role="dialog"], dialog[open]')).toBeNull();
  });

  it("a stale cache offers 'New conversation' (not 'Clear session') and starts one without asking", async () => {
    mountAgent({
      ctxBreakdown: { freshInput: 100, cacheRead: 200, cacheWrite: 50, totalInput: 350, pct: 38, hasLimit: true, segments: [] },
      ctxLimit: 1000,
      staleCache: { isStale: true, idleMs: 600_000, staleTokens: 250 },
    });
    await act(async () => h!.container.querySelector<HTMLElement>(".manta-ctx-pill")!.click());
    expect(byText("Clear session")).toBeUndefined();
    const buttons = [...document.body.querySelectorAll("button")].filter((b) => (b.textContent ?? "").trim() === "New conversation");
    await act(async () => buttons[buttons.length - 1].click());
    expect(onNew).toHaveBeenCalledTimes(1);
    expect(document.body.querySelector('[role="dialog"], dialog[open]')).toBeNull();
  });

  it("a plain session is unchanged: breadcrumb, branch, Fork and Delete are all still there", async () => {
    mountAgent({ agentConversation: undefined, breadcrumb: { project: "proj", window: "win" } });
    expect(h!.container.textContent).toContain("proj / win");
    expect(h!.container.textContent).toContain("main");
    await openMenu();
    const items = [...document.body.querySelectorAll('[role="menuitem"]')].map((e) => (e.textContent ?? "").trim());
    expect(items).toContain("Fork session");
    expect(items).toContain("Delete session");
  });
});
