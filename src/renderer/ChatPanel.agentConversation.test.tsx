// @vitest-environment jsdom
//
// An agent's conversation inside the real <ChatPanel>: it is the ordinary chat with what doesn't apply taken away — no branch chip,
// Explorer, fork, delete, plan mode, trust toggle or secrets button; ⏰ schedules and 🪝 webhooks only while this conversation has one
// (so it can be cancelled) — and the MODEL PICKER kept, starting on the agent's own model and free to be changed for this conversation.
// Whose conversation a window is comes from where it runs (the agent's home folder). A SPECIALIST's conversation has no /clear
// (consolidated work, phase 1: existing conversations stay readable, none can be started from here); the LEAD's keeps it
// and starts a new session for the agent through its own channel (the generic /clear would drop the agent), asking nothing and refusing nothing.
// Neither has a New conversation button, and the lead's menu has no Delete session.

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

const MANTA = { ...DEV, slug: "manta", name: "Manta", description: "Leads the chat.", isolation: "none", model: null, role: "lead" };
const HOME = "/m/.manta/agents/dev/home"; // where every conversation with Dev runs
const MANTA_HOME = "/m/.manta/agents/manta/home"; // where Manta's own conversations run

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

  async function open(opts: { tmux?: string; session?: string; cwd?: string; win?: string; over?: Record<string, unknown> } = {}) {
    const tmux = opts.tmux ?? "manta-agents";
    const session = opts.session ?? "ses_dev";
    const cwd = opts.cwd ?? HOME;
    ({ api } = installMockApi({
      agentsList: () => Promise.resolve([DEV, MANTA]),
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
    h = mount(<ChatPanel sessionId={session} tmuxSession={tmux} windowIndex={0} cwd={cwd} isActive projectName={tmux} winName={opts.win ?? "Dev"} />);
    await h.flush();
    await h.flush();
    await h.flush();
  }
  const labels = () => [...h!.container.querySelectorAll("button")].map((b) => b.getAttribute("aria-label") ?? "");
  const byText = (text: string, within = "body") => [...document.querySelectorAll<HTMLElement>(`${within} button, ${within} [role=menuitem]`)].find((b) => (b.textContent ?? "").trim() === text);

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

  // Manta's conversation is named from its home folder, not from the agent list: the list may still be on its way, or never arrive.
  it.each([
    ["is still pending", () => new Promise<never>(() => {})],
    ["failed", () => Promise.reject(new Error("box unreachable"))],
  ])("while the agent list %s, Manta's conversation is still headed 'Manta'; other chats keep their names", async (_, agentsList) => {
    await open({ session: "ses_manta", cwd: MANTA_HOME, win: "Plan the week", over: { agentsList } });
    expect(h!.container.querySelector('[title="Manta"]')).toBeTruthy();
    expect(h!.container.textContent).not.toContain("manta-agents /");
    expect(h!.container.textContent).not.toContain("Plan the week");
    h!.unmount();
    await open({ win: "Fix the build", over: { agentsList } });
    expect(h!.container.textContent).toContain("manta-agents / Fix the build");
    h!.unmount();
    await open({ tmux: "proj", session: "ses_plain", cwd: "/projects/proj", win: "win", over: { agentsList } });
    expect(h!.container.textContent).toContain("proj / win");
  });

  const textarea = () => h!.container.querySelector("textarea") as HTMLTextAreaElement;
  async function type(value: string) {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")?.set;
    await act(async () => {
      setter?.call(textarea(), value);
      textarea().dispatchEvent(new Event("input", { bubbles: true }));
    });
    await h!.flush();
  }
  async function enter() {
    await act(async () => {
      textarea().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });
    await h!.flush();
    await h!.flush();
  }
  const CLEAR_ROW = /Start a fresh chat in this window/;

  it("a specialist's conversation does not offer /clear, and a typed /clear says why and starts nothing", async () => {
    await open();
    await type("/");
    expect(document.body.textContent).toMatch(/Copy this session's history into a new window/); // the other built-ins are there
    expect(document.body.textContent).not.toMatch(CLEAR_ROW);
    await type("/clear");
    await enter();
    expect(h!.container.textContent).toContain("Dev has no new conversations: ask Manta in a project chat");
    expect(api.calls.agentsClearChat).toBeUndefined();
    expect(api.calls.opencodeClearSession).toBeUndefined();
  });

  it("the lead's conversation keeps /clear in the slash list, and it starts a new session for the lead through its own channel, from THIS conversation, with no dialog", async () => {
    await open({ session: "ses_manta", cwd: MANTA_HOME });
    await type("/");
    expect(document.body.textContent).toMatch(CLEAR_ROW);
    await type("/clear");
    await enter();
    expect(api.calls.agentsClearChat).toEqual([[{ slug: "manta", fromSessionId: "ses_manta" }]]);
    expect(api.calls.opencodeClearSession).toBeUndefined();
    expect(document.body.querySelector("dialog[open]")).toBeNull();
  });

  it("the lead's header has no New conversation button, and neither has a specialist's: /clear is how the lead starts one, and a failure says why in the panel", async () => {
    await open({ session: "ses_manta", cwd: MANTA_HOME });
    expect(byText("New conversation")).toBeUndefined();
    h!.unmount();
    await open({ session: "ses_manta", cwd: MANTA_HOME, over: { agentsClearChat: () => Promise.reject(new Error("OpenCode didn't start a chat for this agent")) } });
    await type("/clear");
    await enter();
    await h!.flush();
    expect(h!.container.textContent).toContain("OpenCode didn't start a chat for this agent");
    h!.unmount();
    await open();
    expect(byText("New conversation")).toBeUndefined();
  });

  it("Manta's own conversation menu has no Delete session; a specialist's keeps it", async () => {
    await open({ session: "ses_manta", cwd: MANTA_HOME });
    await act(async () => h!.container.querySelector<HTMLElement>('[aria-label="Session actions"]')!.click());
    expect(byText("Summarize earlier messages now")).toBeTruthy();
    expect(byText("Delete session")).toBeUndefined();
    h!.unmount();
    await open();
    await act(async () => h!.container.querySelector<HTMLElement>('[aria-label="Session actions"]')!.click());
    expect(byText("Delete session")).toBeTruthy();
  });

  it.each([
    ["is still pending", () => new Promise<never>(() => {})],
    ["failed", () => Promise.reject(new Error("box unreachable"))],
  ])("while the agent list %s, Manta's conversation menu still has no Delete session; a plain chat keeps it", async (_, agentsList) => {
    await open({ session: "ses_manta", cwd: MANTA_HOME, over: { agentsList } });
    await act(async () => h!.container.querySelector<HTMLElement>('[aria-label="Session actions"]')!.click());
    expect([...document.body.querySelectorAll('[role="menuitem"]')].map((e) => (e.textContent ?? "").trim())).toEqual(["Summarize earlier messages now"]);
    h!.unmount();
    await open({ tmux: "proj", session: "ses_plain", cwd: "/projects/proj", over: { agentsList } });
    await act(async () => h!.container.querySelector<HTMLElement>('[aria-label="Session actions"]')!.click());
    expect(byText("Delete session")).toBeTruthy();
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

  const confirmDelete = async () => {
    await act(async () => h!.container.querySelector<HTMLElement>('[aria-label="Session actions"]')!.click());
    await act(async () => byText("Delete session")!.click());
    const confirm = [...document.body.querySelectorAll<HTMLElement>('[role="dialog"] button')].find((b) => /^Delete session$/.test((b.textContent ?? "").trim()))!;
    await act(async () => confirm.click());
    await h!.flush();
    await h!.flush();
  };
  const dialogText = () => document.body.querySelector('[role="dialog"]')?.textContent ?? "";
  const CONV = (earlierIds: string[]) => ({ id: "ses_dev", slug: "dev", title: "Orchestration", createdAt: 1, updatedAt: 2, parts: earlierIds.length + 1, earlierIds, projects: [] });

  it("Delete session deletes the WHOLE conversation through the agent's channel (never the ordinary one-window close), after the confirmation", async () => {
    await open({ over: { agentsConversations: () => Promise.resolve({ conversations: [CONV([])] }), agentsDeleteConversation: () => Promise.resolve({ deleted: ["ses_dev"], failed: [], windowsClosed: 1 }) } });
    await act(async () => h!.container.querySelector<HTMLElement>('[aria-label="Session actions"]')!.click());
    await act(async () => byText("Delete session")!.click());
    expect(api.calls.agentsDeleteConversation).toBeUndefined(); // nothing before the confirmation
    expect(dialogText()).toContain("Delete this session?"); // no earlier parts: today's wording
    expect(dialogText()).toContain("and its tmux window will be killed on the server");
    const confirm = [...document.body.querySelectorAll<HTMLElement>('[role="dialog"] button')].find((b) => /^Delete session$/.test((b.textContent ?? "").trim()))!;
    await act(async () => confirm.click());
    await h!.flush();
    expect(api.calls.agentsDeleteConversation).toEqual([[{ slug: "dev", sessionId: "ses_dev", earlierParts: 0 }]]);
    expect(api.calls.sessionsClose).toBeUndefined();
  });

  const askDelete = async (earlierIds: string[]) => {
    await open({ over: { agentsConversations: () => Promise.resolve({ conversations: [CONV(earlierIds)] }) } });
    await h!.flush();
    await act(async () => h!.container.querySelector<HTMLElement>('[aria-label="Session actions"]')!.click());
    await act(async () => byText("Delete session")!.click());
  };

  it("a continued conversation's confirmation names the conversation and the number of earlier parts (singular and plural)", async () => {
    await askDelete(["a", "b"]);
    expect(dialogText()).toContain("Delete this conversation and its 2 earlier parts?");
    expect(dialogText()).toContain("“Dev”, its 2 earlier parts and their windows will be deleted on the server. This can't be undone.");
    h!.unmount();
    await askDelete(["a"]);
    expect(dialogText()).toContain("Delete this conversation and its 1 earlier part?");
  });

  it("sends the number of earlier parts the user was shown (the server refuses any other)", async () => {
    await open({ over: { agentsConversations: () => Promise.resolve({ conversations: [CONV(["a", "b"])] }), agentsDeleteConversation: () => Promise.resolve({ deleted: ["ses_dev"], failed: [], windowsClosed: 1 }) } });
    await h!.flush();
    await confirmDelete();
    expect(api.calls.agentsDeleteConversation).toEqual([[{ slug: "dev", sessionId: "ses_dev", earlierParts: 2 }]]);
  });

  it("before the list has loaded the confirm is disabled ('Checking earlier parts…') and confirming deletes nothing", async () => {
    await open({ over: { agentsConversations: () => new Promise(() => {}) } });
    await act(async () => h!.container.querySelector<HTMLElement>('[aria-label="Session actions"]')!.click());
    await act(async () => byText("Delete session")!.click());
    expect(dialogText()).toContain("Checking earlier parts…");
    const confirm = [...document.body.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find((b) => /^Delete session$/.test((b.textContent ?? "").trim()))!;
    expect(confirm.disabled).toBe(true);
    await act(async () => confirm.click());
    expect(api.calls.agentsDeleteConversation).toBeUndefined();
  });

  it("a failed list read keeps the confirm disabled, shows the error, and Try again re-reads; with the count known it enables", async () => {
    let fail = true;
    await open({ over: { agentsConversations: () => (fail ? Promise.reject(new Error("box unreachable")) : Promise.resolve({ conversations: [CONV(["a"])] })) } });
    await h!.flush();
    await act(async () => h!.container.querySelector<HTMLElement>('[aria-label="Session actions"]')!.click());
    await act(async () => byText("Delete session")!.click());
    expect(document.body.querySelector('[role="dialog"] [role="alert"]')!.textContent).toContain("box unreachable");
    const confirm = () => [...document.body.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find((b) => /^Delete session$/.test((b.textContent ?? "").trim()))!;
    expect(confirm().disabled).toBe(true);
    fail = false;
    await act(async () => byText("Try again", '[role="dialog"]')!.click());
    await h!.flush();
    await h!.flush();
    expect(dialogText()).toContain("Delete this conversation and its 1 earlier part?");
    expect(confirm().disabled).toBe(false);
  });

  it("a server refusal (the conversation changed) is shown in the panel and nothing is reported as deleted", async () => {
    await open({ over: { agentsConversations: () => Promise.resolve({ conversations: [CONV(["a"])] }), agentsDeleteConversation: () => Promise.reject(new Error("This conversation changed — check the parts and try again")) } });
    await h!.flush();
    await confirmDelete();
    expect(h!.container.textContent).toContain("This conversation changed — check the parts and try again");
  });

  it("parts that couldn't be deleted are named in a toast and stay listed — never swallowed", async () => {
    await open({
      over: {
        agentsConversations: () => Promise.resolve({ conversations: [CONV(["a"])] }),
        agentsDeleteConversation: () => Promise.resolve({ deleted: ["ses_dev"], failed: [{ id: "a", title: "Orchestration", live: false, error: "OpenCode wouldn't delete it" }], windowsClosed: 1 }),
      },
    });
    await h!.flush();
    await confirmDelete();
    const toast = useStore.getState().appToasts.at(-1)!;
    expect(toast.tone).toBe("error");
    expect(toast.message).toContain("Still there and listed");
    expect(toast.message).toContain("an earlier part (“Orchestration”): OpenCode wouldn't delete it");
  });

  it("an ordinary session keeps today's delete: the one-window close with its own confirmation", async () => {
    await open({ tmux: "proj", session: "ses_plain", cwd: "/projects/proj", over: { apiVersion: () => Promise.resolve({ capabilities: ["sessions-close-1"] }), sessionsClose: () => Promise.resolve({ ok: true, removed: [], kept: [], failed: [], warnings: [] }) } });
    await confirmDelete();
    expect(api.calls.sessionsClose).toEqual([[{ project: "proj", windowIndex: 0, deleteConversation: true, expect: { opencodeSessionId: "ses_plain", worktreePath: null } }]]);
    expect(api.calls.agentsDeleteConversation).toBeUndefined();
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
