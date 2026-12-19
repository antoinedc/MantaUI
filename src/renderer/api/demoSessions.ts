// The work-modes Sessions tab, an agent's session view and the terminal in the demo (`?demo&desktop&ui=wm&wmsessions`): the round-9 mockup's Envie sessions (r9 `#sessions`, `#session`, `#term`) —
// its conversation, "Reader debugging", the three running agent sessions, the finished ones, and a `zsh` terminal. Served only with `wmsessions`, so no other demo state or baseline moves.
// The times are offsets from DEMO_T0 (the mockup's "Friday 10:15"), so a label never ages.

import type { Api } from "../../shared/api.js";
import type { AgentInfo, FleetEnded, FleetTask, OpencodeMessage, OpencodeModel, OpencodePart, Project } from "../../shared/types.js";
import { DEMO_T0 } from "./demoFixture.js";
import { nowMs } from "../clock.js";

export const WM_SESSIONS = typeof window !== "undefined" && new URLSearchParams(window.location.search).has("wmsessions");

const MIN = 60_000;
const SONNET = "anthropic/claude-sonnet-5-5";
const OPUS = "anthropic/claude-opus-5-5";
const GPT = "openai/gpt-6.2-sol";

/** The Envie workspace: the project's conversation, a chat you started, and a terminal. */
export const demoEnvieWorkspace: Project = {
  tmuxSession: "envie",
  defaultCwd: "~/projects/envie",
  attached: true,
  windows: [
    { index: 0, name: "Envie", active: false, paneCurrentPath: "~/projects/envie", opencodeSessionId: "ses_envie_main" },
    { index: 1, name: "Reader debugging", active: false, paneCurrentPath: "~/projects/envie", opencodeSessionId: "ses_envie_reader" },
    { index: 2, name: "zsh", active: false, paneCurrentPath: "~/projects/envie", opencodeSessionId: null },
  ],
};

/** The two conversations as `opencode:list-sessions` lists them: the store stamps their last message from it ("today at 10:13" and Dec 16). */
export const demoEnvieSessionList = [
  { id: "ses_envie_main", slug: "envie", title: "Envie", directory: "~/projects/envie", time: { created: DEMO_T0 - 9 * 24 * 60 * MIN, updated: DEMO_T0 - 2 * MIN } },
  { id: "ses_envie_reader", slug: "reader-debugging", title: "Reader debugging", directory: "~/projects/envie", time: { created: DEMO_T0 - 3 * 24 * 60 * MIN, updated: DEMO_T0 - 2 * 24 * 60 * MIN } },
] as never[];

const running = (jobId: string, number: number, title: string, agentSlug: string, model: string, minutes: number, branch: string, sessionId: string, oneLiner: string): FleetTask =>
  ({
    jobId, rootJobId: jobId, key: jobId, kind: "task", title, agentSlug, project: "envie", projectName: "Envie", startedAt: DEMO_T0 - minutes * MIN, branch, askedBy: { by: "manta", sessionId: "ses_envie_main" },
    status: "in-progress", pausedAt: null, model, item: { number, title }, sessionId, oneLiner, window: null,
  }) as unknown as FleetTask;

const ended = (jobId: string, number: number | null, title: string, agentSlug: string, model: string, minutesAgo: number, outcome: FleetEnded["outcome"]): FleetEnded =>
  ({
    jobId, rootJobId: jobId, key: jobId, kind: "task", title, agentSlug, project: "envie", projectName: "Envie", startedAt: DEMO_T0 - (minutesAgo + 40) * MIN, branch: null, askedBy: { by: "manta", sessionId: "ses_envie_main" },
    endedAt: DEMO_T0 - minutesAgo * MIN, outcome, sentence: "", facts: "", model, ...(number != null ? { item: { number, title } } : {}), sessionId: `ses_${jobId}`,
  }) as unknown as FleetEnded;

const RUNNING = (): FleetTask[] => [
  running("job_210", 210, "Send duplicate-merge numbers to PostHog", "dev", SONNET, 28, "build-duplicate-merge", "ses_210", "Running the API suite on a Freestyle VM"),
  running("job_202", 202, "Merge round: main + L7 conflicts", "dev", SONNET, 34, "merge-main-l7", "ses_202", "Resolving the L7 conflicts"),
  running("job_99", 99, "Owner review: Grasso PDF prices", "tech-lead", OPUS, 2, "", "ses_99", "Reading the PDF price tables"),
];

// 23 finished since 21:40: the two of the mockup, then plain ones for the count
const ENDED = (): FleetEnded[] => [
  ended("job_205", 205, "Words split across lines in PDFs", "dev", GPT, 67, "done"),
  ended("job_ios", null, "iOS build", "dev", SONNET, 20, "didnt-finish"),
  ...Array.from({ length: 21 }, (_, i) => ended(`job_f${i}`, 100 + i, `Finished task ${i + 1}`, "dev", SONNET, 90 + i * 25, "done")),
];

// ---- the session read by the view: the mockup's brief and steps --------------------------------------------------------------------------------------------------

const T = (h: number, m: number): number => DEMO_T0 - (10 * 60 + 15 - (h * 60 + m)) * MIN;
const call = (id: string, name: string, input: Record<string, unknown>, at: number, status = "completed"): OpencodePart =>
  ({ id, messageID: "ses210_a1", type: "tool", tool: name, state: { status, input, output: "ok", time: { start: at, end: at + 800 } } }) as unknown as OpencodePart;

/** The agent's session 210: Manta's brief at 09:47, then reads, edits, targeted tests and the suite that is still running. */
export function demoSession210(): OpencodeMessage[] {
  const brief: OpencodeMessage = {
    info: { id: "ses210_u1", sessionID: "ses_210", role: "user", time: { created: T(9, 47) } },
    parts: [{ id: "ses210_u1t", messageID: "ses210_u1", type: "text", text: "Send the weekly duplicate-merge and announced-count numbers to PostHog as two events…" }],
  } as unknown as OpencodeMessage;
  const work: OpencodeMessage = {
    info: { id: "ses210_a1", sessionID: "ses_210", role: "assistant", time: { created: T(9, 49) } },
    parts: [
      ...["stats.mjs", "posthog.mjs", "events.mjs", "weekly.mjs", "config.mjs", "README.md"].map((f, i) => call(`s210r${i}`, "read", { filePath: `/envie/reader/${f}` }, T(9, 49) + i * 1000)),
      call("s210e0", "edit", { filePath: "/envie/reader/stats.mjs", oldString: "a", newString: "b" }, T(9, 58)),
      call("s210e1", "edit", { filePath: "/envie/reader/posthog.mjs", oldString: "a", newString: "b" }, T(9, 58) + 1000),
      call("s210t0", "bash", { command: "pnpm vitest related reader/stats.mjs", description: "Ran the targeted tests" }, T(10, 4)),
    ],
  } as unknown as OpencodeMessage;
  return [brief, work];
}

/** The read of a session by id: 210 has the mockup's steps; the others have their brief and a few reads. */
export function demoSessionMessages(sessionId: string): OpencodeMessage[] | null {
  if (sessionId === "ses_210") return demoSession210();
  if (!/^ses_(202|99|job_)/.test(sessionId)) return null;
  const id = `${sessionId}_u1`;
  return [
    { info: { id, sessionID: sessionId, role: "user", time: { created: T(9, 30) } }, parts: [{ id: `${id}t`, messageID: id, type: "text", text: "Work on this task as briefed." }] } as unknown as OpencodeMessage,
    { info: { id: `${sessionId}_a1`, sessionID: sessionId, role: "assistant", time: { created: T(9, 32) } }, parts: [call(`${sessionId}r0`, "read", { filePath: "/envie/README.md" }, T(9, 32))] } as unknown as OpencodeMessage,
  ];
}

/** The names the mockup's rows use for the models ("Sonnet 5.5"): the demo's catalogue has no 5.x models. */
export const demoWmModels: OpencodeModel[] = [
  { id: "claude-sonnet-5-5", providerID: "anthropic", name: "Sonnet 5.5", status: "active", enabled: true },
  { id: "claude-opus-5-5", providerID: "anthropic", name: "Opus 5.5", status: "active", enabled: true },
  { id: "gpt-6.2-sol", providerID: "openai", name: "GPT-6.2 Sol", status: "active", enabled: true },
] as OpencodeModel[];

const agent = (slug: string, name: string, role: AgentInfo["role"] = "specialist"): AgentInfo =>
  ({ slug, name, description: "", isolation: "none", model: null, color: null, builtIn: true, role, useWhen: null, notFor: null, notice: null, seats: ["envie"] }) as AgentInfo;

export const demoWmSessionsApi: Partial<Api> = {
  agentsList: () => Promise.resolve([agent("manta", "Manta", "lead"), agent("dev", "Dev"), agent("tech-lead", "Tech lead")]),
  agentsOpenProjectChat: () => Promise.resolve({ tmuxSession: "envie", windowIndex: 0 }),
  agentsTasks: () => Promise.resolve({ asOf: nowMs(), running: RUNNING(), ended: ENDED(), cap: 10, full: false }),
  tmuxNewWindow: () => Promise.reject(new Error("Not available in the demo.")),
  delegateStop: () => Promise.reject(new Error("Not available in the demo.")),
};
