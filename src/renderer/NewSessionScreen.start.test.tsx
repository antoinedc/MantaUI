// @vitest-environment jsdom
// The "+" screen on a box with `project-start-1` (spec 2026-12-24 start work).
import { describe, it, expect, afterEach } from "vitest";
import { act } from "react";
import { installMockApi, resetStore, mount, type Harness } from "./testHarness";
import { NewSessionScreen } from "./NewSessionScreen";
import { useStore, type NewSessionDraft } from "./store";

const draft: NewSessionDraft = { id: "d", mode: "new-project", cwd: "~", wantWorktree: false, worktreeBranch: "worktree", model: null, plan: false, input: "", scratch: false, projectName: "", scratchRoot: "", attachments: [] };
const webapp = { slug: "web", name: "Webapp" };
const repo = (name: string, project: string | null) => ({ path: `/code/${name}`, name, branch: "main", originUrl: null, forge: null, repoKey: null, lastCommitAt: null, project });
let h: Harness | null = null;
afterEach(() => { h?.unmount(); h = null; });

// as App draws it: only while the draft exists
function Screen() {
  return useStore((s) => s.drafts.length > 0) ? <NewSessionScreen draftId="d" /> : null;
}

async function open(over: Record<string, unknown> = {}, d: Partial<NewSessionDraft> = {}) {
  const m = installMockApi({
    apiVersion: () => Promise.resolve({ capabilities: ["sessions-naming-1", "forge-clone-view-1", "project-start-1"] }),
    workHome: () => Promise.resolve({ version: 1, projects: [{ slug: "web", name: "Webapp", status: "quiet" }] }),
    workCounts: () => Promise.resolve({ version: 1, box: {}, projects: {} }),
    forgeProbe: () => Promise.resolve({ repos: [repo("webapp", "web"), repo("api", null)], cli: null, homeDir: "/code" }),
    projectsStartTarget: () => Promise.resolve({ project: webapp, folder: "/code/webapp", tmuxSession: "web" }),
    ...over,
  });
  resetStore({ projects: [], activeDraftId: "d", drafts: [{ ...draft, ...d }] });
  h = mount(<Screen />);
  for (let i = 0; i < 4; i++) await h.flush();
  return m;
}
const press = async (el: Element) => { await act(async () => { (el as HTMLElement).click(); }); for (let i = 0; i < 3; i++) await h!.flush(); };
const row = () => h!.container.querySelector('[data-pick="web"] [role="button"]')!;
const send = () => h!.container.querySelector<HTMLButtonElement>('button[aria-label="Start a session"]')!;

describe("start work from +", () => {
  it("offers your projects, and only repositories that aren't one", async () => {
    await open();
    expect(h!.text()).toContain("Your projects");
    expect(h!.text()).toContain("Found 1 repository that isn’t a project yet.");
    expect(h!.container.querySelector('input[aria-label="Set up webapp"]')).toBeNull();
  });

  it("a chosen project gets one chat in its workspace, and no new workspace", async () => {
    const { api } = await open({}, { input: "fix the login error" });
    await press(row());
    expect(h!.text()).toContain("Your message starts a new chat in Webapp.");
    expect(api.calls.tmuxNewWindow).toBeUndefined();
    await press(send());
    expect(api.calls.tmuxNewWindow?.[0]?.[0]).toMatchObject({ sessionName: "web", cwd: "/code/webapp" });
    expect(api.calls.tmuxNewSession).toBeUndefined();
  });

  it("a project with no workspace gets one in its folder", async () => {
    const { api } = await open({ projectsStartTarget: () => Promise.resolve({ project: webapp, folder: "/code/webapp", tmuxSession: null }) }, { input: "go" });
    await press(row());
    await press(send());
    expect(api.calls.tmuxNewSession?.[0]?.[0]).toMatchObject({ nameHint: "/code/webapp", cwd: "/code/webapp" });
    expect(api.calls.tmuxNewSession?.[0]?.[0]).not.toHaveProperty("createDir");
  });

  it("a failed folder check says why, offers Retry and cannot send", async () => {
    const { api } = await open({ projectsStartTarget: () => Promise.reject(new Error("Couldn't check which project this folder belongs to. Try again.")) }, { input: "go" });
    await press(h!.container.querySelector('[data-testid="start-waiting"]')!);
    const apiRow = [...h!.container.querySelectorAll('[role="button"]')].find((e) => e.textContent?.startsWith("api"))!;
    await press(apiRow);
    expect(h!.container.querySelector('[role="alert"]')!.textContent).toContain("Couldn't check");
    expect(h!.text()).toContain("Retry");
    expect(send().disabled).toBe(true);
    expect(api.calls.tmuxNewSession).toBeUndefined();
    expect(useStore.getState().drafts[0].input).toBe("go");
  });

  it("going back keeps the message, and a failed send can be sent again", async () => {
    let fail = true;
    const { api } = await open({ tmuxNewWindow: () => (fail ? Promise.reject(new Error("The box didn’t answer")) : Promise.resolve({ sessionId: "s", windowIndex: 1, projects: [] })) }, { input: "go" });
    await press(row());
    await press(h!.container.querySelector('button[aria-label="Project: Webapp. Change"]')!);
    expect(h!.text()).toContain("Where should this go?");
    expect(row().getAttribute("aria-current")).toBe("true");
    await press(row());
    await press(send());
    expect(h!.container.querySelector('[role="alert"]')!.textContent).toContain("The box didn’t answer");
    fail = false;
    await press(send());
    expect(api.calls.tmuxNewWindow).toHaveLength(2);
    expect(useStore.getState().drafts).toHaveLength(0);
  });

  it("a repository picked while a message waits is named by the box: recognised, or a new project", async () => {
    let known: typeof webapp | null = webapp;
    await open({
      forgeProbe: () => Promise.resolve({ repos: [repo("api", null)], cli: null, homeDir: "/code" }),
      projectsStartTarget: () => Promise.resolve({ project: known, folder: "/code/api", tmuxSession: null }),
    }, { input: "go" });
    const pickApi = () => press([...h!.container.querySelectorAll('[role="button"]')].find((e) => e.textContent?.startsWith("api"))!);
    await pickApi();
    expect(h!.text()).toContain("This folder belongs to Webapp. Your message starts a new chat there.");
    known = null;
    await press(h!.container.querySelector('button[aria-label="Project: Webapp. Change"]')!);
    await pickApi();
    expect(h!.text()).toContain("Your message starts a new project in api.");
  });

  it("no projects: today's screen", async () => {
    await open({
      workHome: () => Promise.resolve({ version: 1, projects: [] }),
      forgeProbe: () => Promise.resolve({ repos: [repo("webapp", null), repo("api", null)], cli: null, homeDir: "/code" }),
    });
    expect(h!.text()).not.toContain("Your projects");
    expect(h!.text()).toContain("Found 2 repositories on your server.");
  });

  it("first project not listed yet: its repository isn't offered, and browsing to its folder opens no second workspace", async () => {
    const { api } = await open({
      workHome: () => Promise.resolve({ version: 1, projects: [] }),
      fsListDirs: (dir: unknown) => Promise.resolve({ dir: dir as string, entries: [] }),
      gitListWorktrees: () => Promise.resolve([]),
    }, { cwd: "/code/webapp", input: "go" });
    expect(h!.container.querySelector('input[aria-label="Set up webapp"]')).toBeNull();
    expect(h!.container.querySelector('input[aria-label="Set up api"]')).not.toBeNull();
    const button = (name: string) => [...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === name)!;
    await press(button("Browse for a folder…"));
    await press(button("Select folder"));
    expect(h!.text()).toContain("This folder belongs to Webapp.");
    await press(send());
    expect(api.calls.tmuxNewWindow?.[0]?.[0]).toMatchObject({ sessionName: "web", cwd: "/code/webapp" });
    expect(api.calls.tmuxNewSession).toBeUndefined();
  });

  it("sending before the git check answers still makes the ticked worktree", async () => {
    let answer!: (wts: unknown[]) => void;
    const git = new Promise<unknown[]>((r) => { answer = r; });
    const { api } = await open({
      gitListWorktrees: () => git,
      gitAddWorktree: () => Promise.resolve({ path: "/code/webapp-worktree", branch: "worktree" }),
    }, { input: "go" });
    useStore.setState({ worktreePerSession: true });
    await press(row());
    await press(send());
    await act(async () => { answer([{ path: "/code/webapp", branch: "main" }]); });
    for (let i = 0; i < 3; i++) await h!.flush();
    expect(api.calls.tmuxNewWindow?.[0]?.[0]).toMatchObject({ cwd: "/code/webapp-worktree", worktreePath: "/code/webapp-worktree" });
  });
});
