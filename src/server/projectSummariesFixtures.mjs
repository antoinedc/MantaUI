// Shared fixtures of the summary writer's tests (projectSummaries.test.mjs, projectSummaries.relevance.test.mjs): one Fleet running row as the Fleet read holds it.

/** @param {number} now the test's clock: the row started 30 minutes before it */
export const makeFleetRow = (now) => (over = {}) => ({
  key: "j1", kind: "task", jobId: "j1", rootJobId: "j1", title: "Upgrade the file tree", agentSlug: "dev", project: "eth", projectName: "Ethernal",
  startedAt: now - 30 * 60_000, branch: "agent/dev/file-tree-upgrade", askedBy: { by: "you" }, status: "in-progress", pausedAt: null, oneLiner: "swapping the tree adapter",
  sessionId: "ses_1", window: null, subs: [], ...over,
});
