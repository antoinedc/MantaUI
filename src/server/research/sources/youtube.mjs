// youtube — video search and captions through TranscriptAPI (when configured), falling back to YouTube's keyless InnerTube endpoints.
// No audio is downloaded and nothing is transcribed here.
//
//   search      POST youtubei/v1/search with the WEB client: title, channel, views, duration and the relative "3 days ago" (an APPROXIMATE
//               date). The upload-date filter nearest to `days` (today / week / month / year) is applied by YouTube; a finer window is
//               filtered here on the relative date.
//   transcript  POST youtubei/v1/player with the ANDROID client → the caption tracks → the timed-text XML of the best track (manual English,
//               else auto-generated English, else the first), rendered with a `[mm:ss]` marker at least every 30 seconds. The WEB page's
//               caption address returns 0 bytes without a token; the ANDROID client's does not.
//
// YouTube decides per request whether a box looks like a bot: `LOGIN_REQUIRED` / "confirm you're not a bot" is `blocked` (the honest answer —
// on 2026-12-09 it blocked most videos from the dev box), a video with no caption track is `empty`. The client names and versions live in ONE
// constant, `INNERTUBE`. Box-wide throttles: 10 searches and 20 player calls a minute; a queue longer than 3 is a refusal.
import { ResearchError } from "../transport.mjs";
import { statusOf } from "../status.mjs";
import { APPLIED, collapse, windowStart, ymd } from "./util.mjs";

export const INNERTUBE = Object.freeze({
  searchUrl: "https://www.youtube.com/youtubei/v1/search?prettyPrint=false",
  playerUrl: "https://www.youtube.com/youtubei/v1/player?prettyPrint=false",
  web: Object.freeze({ clientName: "WEB", clientVersion: "2.20260101.00.00", hl: "en", gl: "US" }),
  android: Object.freeze({ clientName: "ANDROID", clientVersion: "20.10.38", androidSdkVersion: 30, hl: "en", gl: "US" }),
  androidUserAgent: "com.google.android.youtube/20.10.38 (Linux; U; Android 11) gzip",
});

const RESULTS_MAX = 10;
const MARKER_EVERY_MS = 30_000;
const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;
export const TRANSCRIPT_KEY = "TRANSCRIPT_API_KEY";
export const TRANSCRIPT_ROUTE = "TranscriptAPI";
const DIRECT_ROUTE = "YouTube direct";
export const youtubeWatchUrl = (id) => `https://www.youtube.com/watch?v=${id}`;
const TIMEDTEXT = { host: "www.youtube.com", path: "/api/timedtext" };
const BOT_WALL = "YouTube asked this box to sign in to confirm it isn't a bot, so the transcript can't be read from here; the video's title and channel are in the search result";
const DAY_MS = 24 * 60 * 60 * 1000;
const UNIT_MS = { second: 1000, minute: 60_000, hour: 3_600_000, day: DAY_MS, week: 7 * DAY_MS, month: 30 * DAY_MS, year: 365 * DAY_MS };

// upload-date filter (`params` of the search): the smallest one that covers `days`, and whether it is exactly that span
const FILTERS = [[1, "EgIIAg==", "today"], [7, "EgIIAw==", "week"], [30, "EgIIBA==", "month"], [365, "EgIIBQ==", "year"]];

/** The video id of a watch / youtu.be / shorts address, or null. */
export function youtubeVideoId(url) {
  let u;
  try {
    u = new URL(String(url));
  } catch {
    return null;
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") return null;
  const host = u.hostname.toLowerCase().replace(/^(www|m)\./, "");
  let id = null;
  if (host === "youtube.com" && u.pathname === "/watch") id = u.searchParams.get("v");
  else if (host === "youtube.com") id = /^\/shorts\/([^/]+)\/?$/.exec(u.pathname)?.[1] ?? null;
  else if (host === "youtu.be") id = /^\/([^/]+)\/?$/.exec(u.pathname)?.[1] ?? null;
  return id && VIDEO_ID_RE.test(id) ? id : null;
}

const text = (t) => collapse(t?.simpleText ?? (Array.isArray(t?.runs) ? t.runs.map((r) => r?.text ?? "").join("") : ""));

/** The approximate epoch-millisecond instant of "3 days ago" / "Streamed 2 weeks ago" (a month is 30 days), or null. */
export function relativeInstant(label, nowMs) {
  const m = /(\d+)\s+(second|minute|hour|day|week|month|year)s?\s+ago/i.exec(String(label ?? ""));
  return m ? nowMs - Number(m[1]) * UNIT_MS[m[2].toLowerCase()] : null;
}

const viewCount = (label) => {
  const m = /^([\d,]+)\s+views?$/i.exec(label);
  if (m) return Number(m[1].replace(/,/g, ""));
  return /^no views$/i.test(label) ? 0 : undefined;
};

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
const decodeEntities = (s) => s.replace(/&(?:#x([0-9a-f]+)|#(\d+)|(amp|lt|gt|quot|apos));/gi, (_, hex, dec, name) => (name ? ENTITIES[name.toLowerCase()] : String.fromCodePoint(hex ? parseInt(hex, 16) : Number(dec))));

/** `[{ at, text }]` (at in milliseconds) from YouTube's timed-text XML (format `srv3`: `<p t="ms" d="ms">…</p>`). */
export function parseTranscript(xml) {
  const cues = [];
  for (const m of String(xml ?? "").matchAll(/<p\b[^>]*\bt="(\d+)"[^>]*>([\s\S]*?)<\/p>/g)) {
    const line = collapse(decodeEntities(m[2].replace(/<[^>]+>/g, "")));
    if (line) cues.push({ at: Number(m[1]), text: line });
  }
  return cues;
}

const stamp = (ms) => {
  const s = Math.floor(ms / 1000);
  const h = Math.floor(s / 3600);
  const mm = String(Math.floor((s % 3600) / 60)).padStart(h > 0 ? 2 : 1, "0");
  return `[${h > 0 ? `${h}:` : ""}${mm}:${String(s % 60).padStart(2, "0")}]`;
};

/** The cues as text with a `[mm:ss]` marker at the start and then at least every 30 seconds. */
export function formatTranscript(cues) {
  const lines = [];
  let markedAt = -Infinity;
  for (const cue of cues) {
    if (cue.at - markedAt >= MARKER_EVERY_MS) {
      lines.push(`${stamp(cue.at)} ${cue.text}`);
      markedAt = cue.at;
    } else {
      lines[lines.length - 1] += ` ${cue.text}`;
    }
  }
  return lines.join("\n");
}

/** The caption track to read — manual English, else auto-generated English, else the first — and a phrase saying which. */
export function pickTrack(tracks) {
  const isEn = (t) => /^en(-|$)/i.test(t?.languageCode ?? "");
  const manual = tracks.find((t) => isEn(t) && t.kind !== "asr");
  const auto = tracks.find((t) => isEn(t) && t.kind === "asr");
  const track = manual ?? auto ?? tracks[0];
  if (!track) return null;
  const language = text(track.name) || track.languageCode || "unknown language";
  return { track, language: track.kind === "asr" && !/auto-generated/i.test(language) ? `${language} (auto-generated)` : language };
}

/** The timed-text address of a track when it is YouTube's own (https, www.youtube.com/api/timedtext), as the `srv3` format; else null. */
export function captionUrl(baseUrl) {
  try {
    const u = new URL(baseUrl);
    if (u.protocol !== "https:" || u.hostname !== TIMEDTEXT.host || u.pathname !== TIMEDTEXT.path) return null;
    // the address is signed: keep it byte for byte, only adding the format when it names none
    return u.searchParams.get("fmt") === "srv3" ? baseUrl : `${baseUrl}&fmt=srv3`;
  } catch {
    return null;
  }
}

export function createYoutube(kit) {
  const searchRun = kit.makeThrottle({ limit: 10, interval: 60_000, strict: true })((fn) => fn());
  const playerRun = kit.makeThrottle({ limit: 20, interval: 60_000, strict: true })((fn) => fn());
  const post = (url, body, headers = {}) => kit.hop({ url, method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json", ...headers }, body: JSON.stringify(body), deadlineAt: kit.deadline(), bytesLeft: 4 * 1024 * 1024 });

  async function directSearch(query, filter) {
    const body = { context: { client: INNERTUBE.web }, query, ...(filter ? { params: filter[1] } : {}) };
    const res = await kit.throttled(searchRun, "YouTube search is limited to 10 a minute here; try again in a moment", () => post(INNERTUBE.searchUrl, body));
    if (res.status !== 200) throw kit.httpError(`YouTube answered with status ${res.status}`, res);
    const json = kit.parseJson(res.body.toString("utf-8"), "YouTube");
    const sections = json?.contents?.twoColumnSearchResultsRenderer?.primaryContents?.sectionListRenderer?.contents;
    if (!Array.isArray(sections)) throw new ResearchError("YouTube's answer wasn't understood", "failed");
    return sections
      .flatMap((s) => s?.itemSectionRenderer?.contents ?? [])
      .map((i) => i?.videoRenderer)
      .filter((v) => v && VIDEO_ID_RE.test(v.videoId ?? ""))
      .map((v) => ({ videoId: v.videoId, title: text(v.title), channelTitle: text(v.ownerText), lengthText: text(v.lengthText), publishedTimeText: text(v.publishedTimeText), viewCountText: text(v.viewCountText) }));
  }

  // Single-hop: never forward the credential through redirects, never echo a provider's error body.
  async function hosted(key, endpoint, params) {
    const url = `https://transcriptapi.com/api/v2/youtube/${endpoint}?${new URLSearchParams(params)}`;
    const res = await kit.hop({ url, headers: { Authorization: `Bearer ${key}`, Accept: "application/json" }, deadlineAt: kit.deadline(), bytesLeft: 4 * 1024 * 1024 });
    const body = res.body.toString("utf-8");
    if (res.status === 402) throw new ResearchError("TranscriptAPI has no credits available (check the account's plan and balance)", "rate-limited");
    if (res.status === 404 && endpoint === "transcript" && /^\s*\{/.test(body)) {
      const { code } = kit.parseJson(body, TRANSCRIPT_ROUTE) ?? {};
      if (code === "no_captions") return null;
      if (code === "age_restricted") throw new ResearchError("TranscriptAPI cannot read captions for this age-restricted video", "blocked");
      if (code === "live_not_started") throw new ResearchError("The live video has not aired yet", "failed");
      if (code === "video_unavailable") throw new ResearchError("TranscriptAPI could not retrieve this video", "failed");
    }
    if (res.status !== 200) throw kit.httpError(`TranscriptAPI answered with status ${res.status}`, res);
    return kit.parseJson(body, TRANSCRIPT_ROUTE);
  }

  async function withFallback(primary, fallback) {
    const key = (await kit.resolveSecrets([TRANSCRIPT_KEY])).get(TRANSCRIPT_KEY)?.trim();
    let issue;
    if (key) {
      try {
        return { ...(await primary(key)), route: TRANSCRIPT_ROUTE };
      } catch (e) {
        if (!(e instanceof ResearchError) || statusOf(e) === "refused") throw e;
        issue = e;
      }
    }
    const reason = issue ? `TranscriptAPI ${statusOf(issue)}: ${issue.message}` : "TranscriptAPI not configured";
    try {
      const result = await fallback();
      return { ...result, route: DIRECT_ROUTE, note: [result.note, `${reason}; used YouTube direct`].filter(Boolean).join(". ") };
    } catch (e) {
      if (!(e instanceof ResearchError) || statusOf(e) === "refused") throw e;
      throw new ResearchError(`${reason}; YouTube direct ${statusOf(e)}: ${e.message}`, statusOf(issue ?? e));
    }
  }

  async function search(query, { days } = {}) {
    const filter = days ? (FILTERS.find(([span]) => days <= span) ?? FILTERS.at(-1)) : null;
    const answer = await withFallback(async (key) => {
      const json = await hosted(key, "search", { q: query, type: "video", ...(filter ? { upload_date: filter[2] } : {}) });
      if (!Array.isArray(json?.results)) throw new ResearchError("TranscriptAPI's search answer wasn't understood", "failed");
      const videos = json.results.filter((v) => typeof v?.videoId === "string" && VIDEO_ID_RE.test(v.videoId));
      if (json.results.length && !videos.length) throw new ResearchError("TranscriptAPI returned no readable video results", "failed");
      return { videos, ...(json.has_more ? { note: "Only the first search page was requested" } : {}) };
    }, async () => ({ videos: await directSearch(query, filter) }));
    const now = kit.now();
    let results = answer.videos.slice(0, RESULTS_MAX).map((v) => {
      const published = collapse(v.publishedTimeText);
      const at = relativeInstant(published, now);
      const viewsText = collapse(v.viewCountText);
      const views = viewCount(viewsText);
      return {
        title: collapse(v.title), url: youtubeWatchUrl(v.videoId), channel: collapse(v.channelTitle), duration: collapse(v.lengthText),
        ...(published ? { publishedText: published } : {}),
        ...(at !== null ? { date: ymd(at) } : {}),
        ...(views !== undefined ? { engagement: { views }, engagementAsOf: "live" } : viewsText ? { viewsText } : {}),
      };
    });
    const notes = [];
    let applied;
    if (days) {
      applied = APPLIED.provider;
      if (days !== filter[0]) {
        // a window between YouTube's own buckets: cut here on the relative date, which is approximate
        applied = APPLIED.filtered;
        const from = ymd(windowStart(now, days));
        const undated = results.filter((r) => !r.date).length;
        results = results.filter((r) => r.date && r.date >= from);
        if (undated > 0) notes.push(`${undated} video${undated === 1 ? "" : "s"} had no upload date, so ${undated === 1 ? "it" : "they"} could not be placed in the last ${days} days and ${undated === 1 ? "was" : "were"} left out`);
      }
    }
    notes.unshift("Dates are approximate (YouTube gives only \"3 days ago\")");
    return { results, route: answer.route, ...(applied ? { applied } : {}), ...(notes.length > 1 ? { status: "partial" } : {}), note: [...notes, answer.note].filter(Boolean).join(". ") };
  }

  /**
   * The transcript of one video: `{ title, channel, language, date?, text }`, or `{ empty: true, title, channel }` when it has no caption track.
   * Throws a ResearchError: `blocked` (YouTube's bot wall, or an empty caption file), `failed` (the video can't be played, an unreadable answer).
   */
  async function directTranscript(videoId) {
    const res = await kit.throttled(playerRun, "YouTube transcripts are limited to 20 a minute here; try again in a moment", () => post(INNERTUBE.playerUrl, { context: { client: INNERTUBE.android }, videoId }, { "User-Agent": INNERTUBE.androidUserAgent }));
    if (res.status !== 200) throw kit.httpError(`YouTube answered with status ${res.status}`, res);
    const player = kit.parseJson(res.body.toString("utf-8"), "YouTube");
    const play = player?.playabilityStatus;
    if (play?.status === "LOGIN_REQUIRED" || /not a bot|sign in/i.test(play?.reason ?? "")) throw new ResearchError(BOT_WALL, "blocked");
    if (play?.status !== "OK") throw new ResearchError(`This video can't be played${play?.reason ? ` (${collapse(play.reason).slice(0, 150)})` : ""}`, "failed");
    const details = player.videoDetails ?? {};
    const title = collapse(details.title ?? "") || null;
    const channel = collapse(details.author ?? "") || null;
    const date = (player.microformat?.playerMicroformatRenderer?.publishDate ?? "").slice(0, 10);
    const tracks = player.captions?.playerCaptionsTracklistRenderer?.captionTracks;
    const picked = Array.isArray(tracks) ? pickTrack(tracks) : null;
    if (!picked) return { empty: true, title, channel };
    const url = captionUrl(picked.track.baseUrl);
    if (!url) throw new ResearchError("YouTube's caption address wasn't understood", "failed");
    const caption = await kit.getResponse(url);
    if (caption.status !== 200) throw kit.httpError(`YouTube's captions answered with status ${caption.status}`, caption);
    if (caption.body.length === 0) throw new ResearchError("YouTube returned an empty caption file (it wants a sign-in from this box)", "blocked");
    const cues = parseTranscript(caption.body.toString("utf-8"));
    if (cues.length === 0) throw new ResearchError("YouTube's captions had no readable text", "failed");
    return { title, channel, language: picked.language, ...(/^\d{4}-\d{2}-\d{2}$/.test(date) ? { date } : {}), text: formatTranscript(cues) };
  }

  async function transcript(videoId) {
    if (!VIDEO_ID_RE.test(videoId)) throw new ResearchError("That isn't a YouTube video address", "refused");
    return withFallback(async (key) => {
      const answer = await hosted(key, "transcript", { video_url: videoId, send_metadata: "true" });
      if (answer === null) return { empty: true };
      if (answer?.video_id !== videoId || !Array.isArray(answer.transcript)) throw new ResearchError("TranscriptAPI's caption answer wasn't understood", "failed");
      const title = collapse(answer.metadata?.title) || null;
      const channel = collapse(answer.metadata?.author_name) || null;
      if (!answer.transcript.length) return { empty: true, title, channel };
      const cues = answer.transcript.flatMap((c) => Number.isFinite(c?.start) && c.start >= 0 && typeof c.text === "string" && c.text.trim() ? [{ at: c.start * 1000, text: collapse(c.text) }] : []);
      if (!cues.length) throw new ResearchError("TranscriptAPI's captions had no readable text", "failed");
      const partial = cues.length < answer.transcript.length;
      return { title, channel, language: collapse(answer.language) || "unknown language", text: formatTranscript(cues), ...(partial ? { status: "partial", note: "Some captions could not be read" } : {}) };
    }, () => directTranscript(videoId));
  }

  return { id: "youtube", search, transcript };
}
