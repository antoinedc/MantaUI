// links.mjs — the pull-request links of a topic (consolidated work, spec §3, decided). For each finished piece of work of a topic that has a branch, ask the
// forge ONCE for the pull requests whose head is that branch (`state=all`) and keep the answer (`topic_link`, source "forge"); ask again at most every ten
// minutes while the topic is not Done, and once more at Done. A rate-limit answer keeps what is cached. URLs an agent put in its own report are kept
// apart (source "report") and are never read as "live". No forge, no push → no link: nothing is invented.
const REFRESH_MS = 10 * 60_000;
const PER_SWEEP = 5;
const URL_RE = /https?:\/\/[^\s<>()"'`\]]+/g;
const PR_URL_RE = /\/(?:pull|pulls|merge_requests)\/\d+/;
const clip = (s, n) => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, n);

/** The distinct URLs in a text, trailing punctuation removed. */
export function urlsIn(text) {
  const out = [];
  for (const raw of String(text ?? "").match(URL_RE) ?? []) {
    const u = raw.replace(/[.,;:!?]+$/, "");
    if (!out.includes(u)) out.push(u);
  }
  return out;
}

/** `promise`, or a rejection after `ms` (the timer never outlives the answer). */
function within(promise, ms) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("the forge did not answer in time")), ms);
    promise.then(
      (v) => (clearTimeout(t), resolve(v)),
      (e) => (clearTimeout(t), reject(e)),
    );
  });
}

export function createLinks({ core, d }) {
  const { live } = core;
  let busy = false;

  /** The finished jobs of a topic. */
  async function jobsOf(topicId) {
    const idx = await core.jobIndex();
    const ids = live.jobsOfTopic(topicId).map((r) => r.job_id);
    return [...new Map(ids.map((id) => idx.resolve(id)).filter(Boolean).map((j) => [j.id, j])).values()];
  }

  /**
   * Refresh one topic's links. `final` marks the check at Done (made once). A forge that can't be asked (rate limit, not connected) changes nothing.
   * @param {string} topicId
   * @param {{ final?: boolean, budgetMs?: number }} [o]
   */
  async function refresh(topicId, { final = false, budgetMs = 20_000 } = {}) {
    const work = (await jobsOf(topicId)).filter((j) => Number.isFinite(j.finishedAt));
    const heads = [...new Map(work.filter((j) => typeof j.branch === "string" && j.branch).map((j) => [`${j.worktree ?? j.parentDirectory ?? ""}\u0000${j.branch}`, { cwd: j.worktree ?? j.parentDirectory ?? null, branch: j.branch }])).values()].filter((h) => h.cwd);
    let rateLimited = false;
    let asked = 0;
    const found = [];
    for (const h of heads) {
      let r;
      try {
        r = await within(d.forgePulls({ cwd: h.cwd, branch: h.branch }), budgetMs);
      } catch (e) {
        core.warnOnce(`links:${h.branch}`, "[topics] a pull request couldn't be looked up:", e?.message ?? e);
        rateLimited = true; // an unanswered question keeps what is cached, like a rate limit
        continue;
      }
      if (r?.rateLimited) {
        rateLimited = true;
        continue;
      }
      if (!r?.ok) continue; // no forge, not connected, nothing pushed: no link
      asked++;
      for (const pr of r.prs ?? []) if (pr?.url) found.push({ kind: "pr", url: pr.url, label: clip(`#${pr.number ?? ""} ${pr.title ?? ""}`, 120) });
    }
    if (asked > 0 && !rateLimited) live.replaceLinks(topicId, "forge", found);
    const reportUrls = [];
    for (const j of work) for (const u of urlsIn(j.result)) if (!reportUrls.some((x) => x.url === u) && !found.some((x) => x.url === u)) reportUrls.push({ kind: PR_URL_RE.test(u) ? "pr" : "url", url: u, label: "Link in the agent's report" });
    live.replaceLinks(topicId, "report", reportUrls.slice(0, 10));
    // a check that could not be made is not "done once": the next pass asks again
    live.setLinkCheck(topicId, core.now(), final && !rateLimited);
    return { rateLimited, asked };
  }

  /** Refresh the topics that are due (never more than a few a pass). */
  async function sweep() {
    if (busy) return 0;
    busy = true;
    try {
      let n = 0;
      for (const thread of live.threads()) {
        for (const topic of live.topicsOfThread(thread.key)) {
          if (n >= PER_SWEEP) return n;
          if (topic.outcomeSeenAt != null && core.now() - topic.outcomeSeenAt > 2 * 24 * 3600_000) continue; // Older
          const check = live.linkCheck(topic.id);
          const done = topic.doneAt != null;
          const due = !check || (done ? !check.final : core.now() - check.checked_at >= REFRESH_MS);
          if (!due || !live.jobsOfTopic(topic.id).length) continue;
          await refresh(topic.id, { final: done });
          n++;
        }
      }
      return n;
    } catch (e) {
      core.warnOnce(`links:sweep:${e?.message}`, "[topics] pull request links couldn't be refreshed:", e?.message ?? e);
      return 0;
    } finally {
      busy = false;
    }
  }

  return { refresh, sweep };
}
