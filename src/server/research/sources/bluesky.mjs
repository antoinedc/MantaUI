// bluesky — posts through the Bluesky AppView's public search (https://api.bsky.app/xrpc/app.bsky.feed.searchPosts, keyless; the
// `public.api.bsky.app` host answers 403): `sort=top` (the most engaged posts first), `limit=10`, and `since=<time>` for a window. Each post
// carries its text, handle, date and live likes, reposts, replies and quotes, and the address of the post on bsky.app. Only the query (and the
// window) goes out.
import { ResearchError } from "../transport.mjs";
import { APPLIED, collapse, windowStart } from "./util.mjs";

const SEARCH = "https://api.bsky.app/xrpc/app.bsky.feed.searchPosts";
const HANDLE_RE = /^[A-Za-z0-9][A-Za-z0-9.-]{0,252}$/;
const RKEY_RE = /^[A-Za-z0-9]{6,32}$/;
const count = (v) => (Number.isFinite(v) ? v : undefined);

export function createBluesky(kit) {
  return {
    id: "bluesky",
    async search(query, { days } = {}) {
      const since = days ? `&since=${encodeURIComponent(new Date(windowStart(kit.now(), days)).toISOString())}` : "";
      const res = await kit.getResponse(`${SEARCH}?q=${encodeURIComponent(query)}&sort=top&limit=10${since}`);
      if (res.status !== 200) throw kit.httpError(`Bluesky answered with status ${res.status}`, res);
      const json = kit.parseJson(res.body.toString("utf-8"), "Bluesky");
      if (!Array.isArray(json?.posts)) throw new ResearchError("Bluesky's answer wasn't understood", "failed");
      const results = json.posts.slice(0, 10).flatMap((p) => {
        const handle = p?.author?.handle;
        const rkey = typeof p?.uri === "string" ? p.uri.split("/").pop() : "";
        if (typeof handle !== "string" || !HANDLE_RE.test(handle) || !RKEY_RE.test(rkey)) return [];
        const engagement = {};
        for (const [key, value] of [["likes", p.likeCount], ["reposts", p.repostCount], ["replies", p.replyCount], ["quotes", p.quoteCount]]) if (count(value) !== undefined) engagement[key] = value;
        const day = typeof p.record?.createdAt === "string" && /^\d{4}-\d{2}-\d{2}/.test(p.record.createdAt) ? p.record.createdAt.slice(0, 10) : "";
        return [
          {
            title: `@${handle}`, // the display name is free text the author chose: not echoed
            url: `https://bsky.app/profile/${handle}/post/${rkey}`,
            author: `@${handle}`,
            ...(day ? { date: day } : {}),
            engagement,
            engagementAsOf: "live",
            snippet: collapse(p.record?.text).slice(0, 300),
          },
        ];
      });
      return { results, ...(days ? { applied: APPLIED.provider } : {}) };
    },
  };
}
