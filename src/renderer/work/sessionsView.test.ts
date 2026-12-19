// The Sessions tab as rows (UI build plan P5: A5.1, row 12): which windows are conversations and terminals, the project's own first; running agent sessions before finished ones, the
// finished folded under "N finished since …" and cut at the person's last look.

import { describe, expect, it } from "vitest";
import type { Project } from "../../shared/types";
import { MIN, endedTask, fleet, runTask, workspace } from "./sessionFixtures";
import { activeText, agentSessions, finishedLabel, windowRows } from "./sessionsView";

const names = (s: string) => (s === "dev" ? "dev" : s === "tech-lead" ? "tech lead" : s);
const CAT = new Map([["anthropic/claude-sonnet-5-5", "Sonnet 5.5"], ["anthropic/claude-opus-5-5", "Opus 5.5"]]);

describe("windowRows", () => {
  it("the project's own conversation is main; the other chats and the terminals are their own groups", () => {
    const w = windowRows(workspace(), 0);
    expect(w.main).toMatchObject({ windowIndex: 0, sessionId: "ses_envie" });
    expect(w.chats.map((c) => [c.windowIndex, c.name, c.sessionId])).toEqual([[1, "Reader debugging", "ses_reader"]]);
    expect(w.terminals.map((t) => [t.windowIndex, t.name, t.path])).toEqual([[2, "zsh", "/home/dev/projects/envie"]]);
  });

  it("a window that is an agent's job is neither a chat you started nor a terminal", () => {
    const p = workspace();
    p.windows.push({ index: 3, name: "#210 build", active: false, paneCurrentPath: "/x", opencodeSessionId: "ses_210", job: { id: "job_210", status: "running", parentWindowIndex: null } });
    p.windows.push({ index: 4, name: "build job", active: false, paneCurrentPath: "/x", opencodeSessionId: null, job: { id: "job_x", status: "running", parentWindowIndex: null } });
    const w = windowRows(p, 0);
    expect(w.chats.map((c) => c.windowIndex)).toEqual([1]);
    expect(w.terminals.map((c) => c.windowIndex)).toEqual([2]);
  });

  it("the box's own role for a window wins over what the window itself says", () => {
    const p: Project = workspace({
      tree: [
        { key: "a", sessionId: "ses_envie", kind: "window", windowIndex: 0, title: "Manta", job: null, outside: false, role: "chat", children: [] },
        { key: "b", sessionId: "ses_reader", kind: "window", windowIndex: 1, title: "Reader debugging", job: null, outside: false, role: "agentConversation", children: [] },
        { key: "c", sessionId: null, kind: "window", windowIndex: 2, title: "zsh", job: null, outside: false, role: "terminal", children: [] },
      ],
    } as Partial<Project>);
    const w = windowRows(p, 0);
    expect(w.chats).toEqual([]); // an agent's own conversation is not a chat you started
    expect(w.main?.windowIndex).toBe(0);
    expect(w.terminals.map((t) => t.windowIndex)).toEqual([2]);
  });

  describe("the shared manta-agents workspace", () => {
    // every project's conversation lives here, and every agent's own: Envie's folder is the project's
    const shared = (): Project =>
      workspace({
        tmuxSession: "manta-agents",
        defaultCwd: "/home/u/.manta/agents/manta/home",
        windows: [
          { index: 0, name: "Manta", active: false, paneCurrentPath: "/home/u/projects/envie", opencodeSessionId: "ses_envie" },
          { index: 1, name: "Reader debugging", active: false, paneCurrentPath: "/home/u/projects/envie/reader", opencodeSessionId: "ses_reader" },
          { index: 2, name: "Ronda", active: false, paneCurrentPath: "/home/u/projects/ronda", opencodeSessionId: "ses_ronda" },
          { index: 3, name: "Envie 2", active: false, paneCurrentPath: "/home/u/projects/envie-old", opencodeSessionId: "ses_old" },
          { index: 4, name: "Dev", active: false, paneCurrentPath: "/home/u/.manta/agents/dev/home", opencodeSessionId: "ses_dev" },
          { index: 5, name: "zsh", active: false, paneCurrentPath: "/home/u/projects/envie", opencodeSessionId: null },
          { index: 6, name: "zsh", active: false, paneCurrentPath: "/home/u/projects/ronda", opencodeSessionId: null },
        ],
      });

    it("lists only the windows whose folder is the project's (its folder or inside it); another project's, an agent's own and a lookalike folder are left out", () => {
      const w = windowRows(shared(), 0);
      expect(w.main?.windowIndex).toBe(0);
      expect(w.chats.map((c) => c.name)).toEqual(["Reader debugging"]);
      expect(w.terminals.map((t) => t.windowIndex)).toEqual([5]);
    });

    it("with no conversation of the project's to go by there is no folder, and nothing is listed", () => {
      expect(windowRows(shared(), 9)).toEqual({ main: null, chats: [], terminals: [] });
    });

    it("a workspace that is the project's own lists every window, as before", () => {
      const w = windowRows(workspace(), 0);
      expect(w.chats).toHaveLength(1);
      expect(w.terminals).toHaveLength(1);
    });
  });

  it("nothing yet for a workspace the store doesn't have", () => {
    expect(windowRows(null, 0)).toEqual({ main: null, chats: [], terminals: [] });
  });
});

describe("agentSessions", () => {
  // a fixed afternoon, so "since 12:00" is the same on any day and at any hour the test runs
  const T = new Date(2026, 11, 18, 15, 0).getTime();
  const at = (h: number, m = 0) => new Date(2026, 11, 18, h, m).getTime();
  const tasks = () =>
    fleet(
      [
        runTask({ startedAt: T - 28 * MIN }),
        runTask({ jobId: "job_202", key: "job_202", item: { number: 202, title: "Merge round" }, startedAt: T - 34 * MIN, agentSlug: "tech-lead", model: "anthropic/claude-opus-5-5" }),
        runTask({ jobId: "job_x", key: "job_x", project: "ronda" }),
      ],
      [endedTask({ endedAt: at(9, 0) }), endedTask({ jobId: "job_ios", key: "job_ios", item: undefined, title: "iOS build", outcome: "didnt-finish", endedAt: at(14, 40) })],
    );
  const rows = (since: number | null = null) => agentSessions(tasks(), "envie", T, CAT, names, since);

  it("only this project's sessions; running ones first in the box's order, each with its number, title and who/when", () => {
    expect(rows().running.map((x) => [x.number, x.title, x.logo, x.sub])).toEqual([
      [210, "Send duplicate-merge numbers to PostHog", "run", "dev with Sonnet 5.5 · running for 28 min"],
      [202, "Merge round", "run", "tech lead with Opus 5.5 · running for 34 min"],
    ]);
  });

  it("a session whose model isn't known says the agent alone, never 'with Auto'", () => {
    const r = agentSessions(fleet([runTask({ model: null, startedAt: T - 28 * MIN })], [endedTask({ model: null, endedAt: at(9, 0) })]), "envie", T, CAT, names, null);
    expect(r.running[0].sub).toBe("dev · running for 28 min");
    expect(r.finished[0].sub).toMatch(/^dev · done at /);
  });

  it("finished ones are newest first, with how they ended", () => {
    const r = rows();
    expect(r.finished.map((x) => [x.number, x.title, x.logo])).toEqual([[null, "iOS build", "bad"], [205, "Words split across lines in PDFs", "ok"]]);
    expect(r.finished[0].sub).toMatch(/^dev with Sonnet 5\.5 · didn’t finish at /);
    expect(r.finished[1].sub).toMatch(/^dev with Sonnet 5\.5 · done at /);
  });

  it("the fold counts the ones since the person's last look: the others are not in it", () => {
    const r = rows(at(12, 0));
    expect(r.finished.map((x) => x.title)).toEqual(["iOS build"]); // the 205 ended at 09:00, before the look
    expect(r.sinceLabel).toMatch(/^since /);
    expect(finishedLabel(r.finished.length, r.sinceLabel)).toMatch(/^1 finished since /);
  });

  it("no look on record, or one from before today (the box lists from its midnight): 'today' and all of today's", () => {
    expect(rows(null).sinceLabel).toBe("today");
    expect(rows(T - 3 * 86_400_000).sinceLabel).toBe("today");
    expect(rows(null).finished).toHaveLength(2);
    expect(finishedLabel(2, "today")).toBe("2 finished today");
  });

  it("a session with no transcript to read has no session to open; a paused one is not running", () => {
    const r = agentSessions(fleet([runTask({ sessionId: null }), runTask({ key: "p", jobId: "p", status: "paused-by-you" })]), "envie", T, CAT, names, null);
    expect(r.running[0].sessionId).toBeNull();
    expect(r.running[1]).toMatchObject({ logo: "wait" });
    expect(r.running[1].sub).toContain("paused");
  });

  it("an older box with no read at all has none", () => {
    expect(agentSessions(null, "envie", T, CAT, names, null)).toMatchObject({ running: [], finished: [] });
  });
});

describe("activeText", () => {
  const T = new Date(2026, 11, 18, 15, 0).getTime();
  it("a message of today says when; an earlier one says the day", () => {
    expect(activeText(new Date(2026, 11, 18, 10, 13).getTime(), T)).toMatch(/^today at .*10:13/);
    expect(activeText(new Date(2026, 11, 16, 10, 13).getTime(), T)).toMatch(/16/);
    expect(activeText(new Date(2026, 11, 16, 10, 13).getTime(), T)).not.toMatch(/today|:/);
  });
});
