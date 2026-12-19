// Fixtures for the project page and task panel tests: the wire shapes of `work:project`, `work:activity` and `work:item`, in the numbers of the round-9 mockup's Envie state. Test support only.

import type { ActivityRow, NextRow, NowRow, StatusBlock, WorkItem, WorkProject } from "../../shared/workTypes";
import { NOW, facts } from "./homeFixtures";

export const MIN = 60_000;
export const ago = (minutes: number) => NOW - minutes * MIN;

export const nowRow = (over: Partial<NowRow> = {}): NowRow => ({
  itemId: "itm_210", number: 210, title: "Send duplicate-merge numbers to PostHog", runs: 1, agent: "dev", agentName: "Dev", model: "anthropic/claude-sonnet-5-5", startedAt: ago(28),
  line: "Dev is running the tests", step: "Review", jobId: "job_210", sessionId: "ses_210", ...over,
});

export const status = (state: StatusBlock["state"], counts: Record<string, Record<string, number>> = {}): StatusBlock => ({
  state,
  rule: (["needs-you", "failed", "blocked", "on-track", "quiet"] as const).map((s) => ({ state: s, matched: s === state, counts: counts[s] ?? {} })),
});

export const EARLIER = {
  since: ago(755),
  counts: { shipped: 4, checks: 2, decisions: 2, failed: 1, failedThenPassed: 1 },
  names: { kind: "shipped" as const, items: [{ itemId: "itm_205", number: 205, title: "split words in PDFs" }, { itemId: "itm_82", number: 82, title: "Google matching" }], more: 2 },
  total: 20,
};

export function projectData(over: Partial<WorkProject> = {}): WorkProject {
  return {
    project: "envie", version: 1,
    status: status("needs-you", { "needs-you": { needs: 2 }, "on-track": { running: 5, launchable: 0 } }),
    facts: facts({ running: 5, finishedSinceLook: 9, needs: 2, ready: 2 }),
    lastLookedAt: ago(755),
    earlier: EARLIER,
    now: [nowRow(), nowRow({ itemId: "itm_212", number: 212, title: "Google's earlier closing time wins", agent: "reviewer", agentName: "Reviewer", model: "anthropic/claude-opus-5-5", startedAt: ago(12), line: "Reviewer is checking the build", step: "Merge", jobId: "job_212", sessionId: "ses_212" })],
    next: [
      { kind: "queued", queuedFor: "start", itemId: "itm_53", number: 53, title: "Prices after a bullet are dropped", agent: "dev", model: "anthropic/claude-sonnet-5-5" },
      { kind: "scheduled", title: "Weekly check: short-name menus survive refresh", agent: "dev", model: "anthropic/claude-sonnet-5-5", at: NOW + 3 * 24 * 60 * MIN },
    ] as NextRow[],
    ...over,
  };
}

export const activity = (over: Partial<ActivityRow> = {}): ActivityRow => ({ at: ago(77), kind: "shipped", itemId: "itm_82", number: 82, title: "Google's first result is accepted", agent: "dev", agentName: "Dev", model: "anthropic/claude-sonnet-5-5", ...over });

export function itemData(over: Partial<WorkItem> = {}): WorkItem {
  return {
    item: { id: "itm_210", number: 210, title: "Send duplicate-merge numbers to PostHog", state: "active", priority: "normal" },
    header: { pill: "running", startedFrom: { requestId: "req_210", sessionId: "ses_envie", messageId: "msg_1" } },
    now: nowRow(),
    result: null,
    history: [
      { at: ago(28), kind: "run-started", agent: "dev", agentName: "Dev", model: "anthropic/claude-sonnet-5-5", text: "Build and tests" },
      { at: ago(32), kind: "run-ended", agent: "product-designer", agentName: "Product designer", model: "openai/gpt-6.2-astra", status: "done", text: "Design" },
      { at: ago(34), kind: "created" },
    ],
    artifacts: [],
    runs: [{ jobId: "job_210", sessionId: "ses_210", status: "running", live: true }],
    ...over,
  };
}
