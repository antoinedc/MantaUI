// forgePulls.mjs — one forge question for the topics' links: the pull requests (any state) whose head is a branch. The forge pieces are passed in so a test
// can answer for them; nothing here keeps a token or writes to the forge.
import { ForgeRateLimitedError } from "../forge/index.mjs";

/**
 * @param {{ resolveRepoTarget: (target: { remoteUrl: string }) => Promise<any>, remoteOf: (cwd: string) => Promise<string|null> }} deps
 * @returns {(a: { cwd: string, branch: string }) => Promise<{ ok: true, prs: { number: number, title: string, url: string, state: string }[] } | { ok: false, reason: string } | { rateLimited: true }>}
 */
export function createForgePulls({ resolveRepoTarget, remoteOf }) {
  return async function forgePulls({ cwd, branch }) {
    const remote = await remoteOf(cwd);
    if (!remote) return { ok: false, reason: "no_remote" };
    const ctx = await resolveRepoTarget({ remoteUrl: remote });
    if (ctx.error) return { ok: false, reason: ctx.error };
    try {
      const { data } = await ctx.adapter.listPullRequests(ctx.repo, { state: "all", head: branch });
      return { ok: true, prs: (Array.isArray(data) ? data : []).filter((p) => p.headRef === branch).map((p) => ({ number: p.number, title: p.title, url: p.url, state: p.state })) };
    } catch (e) {
      if (e instanceof ForgeRateLimitedError) return { rateLimited: true };
      throw e;
    }
  };
}
