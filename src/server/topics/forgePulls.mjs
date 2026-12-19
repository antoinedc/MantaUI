// forgePulls.mjs — one forge question: the pull requests whose head is a branch (any state unless `state` says otherwise). The topics' links and the PR artifacts (work/pullArtifacts.mjs) both ask it. The forge pieces are passed in so a test
// can answer for them; nothing here keeps a token or writes to the forge.
import { ForgeRateLimitedError } from "../forge/index.mjs";

/**
 * @param {{ resolveRepoTarget: (target: { remoteUrl: string }) => Promise<any>, remoteOf: (cwd: string) => Promise<string|null> }} deps
 * @returns {(a: { cwd: string, branch: string, state?: string, fresh?: boolean }) => Promise<{ ok: true, repo: string, prs: { number: number, title: string, url: string, state: string }[] } | { ok: false, reason: string } | { rateLimited: true }>}
 *   `state` ("all" by default) and `fresh` (revalidate instead of the adapter's short memory window) go to the forge as they are; `repo` is the repository key (host/owner/repo).
 */
export function createForgePulls({ resolveRepoTarget, remoteOf }) {
  return async function forgePulls({ cwd, branch, state = "all", fresh = false }) {
    const remote = await remoteOf(cwd);
    if (!remote) return { ok: false, reason: "no_remote" };
    const ctx = await resolveRepoTarget({ remoteUrl: remote });
    if (ctx.error) return { ok: false, reason: ctx.error };
    try {
      const { data } = await ctx.adapter.listPullRequests(ctx.repo, { state, head: branch, ...(fresh ? { fresh: true } : {}) });
      return { ok: true, repo: ctx.repoKey, prs: (Array.isArray(data) ? data : []).filter((p) => p.headRef === branch).map((p) => ({ number: p.number, title: p.title, url: p.url, state: p.state })) };
    } catch (e) {
      if (e instanceof ForgeRateLimitedError) return { rateLimited: true };
      throw e;
    }
  };
}
