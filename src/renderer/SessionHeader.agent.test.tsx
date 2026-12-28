// @vitest-environment jsdom
//
// The session header of an AGENT's conversation: "Dev" (and the conversation's name), no branch chip or Explorer, a Profile button, no
// way to start another conversation for a specialist (no New conversation button, no stale-cache clear; the lead's keeps both) and a menu that holds only
// "Summarize earlier messages now" and the ordinary "Delete session" (with its confirmation).

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { installDialogPolyfill, installMockApi, mountSessionHeader, resetStore, sessionHeaderElement, type Harness } from "./testHarness";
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
const onRetryParts = vi.fn();
// a specialist's conversation (no `onNew`) and the lead's (the one that can start another)
const agent = { name: "Dev", onOpenProfile, earlierParts: 0 as number | null, partsProblem: null as string | null, onRetryParts };
const leadAgent = { ...agent, name: "Manta", onNew };
const mountAgent = (over: Record<string, unknown> = {}) =>
  (h = mountSessionHeader({
    sessionId: "ses_dev",
    branch: "main",
    breadcrumb: { project: "manta-agents", window: "Dev" },
    agentConversation: agent,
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
    [onOpenProfile, onCompact, onClear, onNew, onFork, onDelete, onRetryParts].forEach((f) => f.mockClear());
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

  it("in Manta's own conversation (the lead) the header says 'Manta' only: there is one conversation, so no title", () => {
    mountAgent({ agentConversation: leadAgent, breadcrumb: { project: "manta-agents", window: "Plan the week" } });
    expect(h!.container.textContent).toContain("Manta");
    expect(h!.container.textContent).not.toContain("Plan the week");
    expect(h!.container.textContent).not.toContain("Manta /");
  });

  it("the ordinary Delete confirmation names the conversation", async () => {
    mountAgent({ agentConversation: undefined, breadcrumb: { project: "proj", window: "Plan the week" } });
    await openMenu();
    await act(async () => byText("Delete session")!.click());
    expect(document.body.textContent).toContain("“Plan the week”");
  });

  it("has no branch chip, no file explorer and no Artifacts toggle", () => {
    mountAgent();
    expect(h!.container.textContent).not.toContain("main");
    expect(labels()).not.toContain("Show file explorer");
    expect(labels()).not.toContain("Show artifacts");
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

  it("a specialist's menu holds only 'Summarize earlier messages now' and 'Delete session'", async () => {
    mountAgent();
    await openMenu();
    const items = [...document.body.querySelectorAll('[role="menuitem"]')].map((e) => (e.textContent ?? "").trim());
    expect(items).toEqual(["Summarize earlier messages now", "Delete session"]);
    expect(document.body.textContent).not.toMatch(/Fork|Terminal|Mode|Previous sessions/);
  });

  it("'Summarize earlier messages now' is disabled with the reason while compaction is blocked", async () => {
    mountAgent({ compactBlocked: "You can write again in a moment." });
    await openMenu();
    const item = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((el) => el.textContent === "Summarize earlier messages now")!;
    expect(item.getAttribute("aria-disabled")).toBe("true");
    expect(item.title).toBe("You can write again in a moment.");
    await act(async () => item.click());
    expect(onCompact).not.toHaveBeenCalled();
  });

  it("the LEAD's menu (Manta's conversation) holds only 'Summarize earlier messages now': no Delete session", async () => {
    mountAgent({ agentConversation: leadAgent });
    await openMenu();
    const items = [...document.body.querySelectorAll('[role="menuitem"]')].map((e) => (e.textContent ?? "").trim());
    expect(items).toEqual(["Summarize earlier messages now"]);
    expect(document.body.textContent).not.toMatch(/Delete session/);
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

  const confirmBtn = () => byText("Delete session", '[role="dialog"]') as HTMLButtonElement | undefined;

  it("while the number of earlier parts is unknown Delete is disabled, with the reason — never an assumed 'none'", async () => {
    mountAgent({ agentConversation: { ...agent, earlierParts: null } });
    await openMenu();
    await act(async () => byText("Delete session")!.click());
    expect(document.body.textContent).toContain("Checking earlier parts…");
    expect(document.body.textContent).not.toContain("Delete this session?");
    expect(document.body.textContent).not.toContain("will be killed on the server");
    expect(confirmBtn()!.disabled).toBe(true);
    await act(async () => confirmBtn()!.click());
    expect(onDelete).not.toHaveBeenCalled();
  });

  it("a failed read keeps Delete disabled, shows the error and offers Try again; once the count is known it enables", async () => {
    mountAgent({ agentConversation: { ...agent, earlierParts: null, partsProblem: "box unreachable" } });
    await openMenu();
    await act(async () => byText("Delete session")!.click());
    expect(document.body.querySelector('[role="alert"]')!.textContent).toContain("Couldn't check the earlier parts: box unreachable");
    expect(confirmBtn()!.disabled).toBe(true);
    await act(async () => byText("Try again")!.click());
    expect(onRetryParts).toHaveBeenCalledTimes(1);
    h!.rerender(sessionHeaderElement({ sessionId: "ses_dev", breadcrumb: { project: "manta-agents", window: "Dev" }, agentConversation: { ...agent, earlierParts: 2 }, onClear, onFork, onDelete, onCompact } as never));
    await act(async () => {});
    expect(document.body.textContent).toContain("Delete this conversation and its 2 earlier parts?");
    expect(confirmBtn()!.disabled).toBe(false);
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

  it("a specialist's header has no New conversation button: nothing in it starts another conversation", async () => {
    mountAgent();
    expect(byText("New conversation")).toBeUndefined();
    expect(h!.container.textContent).toMatch(/Profile/);
    await openMenu();
    expect(document.body.textContent).not.toMatch(/New conversation/);
  });

  it("the LEAD's conversation has no New conversation header button and none in its menu (its stale-cache action, below, is the one place left)", async () => {
    mountAgent({ agentConversation: leadAgent });
    expect(byText("New conversation")).toBeUndefined();
    expect(h!.container.textContent).toMatch(/Profile/);
    await openMenu();
    expect(document.body.textContent).not.toMatch(/New conversation/);
  });

  const stale = {
    ctxBreakdown: { freshInput: 100, cacheRead: 200, cacheWrite: 50, totalInput: 350, pct: 38, hasLimit: true, segments: [] },
    ctxLimit: 1000,
    staleCache: { isStale: true, idleMs: 600_000, staleTokens: 250 },
  };

  it("a stale cache in a specialist's conversation offers no clear / new-conversation action (a plain session still offers Clear session)", async () => {
    mountAgent(stale);
    await act(async () => h!.container.querySelector<HTMLElement>(".manta-ctx-pill")!.click());
    expect(byText("Clear session")).toBeUndefined();
    expect(byText("New conversation")).toBeUndefined();
    h!.unmount();
    mountAgent({ ...stale, agentConversation: undefined, breadcrumb: { project: "proj", window: "win" } });
    await act(async () => h!.container.querySelector<HTMLElement>(".manta-ctx-pill")!.click());
    expect(byText("Clear session")).toBeTruthy();
  });

  it("a stale cache in the lead's conversation offers 'New conversation' (not 'Clear session') and starts one without asking", async () => {
    mountAgent({ ...stale, agentConversation: leadAgent });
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
