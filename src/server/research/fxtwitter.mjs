// fxtwitter.mjs — one X post through fxtwitter's public JSON API (https://api.fxtwitter.com/<user>/status/<id>, keyless).
//
// It answers from this box where x.com itself needs a login: the post's text, author, date, a quoted post, and its likes, reposts, replies,
// quotes and views (`views` is null on older posts). Used for two things: enriching the X posts an Exa search found with their counts and date
// (`sources/x.mjs`), and reading one post (`research_fetch` of a status address). The request is built only from a user name and a status id
// that already passed `STATUS_RE` — the id of a result the provider returned, never free text. Every request goes through `hop`.

import { ResearchError } from "./transport.mjs";
import { httpError } from "./status.mjs";

export const FX_ORIGIN = "https://api.fxtwitter.com/";
const STATUS_RE = /^https:\/\/(?:www\.|mobile\.)?(?:x|twitter)\.com\/([A-Za-z0-9_]{1,15})\/status\/(\d{5,25})(?:[/?#].*)?$/;

/** `{ user, id }` of an X status address, or null (a profile, a search, anything else). */
export function statusParts(url) {
  const m = STATUS_RE.exec(String(url ?? ""));
  return m ? { user: m[1], id: m[2] } : null;
}

const count = (v) => (Number.isFinite(v) ? v : undefined);
const day = (seconds) => (Number.isFinite(seconds) ? new Date(seconds * 1000).toISOString().slice(0, 10) : "");
const instant = (seconds) => (Number.isFinite(seconds) ? seconds * 1000 : null);

function shape(tweet) {
  const handle = typeof tweet?.author?.screen_name === "string" ? tweet.author.screen_name : null;
  const engagement = {};
  for (const [key, value] of [["likes", tweet.likes], ["reposts", tweet.retweets], ["replies", tweet.replies], ["quotes", tweet.quotes], ["views", tweet.views]]) {
    if (count(value) !== undefined) engagement[key] = value;
  }
  const quoted = tweet.quote && typeof tweet.quote.text === "string" ? { handle: tweet.quote.author?.screen_name ?? null, text: tweet.quote.text } : null;
  return { text: typeof tweet.text === "string" ? tweet.text : "", handle, name: typeof tweet.author?.name === "string" ? tweet.author.name : null, date: day(tweet.created_timestamp), createdAt: instant(tweet.created_timestamp), engagement, quoted };
}

/**
 * One post: `{ text, handle, name, date, createdAt (epoch ms, the full timestamp a window is compared on), engagement, quoted }`. Throws a ResearchError whose code says why: 404 → "failed" (deleted or
 * protected), 403 → blocked, 429 → rate-limited, an answer that isn't a post → failed.
 */
export async function fxLookup(hop, { user, id }, { deadlineAt }) {
  const res = await hop({ url: `${FX_ORIGIN}${user}/status/${id}`, headers: { Accept: "application/json" }, deadlineAt, bytesLeft: 512 * 1024 });
  if (res.status === 404) throw new ResearchError("That post wasn't found (it may be deleted or from a protected account)", "failed");
  if (res.status !== 200) throw httpError(`The X post reader answered with status ${res.status}`, res);
  let json;
  try {
    json = JSON.parse(res.body.toString("utf-8"));
  } catch {
    throw new ResearchError("The X post reader's answer wasn't understood", "failed");
  }
  if (!json?.tweet || typeof json.tweet !== "object") throw new ResearchError("The X post reader's answer wasn't understood", "failed");
  return shape(json.tweet);
}

/** The text a stored source holds for one post: who, when, the text, a quoted post, and the counts (as of now). */
export function renderTweet(post, url) {
  const lines = [`${post.name ? `${post.name} ` : ""}@${post.handle ?? "?"}${post.date ? ` · ${post.date}` : ""}`, url, "", post.text];
  if (post.quoted) lines.push("", `Quoted post${post.quoted.handle ? ` by @${post.quoted.handle}` : ""}: ${post.quoted.text}`);
  const e = post.engagement;
  const counts = ["likes", "reposts", "replies", "quotes", "views"].filter((k) => e[k] !== undefined).map((k) => `${e[k]} ${k}`);
  if (counts.length > 0) lines.push("", `${counts.join(", ")} (live, from the X post reader)`);
  return lines.join("\n");
}

