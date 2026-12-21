// reach.mjs — Reddit and X access for the Architect:
//   search = Brave Search's web API (its own index; the only keyed route that still returns Reddit and X — Exa dropped both in Dec 2026),
//            scoped with `site:`, read with the box's own key (BRAVE_SEARCH_API_KEY, Settings → Secrets); no key → `not-configured`, no request;
//   read   = the Jina reader (r.jina.ai), which renders pages a plain request can't (reddit blocks data-centre requests,
//            x.com needs JavaScript), ported from the agent-reach project's public route
//            (https://github.com/Panniantong/agent-reach, MIT; see THIRD_PARTY.md in this folder for the notice).
// Ported from agent-reach: the Jina page parser, the anti-bot / login-wall detection and the scope check.
// Not ported: the Python runtime, backends and browser.
//
// Copyright (c) 2025 Agent Eyes — MIT License. Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal in the Software without restriction,
// including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies
// of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:
// The above copyright notice and this permission notice shall be included in all copies or substantial portions of the
// Software. THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO
// THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR
// COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE,
// ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.

import { ResearchError } from "./transport.mjs";
import { isBlockPage, statusOfHttp } from "./status.mjs";

export const BRAVE_ENDPOINT = "https://api.search.brave.com/res/v1/web/search";
export const BRAVE_KEY = "BRAVE_SEARCH_API_KEY";
export const JINA_ORIGIN = "https://r.jina.ai/";
/** Provider hosts the generic fetch never reaches: only the dedicated adapters build a request to them. */
export const RESERVED_HOSTS = Object.freeze(["r.jina.ai", "api.search.brave.com", "s.jina.ai"]);
export const RESERVED_SENTENCE = "Use research_search, or a Reddit or X post address, instead";
export const UNREADABLE_SENTENCE = "X/Reddit didn't return readable content";
const DAY_MS = 24 * 60 * 60 * 1000;
const dayOf = (v) => (typeof v === "string" && /^\d{4}-\d{2}-\d{2}/.test(v) ? v.slice(0, 10) : "");
const ymd = (ms) => new Date(ms).toISOString().slice(0, 10);

export const SCOPES = Object.freeze({
  reddit: { name: "Reddit", query: "site:reddit.com", hosts: ["reddit.com"] },
  x: { name: "X", query: "(site:x.com OR site:twitter.com)", hosts: ["x.com", "twitter.com"] },
});

const hostIs = (host, base) => host === base || host.endsWith(`.${base}`);

/** Is a result's address inside the platform's scope? */
export function inScope(url, platform) {
  try {
    const u = new URL(url);
    return SCOPES[platform].hosts.some((h) => hostIs(u.hostname.toLowerCase(), h));
  } catch {
    return false;
  }
}

/** The request address of one Brave search, scoped to a platform; a window (`days`) is Brave's own date range, ending today (UTC). */
export function braveSearchUrl(query, platform, { limit = 10, days = 0, now = Date.now } = {}) {
  const u = new URL(BRAVE_ENDPOINT);
  u.searchParams.set("q", `${query} ${SCOPES[platform].query}`);
  u.searchParams.set("count", String(limit));
  u.searchParams.set("extra_snippets", "true");
  u.searchParams.set("result_filter", "web");
  u.searchParams.set("text_decorations", "false");
  if (days) u.searchParams.set("freshness", `${ymd(now() - days * DAY_MS)}to${ymd(now())}`);
  return u.toString();
}

/**
 * Search one platform through Brave Search. `kit` is the engine's toolbox (`hop`: the guarded transport's single request; `resolveSecrets`;
 * `deadline`). Returns `{ results, applied?, status?, note? }`: the in-scope results `{ title, url, date?, snippet, text }[]` (an out-of-scope
 * result is dropped); `text` is the description and extra snippets, which the Reddit adapter reads engagement from and stores part of.
 * No key → a `not-configured` error BEFORE any request. When Brave could not apply the site restriction, or nothing of the platform came back, the
 * answer is `partial` with a note — never a quiet "no results" (Brave's Reddit and X coverage is thinner than Google's). A window (`days`) is
 * Brave's own date range (`applied: "provider"`).
 */
export async function braveSearch(kit, query, platform, { limit = 10, days = 0, now = kit.now } = {}) {
  const scope = SCOPES[platform];
  const key = (await kit.resolveSecrets([BRAVE_KEY])).get(BRAVE_KEY)?.trim();
  if (!key) throw new ResearchError(`${scope.name} search needs a Brave Search key saved as ${BRAVE_KEY} in Settings → Secrets; no free search engine indexes Reddit or X any more`, "not-configured");
  const res = await kit.hop({ url: braveSearchUrl(query, platform, { limit, days, now }), headers: { Accept: "application/json", "X-Subscription-Token": key }, deadlineAt: kit.deadline(), bytesLeft: 2 * 1024 * 1024 });
  if (res.status === 401 || res.status === 403) throw new ResearchError(`Brave Search refused the key saved as ${BRAVE_KEY}; check it in Settings → Secrets`, "blocked");
  if (res.status === 402 || res.status === 429) throw new ResearchError("Brave's monthly credit or rate limit was reached; try again later or check the Brave plan", "rate-limited");
  if (res.status !== 200) throw new ResearchError(`Brave Search answered with status ${res.status}`, statusOfHttp(res.status));
  const json = kit.parseJson(res.body.toString("utf-8"), "Brave Search");
  const found = Array.isArray(json?.web?.results) ? json.web.results : [];
  const scoped = found.filter((it) => typeof it?.url === "string" && inScope(it.url, platform));
  const notes = [];
  const host = scope.hosts[0];
  if (json?.query?.search_operators?.applied === false) notes.push(`Brave Search couldn't limit this search to ${host}, so results from other sites were dropped and coverage is thin`);
  if (scoped.length === 0) notes.push(`Brave Search returned nothing from ${host} for this query; coverage is thin, so that doesn't show nothing was posted there`);
  const results = scoped.slice(0, limit).map((it) => {
    const text = [it.description, ...(Array.isArray(it.extra_snippets) ? it.extra_snippets : [])].filter((t) => typeof t === "string" && t).join("\n");
    return { title: it.title ?? null, url: it.url, ...(dayOf(it.page_age) ? { date: dayOf(it.page_age) } : {}), snippet: text.replace(/\s+/g, " ").slice(0, 200), text };
  });
  return { results, ...(days ? { applied: "provider" } : {}), ...(notes.length > 0 ? { status: "partial", note: notes.join(". ") } : {}) };
}

// ---- reading a post through Jina ----

/** Canonicalise a Reddit or X post address; `{ platform, url }` or `{ error }`. Anything else is refused with zero provider calls. */
export function canonicalPost(input) {
  let u;
  try {
    u = new URL(String(input));
  } catch {
    return { error: "That isn't a valid address" };
  }
  const host = u.hostname.toLowerCase();
  const reddit = ["reddit.com", "www.reddit.com", "old.reddit.com"].includes(host);
  const x = ["x.com", "twitter.com", "www.x.com", "www.twitter.com", "mobile.twitter.com"].includes(host);
  if (!reddit && !x) return { error: null };
  const bad = { error: "Reddit and X posts must be post addresses (/r/<sub>/comments/<id>… or /<user>/status/<id>) with no query or fragment" };
  if (u.protocol !== "https:" || u.username || u.password || u.search || u.hash) return bad;
  if (reddit) {
    const m = /^\/r\/([A-Za-z0-9_]{2,21})\/comments\/([a-z0-9]{4,10})(?:\/[^/?#]*)?(?:\/([a-z0-9]{4,10}))?\/?$/i.exec(u.pathname);
    if (!m) return bad;
    return { platform: "reddit", url: `https://www.reddit.com${u.pathname.replace(/\/+$/, "")}` };
  }
  const m = /^\/([A-Za-z0-9_]{1,15})\/status\/(\d{5,25})\/?$/.exec(u.pathname);
  if (!m) return bad;
  return { platform: "x", url: `https://x.com/${m[1]}/status/${m[2]}` };
}

/** A Jina challenge / captcha response (high-confidence signs only). */
export function isAntibotPage(body) {
  if (isBlockPage(body)) return true;
  const sample = String(body ?? "").slice(0, 4096).toLowerCase();
  const captchaWarning = sample.includes("warning:") && sample.includes("requiring captcha");
  const challenge = ["title: just a moment...", "## performing security verification", "title: attention required! | cloudflare"].some((m) => sample.includes(m));
  const cloudflare = sample.includes("title: attention required! | cloudflare") && (sample.includes("ray id") || sample.includes("/cdn-cgi/challenge-platform/"));
  return (captchaWarning && challenge) || cloudflare;
}

/** The title, publish time and Markdown content of a Jina response. */
export function parseJina(body) {
  const text = String(body ?? "");
  const title = /^Title:\s*(.*)$/m.exec(text);
  const published = /^Published Time:\s*(.*)$/m.exec(text);
  const content = text.includes("Markdown Content:") ? text.split("Markdown Content:").slice(1).join("Markdown Content:") : text;
  return { title: title ? title[1].trim() : null, published: published ? published[1].trim() : null, text: content.trim() };
}

const WALL = "log\\s*in|sign\\s*in|join\\s+(?:now|linkedin)|登录|登入|注册|just a moment|prove your humanity|access denied|security verification|安全验证|验证码";
const LOGIN_ONLY = "(?:(?:please\\s+)?(?:log\\s*in|sign\\s*in)(?:\\s+to\\s+continue)?[.!?\\s]*|(?:请)?(?:登录|登入)(?:后继续|以继续)?[。！\\s]*)+";

/** Reject empty shells and clear login / challenge pages (not inline login links). */
export function isReadable({ title, text }) {
  const t = String(text ?? "").trim();
  const head = String(title ?? "").trim();
  if (!t || (t.length < 80 && t.toLowerCase() === head.toLowerCase())) return false;
  if (new RegExp(`^(?:${WALL})(?:\\s*[-|·:].*)?$`, "i").test(head)) return false;
  return !new RegExp(`^${LOGIN_ONLY}$`, "i").test(t);
}

/** A clear login / challenge page (the post is behind a wall), as opposed to an empty shell. */
export function isLoginWall({ title, text }) {
  const head = String(title ?? "").trim();
  return new RegExp(`^(?:${WALL})(?:\\s*[-|·:].*)?$`, "i").test(head) || new RegExp(`^${LOGIN_ONLY}$`, "i").test(String(text ?? "").trim());
}

/**
 * Read one canonical post through Jina. The URL must already have passed `canonicalPost` (the only caller builds the
 * request from validated components). `{ title, published, text }` or throws the fixed "didn't return readable content".
 */
export async function jinaRead(hop, canonicalUrl, { deadlineAt, bytesLeft }) {
  const res = await hop({ url: `${JINA_ORIGIN}${canonicalUrl}`, headers: { Accept: "text/plain" }, deadlineAt, bytesLeft });
  const body = res.body.toString("utf-8");
  // a block page may come back as HTTP 200 (Reddit's "You've been blocked by network security"): it is never the post, so nothing is stored
  if (isAntibotPage(body)) throw new ResearchError(UNREADABLE_SENTENCE, "blocked");
  if (res.status !== 200) throw new ResearchError(UNREADABLE_SENTENCE, statusOfHttp(res.status));
  const page = parseJina(body);
  if (!isReadable(page)) throw new ResearchError(UNREADABLE_SENTENCE, isLoginWall(page) ? "blocked" : "failed");
  return page;
}
