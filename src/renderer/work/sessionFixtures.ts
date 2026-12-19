// Fixtures for the Sessions tab and the agent session view tests: the wire shapes of `agents:tasks` rows and the workspace's windows, in the numbers of the round-9 mockup's Envie state. Test support only.

import { vi } from "vitest";
import type { FleetEnded, FleetTask, FleetTasks, Project } from "../../shared/types";
import type { AgentsRead } from "../agents/useAgentsRead";
import { MIN, ago } from "./projectFixtures";

export const SONNET = "anthropic/claude-sonnet-5-5";

export const runTask = (over: Partial<FleetTask> = {}): FleetTask => ({
  jobId: "job_210", rootJobId: "job_210", title: "Build and tests", agentSlug: "dev", project: "envie", projectName: "Envie", startedAt: ago(28), branch: "build-duplicate-merge", askedBy: { by: "manta", sessionId: "ses_envie" },
  status: "in-progress", pausedAt: null, model: SONNET, item: { number: 210, title: "Send duplicate-merge numbers to PostHog" }, key: "job_210", kind: "task", sessionId: "ses_210", oneLiner: "Running the API suite on a Freestyle VM", ...over,
});

export const endedTask = (over: Partial<FleetEnded> = {}): FleetEnded => ({
  jobId: "job_205", rootJobId: "job_205", title: "Fix words", agentSlug: "dev", project: "envie", projectName: "Envie", startedAt: ago(90), branch: null, askedBy: { by: "manta", sessionId: "ses_envie" }, endedAt: ago(40),
  outcome: "done", sentence: "Done.", facts: "", model: SONNET, item: { number: 205, title: "Words split across lines in PDFs" }, key: "job_205", kind: "task", sessionId: "ses_205", ...over,
});

/** App's one `agents:tasks` read, as the screens are handed it. */
export const readOf = (data: FleetTasks | null, over: Partial<AgentsRead<FleetTasks>> = {}): AgentsRead<FleetTasks> => ({
  data, error: null, refreshError: null, updatedAt: 1, unsupported: false, loading: false, reload: vi.fn(() => Promise.resolve()), ...over,
});

export const fleet = (running: FleetTask[], ended: FleetEnded[] = []): FleetTasks => ({ asOf: Date.now(), running, ended, cap: 10, full: false });

/** The project's workspace: its conversation (window 0, "Main"), a chat you started (1) and a terminal (2). */
export const workspace = (over: Partial<Project> = {}): Project => ({
  tmuxSession: "envie", defaultCwd: "/home/dev/projects/envie", attached: true,
  windows: [
    { index: 0, name: "Manta", active: true, paneCurrentPath: "/home/dev/projects/envie", opencodeSessionId: "ses_envie" },
    { index: 1, name: "Reader debugging", active: false, paneCurrentPath: "/home/dev/projects/envie", opencodeSessionId: "ses_reader" },
    { index: 2, name: "zsh", active: false, paneCurrentPath: "/home/dev/projects/envie", opencodeSessionId: null },
  ],
  ...over,
});

export { MIN, ago };
