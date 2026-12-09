// github — GitHub's REST search: repositories (no key needed). Code search for SKILL.md files needs a shared GITHUB_TOKEN (GitHub refuses
// unauthenticated code search) and belongs to the Architect's `skills` source (`skillFiles`), not to everyone's repository search.
// The token goes to api.github.com only and no redirect is ever followed.
import { ResearchError, BYTE_CAP, FETCH_DEADLINE_MS } from "../transport.mjs";
import { APPLIED, collapse, windowStart, ymd } from "./util.mjs";

const GITHUB_API = "https://api.github.com/search/";
// The shared token may see private and internal repositories; this lane is labelled outside and its answers go into a box-wide cache, so anything
// GitHub says isn't public is dropped before it is returned or cached (GitHub always sets `private` / `visibility`; only an explicit non-public is dropped).
const isPublic = (repo) => repo?.private !== true && (repo?.visibility === undefined || repo.visibility === "public");
const LIMIT = "GitHub's search limit was reached; wait a minute, or use the built-in websearch with site:github.com";

export function createGithub(kit) {
  const run = kit.makeThrottle({ limit: 10, interval: 60_000, strict: true })((fn) => fn());

  async function get(path, params, token) {
    const url = `${GITHUB_API}${path}?${params}`;
    const headers = { Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", ...(token ? { Authorization: `Bearer ${token}` } : {}) };
    const res = await kit.throttled(run, LIMIT, () => kit.hop({ url, headers, deadlineAt: kit.now() + FETCH_DEADLINE_MS, bytesLeft: BYTE_CAP }));
    const text = res.body.toString("utf-8");
    if (res.status === 401 && token) return get(path, params, null); // a stale token must not break the search
    if (res.status === 429 || (res.status === 403 && (res.headers["x-ratelimit-remaining"] === "0" || res.headers["retry-after"] || /rate limit/i.test(text)))) {
      throw new ResearchError(LIMIT, "rate-limited");
    }
    if (res.status === 422) throw new ResearchError("GitHub rejected the search; simplify the query", "failed");
    if (res.status !== 200) throw kit.httpError(`GitHub answered with status ${res.status}`, res);
    try {
      const json = JSON.parse(text);
      if (!Array.isArray(json?.items)) throw new Error("no items list");
      return json.items;
    } catch {
      throw new ResearchError("GitHub's answer wasn't understood", "failed");
    }
  }

  async function token() {
    try {
      return (await kit.resolveSecrets(["GITHUB_TOKEN"])).get("GITHUB_TOKEN") ?? null; // optional: an unreadable store just means no token
    } catch {
      return null;
    }
  }

  return {
    id: "github",
    async search(query, { days } = {}) {
      // a window is `pushed:>=<day>`: repositories with a push inside it
      const q = days ? `${query} pushed:>=${ymd(windowStart(kit.now(), days))}` : query;
      const repos = await get("repositories", `q=${encodeURIComponent(q)}&per_page=10`, await token());
      return {
        ...(days ? { applied: APPLIED.provider } : {}),
        results: repos.filter(isPublic).slice(0, 10).map((r) => ({
          title: r.full_name ?? null,
          url: r.html_url ?? null,
          stars: r.stargazers_count ?? 0,
          pushed: String(r.pushed_at ?? "").slice(0, 10),
          license: r.license?.spdx_id && r.license.spdx_id !== "NOASSERTION" ? r.license.spdx_id : (r.license?.name ?? null),
          description: r.description ? collapse(r.description).slice(0, 300) : null,
        })),
      };
    },
    /** SKILL.md files on GitHub matching `query`, for the Architect's `skills` source: `{ results, note? }`. Needs the shared GITHUB_TOKEN. */
    async skillFiles(query) {
      const t = await token();
      if (!t) return { results: [] }; // optional: without a shared GITHUB_TOKEN GitHub refuses code search, and the skills index stands alone
      try {
        const files = await get("code", `q=${encodeURIComponent(`${query} filename:SKILL.md`)}&per_page=8`, t);
        return {
          results: files.filter((f) => isPublic(f.repository)).slice(0, 8).map((f) => ({
            title: `${f.repository?.full_name ?? "?"} — ${f.path ?? f.name ?? "?"}`,
            url: f.html_url ?? null,
            description: f.repository?.description ? collapse(f.repository.description).slice(0, 300) : null,
          })),
        };
      } catch {
        return { results: [], failed: true, note: "Code search for SKILL.md files on GitHub failed; only the skills index is listed." };
      }
    },
  };
}
