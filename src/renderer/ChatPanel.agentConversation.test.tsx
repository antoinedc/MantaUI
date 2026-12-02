// @vitest-environment jsdom
//
// An agent's conversation inside the real <ChatPanel>: it is the ordinary chat with what doesn't apply taken away — no branch chip,
// Explorer, fork, delete, plan mode, trust toggle or secrets button; ⏰ schedules and 🪝 webhooks only while this conversation has one
// (so it can be cancelled) — and the MODEL PICKER kept, starting on the agent's own model and free to be changed for this conversation.
// Whose conversation a window is comes from where it runs (the agent's home folder). New conversation starts a new session for the
// agent through its own channel (the generic /clear would drop the agent), asks nothing and refuses nothing.

import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { act } from "react";
import { ChatPanel } from "./ChatPanel";
import { resetPackageAgentsForTest } from "./packageAgents";
import { installDialogPolyfill, installMockApi, mount, resetStore, type Harness, type MockApi } from "./testHarness";
import { useStore } from "./store";

const DEV = { slug: "dev", name: "Dev", description: "Writes code.", isolation: "worktree", model: "openai/gpt-6-sol", color: null, builtIn: true, role: "specialist", useWhen: null, notFor: null, notice: null };
const MODELS = [
  { id: "gpt-6-sol", providerID: "openai", name: "GPT-6 Sol", limit: { context: 200000, output: 8000 } },
  { id: "claude-sonnet-5-5", providerID: "anthropic", name: "Claude Sonnet 5.5", limit: { context: 200000, output: 8000 } },
];

const HOME = "/m/.manta/agents/dev/home"; // where every conversation with Dev runs

describe("ChatPanel — an agent's conversation", () => {
  beforeAll(installDialogPolyfill);
  let h: Harness | null = null;
  let api: MockApi;
  beforeEach(() => {
    resetPackageAgentsForTest();
    localStorage.clear();
  });
  afterEach(() => {
    h?.unmount();
    h = null;
    document.body.innerHTML = "";
  });

  async function open(opts: { tmux?: string; session?: string; cwd?: string; over?: Record<string, unknown> } = {}) {
    const tmux = opts.tmux ?? "manta-agents";
    const session = opts.session ?? "ses_dev";
    const cwd = opts.cwd ?? HOME;
    ({ api } = installMockApi({
      agentsList: () => Promise.resolve([DEV]),
      opencodeModels: () => Promise.resolve(MODELS),
      opencodeMessages: () => Promise.resolve([]),
      agentsClearChat: () => Promise.resolve({ sessionId: "ses_new", windowIndex: 0 }),
      opencodeClearSession: () => Promise.resolve({ newSessionId: "ses_generic", projects: [] }),
      ...opts.over,
    }));
    resetStore({ jobs: {}, jobSkew: {} } as never);
    act(() => {
      useStore.setState({ projects: [{ tmuxSession: tmux, defaultCwd: cwd, attached: false, windows: [{ index: 0, name: "Dev", active: true, paneCurrentPath: cwd, opencodeSessionId: session }] }] as never });
    });
    h = mount(<ChatPanel sessionId={session} tmuxSession={tmux} windowIndex={0} cwd={cwd} isActive projectName={tmux} winName="Dev" artifactsOpen={false} onToggleArtifacts={() => {}} />);
    await h.flush();
    await h.flush();
    await h.flush();
  }
  const labels = () => [...h!.container.querySelectorAll("button")].map((b) => b.getAttribute("aria-label") ?? "");
  const byText = (text: string) => [...document.body.querySelectorAll<HTMLElement>("button, [role=menuitem]")].find((b) => (b.textContent ?? "").trim() === text);

  it("the header reads Dev and offers the profile", async () => {
    await open();
    expect(h!.container.textContent).toContain("Dev");
    expect(h!.container.textContent).not.toContain("Team /");
    const events: Array<{ slug?: string }> = [];
    const on = (e: Event) => events.push((e as CustomEvent).detail);
    window.addEventListener("manta-open-agent-profile", on);
    await act(async () => byText("Profile")!.click());
    window.removeEventListener("manta-open-agent-profile", on);
    expect(events).toEqual([{ slug: "dev" }]);
  });

  it("hides what doesn't apply: Explorer, plan chip, trust toggle, secrets; and schedules / webhooks while there are none", async () => {
    await open();
    expect(labels()).not.toContain("Show file explorer");
    expect(h!.container.querySelector(".manta-plan-toggle")).toBeNull();
    expect(h!.container.textContent).not.toMatch(/Permissions on|Bypassing permissions/);
    for (const l of ["schedules", "secrets", "webhooks"]) expect(labels()).not.toContain(l);
  });

  it("⏰ shows while the conversation has a follow-up the agent set (with its count); 🪝 while it has a webhook; 🔑 never", async () => {
    await open({
      over: {
        scheduleList: () => Promise.resolve([{ id: "s1", prompt: "Check on Friday", cron: "0 9 * * 5", recurring: false, sessionID: "ses_dev", createdAt: 1 }]),
        webhookList: () => Promise.resolve([{ id: "w1", label: "CI", url: "https://x/hook/abc", sessionID: "ses_dev", createdAt: 1, lastFiredAt: null, count: 0 }]),
      },
    });
    await h!.flush();
    expect(labels()).toContain("schedules");
    expect(labels()).toContain("webhooks");
    expect(labels()).not.toContain("secrets");
    expect(h!.container.querySelector('[aria-label="schedules"]')!.textContent).toBe("1");
  });

  it("cancelling the last follow-up takes the ⏰ button away again", async () => {
    let list = [{ id: "s1", prompt: "Check on Friday", cron: "0 9 * * 5", recurring: false, sessionID: "ses_dev", createdAt: 1 }];
    await open({ over: { scheduleList: () => Promise.resolve(list), scheduleDelete: () => ((list = []), Promise.resolve()) } });
    await h!.flush();
    expect(labels()).toContain("schedules");
    await act(async () => h!.container.querySelector<HTMLElement>('[aria-label="schedules"]')!.click());
    await act(async () => byText("Cancel")!.click());
    await h!.flush();
    await h!.flush();
    expect(labels()).not.toContain("schedules");
  });

  it("keeps the model picker, the usage dial's place, attach and the composer", async () => {
    await open();
    expect(h!.container.querySelector(".manta-model-picker-btn")).toBeTruthy();
    expect(labels()).toContain("Attach files");
    expect(h!.container.querySelector("textarea")).toBeTruthy();
  });

  it("the picker starts on the agent's own model", async () => {
    await open();
    expect(h!.container.querySelector(".manta-model-picker-btn")!.textContent).toContain("GPT-6 Sol");
  });

  it("a plain session in a project keeps everything an agent's conversation hides", async () => {
    await open({ tmux: "proj", session: "ses_plain", cwd: "/projects/proj" });
    expect(h!.container.textContent).toContain("proj / Dev");
    expect(h!.container.textContent).toMatch(/Permissions on|Bypassing permissions/);
    expect(labels()).toEqual(expect.arrayContaining(["schedules", "secrets", "webhooks"]));
  });

  it("a window of the agents' tmux session that doesn't run in an agent's home is an ordinary session", async () => {
    await open({ session: "ses_task", cwd: "/worktrees/dev-task-1" });
    expect(h!.container.textContent).not.toMatch(/Profile/);
  });

  it("a conversation that isn't the recorded one is still the agent's (any window running in its home)", async () => {
    await open({ session: "ses_an_older_one" });
    expect(byText("Profile")).toBeTruthy();
    expect(h!.container.querySelector(".manta-plan-toggle")).toBeNull();
  });

  it("New conversation (the header button) starts a new session for the agent through its own channel, from THIS conversation, with no dialog; never the generic /clear", async () => {
    await open();
    await act(async () => byText("New conversation")!.click());
    await h!.flush();
    expect(api.calls.agentsClearChat).toEqual([[{ slug: "dev", fromSessionId: "ses_dev" }]]);
    expect(api.calls.opencodeClearSession).toBeUndefined();
    expect(document.body.querySelector("dialog[open]")).toBeNull();
  });

  it("New conversation is not refused while the agent is working or has tasks running", async () => {
    await open({ over: { agentsClearChat: () => Promise.resolve({ sessionId: "ses_new", windowIndex: 0 }) } });
    useStore.setState({ jobs: { ses_jc: { id: "jc", name: "fix-it", title: "Fix it", parentSessionID: "ses_dev", status: "running", startedFrom: "agent-chat", createdAt: 1 } } as never });
    await act(async () => byText("New conversation")!.click());
    await h!.flush();
    expect(api.calls.agentsClearChat).toHaveLength(1);
    expect(document.body.textContent).not.toMatch(/running from this conversation/);
  });

  it("Delete session in an agent's conversation is the ordinary delete flow: confirmed first, then the box closes THIS window and deletes THIS conversation", async () => {
    await open({ over: { apiVersion: () => Promise.resolve({ capabilities: ["sessions-close-1"] }), sessionsClose: () => Promise.resolve({ ok: true, removed: [], kept: [], failed: [], warnings: [] }) } });
    await act(async () => h!.container.querySelector<HTMLElement>('[aria-label="Session actions"]')!.click());
    await act(async () => byText("Delete session")!.click());
    expect(api.calls.sessionsClose).toBeUndefined(); // nothing before the confirmation
    const confirm = [...document.body.querySelectorAll<HTMLElement>('[role="dialog"] button')].find((b) => (b.textContent ?? "").trim() === "Delete session")!;
    await act(async () => confirm.click());
    await h!.flush();
    expect(api.calls.sessionsClose).toEqual([[{ project: "manta-agents", windowIndex: 0, deleteConversation: true, expect: { opencodeSessionId: "ses_dev", worktreePath: null } }]]);
  });

  it("a failed delete says why in the panel (nothing is swallowed)", async () => {
    await open({ over: { apiVersion: () => Promise.resolve({ capabilities: ["sessions-close-1"] }), sessionsClose: () => Promise.resolve({ ok: false, error: "Couldn't close the window" }) } });
    await act(async () => h!.container.querySelector<HTMLElement>('[aria-label="Session actions"]')!.click());
    await act(async () => byText("Delete session")!.click());
    const confirm = [...document.body.querySelectorAll<HTMLElement>('[role="dialog"] button')].find((b) => (b.textContent ?? "").trim() === "Delete session")!;
    await act(async () => confirm.click());
    await h!.flush();
    expect(h!.container.textContent).toContain("Couldn't close the window");
  });

  describe("a conversation continued after a handoff: the 'Earlier part' fold", () => {
    const creating = { id: "hof_c", fromSessionId: "ses_prev", successorId: "ses_dev", kind: "auto", trigger: "agent", state: "committed", how: "clear", text: "We settled on the orchestration layer. Open question: who owns retries.", createdAt: Date.UTC(2026, 11, 1, 12), updatedAt: 1 };
    const continued = {
      handoffList: () => Promise.resolve({ records: [creating], links: { replaces: "ses_prev" }, continuation: null }),
      opencodeListSessions: () => Promise.resolve([{ id: "ses_prev", title: "LLM orchestration layer" }]),
      // the continued conversation opens with the carried-over summary as its first message; the earlier part has its own talk
      opencodeMessages: (id: string) =>
        Promise.resolve(
          id === "ses_dev"
            ? [{ info: { id: "m1", sessionID: "ses_dev", role: "user", time: { created: 5 } }, parts: [{ id: "m1-t", messageID: "m1", type: "text", text: "picking up where we left off" }] }]
            : [{ info: { id: "pm1", sessionID: id, role: "assistant", time: { created: 1, completed: 2 } }, parts: [{ id: "pm1-t", messageID: "pm1", type: "text", text: "the earlier talk" }] }],
        ),
    };
    const fold = () => h!.container.querySelector<HTMLDetailsElement>('[data-testid="earlier-part"]');

    it("is folded at the top, closed, with the handoff date; opening it shows the carried-over summary", async () => {
      await open({ over: continued });
      await h!.flush();
      expect(fold()).toBeTruthy();
      expect(fold()!.open).toBe(false);
      expect(fold()!.textContent).toContain("Earlier part · until 1 Dec · Show summary");
      await act(async () => (fold()!.querySelector("summary") as HTMLElement).click());
      expect(fold()!.open).toBe(true);
      expect(fold()!.querySelector('[data-testid="earlier-part-body"]')!.textContent).toContain("This conversation filled up on 1 Dec and continued in a fresh session. Summary of the earlier part:");
      expect(fold()!.textContent).toContain("who owns retries");
    });

    it("'Open earlier part' reads the earlier session in this pane, read-only, and Back to current returns", async () => {
      await open({ over: continued });
      await h!.flush();
      const openBtn = [...fold()!.querySelectorAll("button")].find((b) => (b.textContent ?? "").trim() === "Open earlier part")!;
      await act(async () => openBtn.click());
      await h!.flush();
      const bar = h!.container.querySelector('[data-testid="handoff-previous-bar"]');
      expect(bar?.textContent).toContain("Viewing a previous session — LLM orchestration layer (read-only)");
      expect(h!.container.querySelector("textarea")).toBeNull(); // no way to send into the earlier part
      await act(async () => [...h!.container.querySelectorAll("button")].find((b) => (b.textContent ?? "").trim() === "Back to current")!.click());
      expect(h!.container.querySelector('[data-testid="handoff-previous-bar"]')).toBeNull();
      expect(fold()).toBeTruthy();
    });

    it("a conversation that was never continued has no fold", async () => {
      await open();
      await h!.flush();
      expect(fold()).toBeNull();
    });

    it("a plain session keeps its Previous sessions menu and gets no fold", async () => {
      await open({ tmux: "proj", session: "ses_dev", cwd: "/projects/proj", over: continued });
      await h!.flush();
      expect(fold()).toBeNull();
    });
  });

  it("a failed New conversation says why in the panel", async () => {
    await open({ over: { agentsClearChat: () => Promise.reject(new Error("OpenCode didn't start a chat for this agent")) } });
    await act(async () => byText("New conversation")!.click());
    await h!.flush();
    expect(h!.container.textContent).toContain("OpenCode didn't start a chat for this agent");
  });

  it("the profile button's event opens the agent's profile page in App", async () => {
    // the bridge itself lives in App (App.agents.test.tsx); here the event is what the button sends
    await open();
    const seen: string[] = [];
    const on = (e: Event) => seen.push(String((e as CustomEvent).detail.slug));
    window.addEventListener("manta-open-agent-profile", on);
    await act(async () => byText("Profile")!.click());
    window.removeEventListener("manta-open-agent-profile", on);
    expect(seen).toEqual(["dev"]);
  });
});
