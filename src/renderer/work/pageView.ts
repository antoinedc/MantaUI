// A page artifact as words and rules (HTML artifacts step 1, spec docs/superpowers/specs/2026-12-20-html-artifacts-proposal.md §2, §4.A, §4.D). Pure: what the frame may tell the app, what the page bar
// and the band say, and how the person's note is framed for the agent.

import type { ArtifactFeedbackSent, ArtifactFeedbackTarget, ArtifactPage } from "../../shared/workTypes";

/** The one message a page's frame may send: `{ open: <address> }`. Anything else, or an address that is not http(s), is nothing (dropped, never an error: a page can send what it likes). */
export function linkFromFrameMessage(data: unknown): string | null {
  if (data === null || typeof data !== "object" || Array.isArray(data)) return null;
  const keys = Object.keys(data);
  if (keys.length !== 1 || keys[0] !== "open") return null;
  const raw = (data as { open: unknown }).open;
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 2048) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  return url.protocol === "https:" || url.protocol === "http:" ? url.href : null;
}

const FRAME_PATH = /^\/(?:artifact-pages|widgets)\/[0-9a-f]{64}\/?$/;
/**
 * Where the frame loads a page or widget from: the address the app is connected to (`serverUrl`), not the one the box wrote. A box can answer at several addresses and writes its published one, while the
 * desktop's frame guard (`main/windowSecurity.ts`) lets a frame load only from the paired address: any other was refused without a word and the page never opened. Anything that isn't a box page is left as it is.
 */
export function frameAddress(src: string, serverUrl: string): string {
  try {
    const page = new URL(src);
    return FRAME_PATH.test(page.pathname) ? new URL(page.pathname, new URL(serverUrl).origin).href : src;
  } catch {
    return src;
  }
}

/** The tallest an inline frame is ever drawn, whatever a page claims (a page can say any number: its script is its own). Past it the frame scrolls inside; ⤢ shows the whole page. */
export const FRAME_MAX_HEIGHT = 6000;
/** The shortest: a page that reports nothing (an empty body) still leaves a card you can see. */
export const FRAME_MIN_HEIGHT = 32;

/**
 * The other message a page's frame may send (inline HTML, HTML artifacts step 2): `{ height: <px> }`, the content's height. Exactly that shape: one key, a finite number of at least 0.
 * The number is a claim, never trusted: it is taken up to a whole number and held between `FRAME_MIN_HEIGHT` and `FRAME_MAX_HEIGHT`. Anything else is nothing (dropped without a word).
 */
export function heightFromFrameMessage(data: unknown): number | null {
  if (data === null || typeof data !== "object" || Array.isArray(data)) return null;
  const keys = Object.keys(data);
  if (keys.length !== 1 || keys[0] !== "height") return null;
  const raw = (data as { height: unknown }).height;
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) return null;
  return Math.min(FRAME_MAX_HEIGHT, Math.max(FRAME_MIN_HEIGHT, Math.ceil(raw)));
}

export const versionLabel = (version: number): string => `v${version}`;

const time = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });
const day = new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short" });

/** "just now" / "25 min ago" / "2 h ago" / "yesterday" / "18 Dec": the version menu's small line. */
export function agoText(at: number, now: number): string {
  const min = Math.max(0, Math.round((now - at) / 60_000));
  if (min < 1) return "just now";
  if (min < 60) return `${min} min ago`;
  if (min < 24 * 60) return `${Math.round(min / 60)} h ago`;
  const days = new Date(now).setHours(0, 0, 0, 0) - new Date(at).setHours(0, 0, 0, 0);
  return days <= 24 * 3_600_000 ? "yesterday" : day.format(at);
}

/** The panel's line under the title: "v3 · 25 min ago · from Product designer · task #212". */
export function pageSubtitle(page: Pick<ArtifactPage, "version">, row: { createdAt: number; agentName?: string; agent?: string; number?: number }, now: number): string {
  const who = row.agentName || row.agent;
  return [versionLabel(page.version), agoText(row.createdAt, now), who ? `from ${who}` : "", row.number != null ? `task #${row.number}` : ""].filter(Boolean).join(" · ");
}

/** The Share popover's outcome line: "Link copied. Anyone with it can open this copy of v3 until 27 Dec, 10:15 AM. Later versions don't change it." */
export function sharedText(version: number, expiresAt: number | null, copied: boolean): string {
  const until = expiresAt ? ` until ${day.format(expiresAt)}, ${time.format(expiresAt)}` : "";
  return `${copied ? "Link copied. " : "Couldn't copy the link: select it below. "}Anyone with it can open this copy of ${versionLabel(version)}${until}. Later versions don't change it.`;
}

/** Who the note goes to: "@product-designer · task #212", "@product-designer", or the chat it goes to. */
export function toLine(target: ArtifactFeedbackTarget, projectName: string): string {
  if (target.to === "chat") return "the conversation this page was made in";
  if (target.to === "project") return `the ${projectName} chat`;
  const who = target.agent ? `@${target.agent}` : "the agent";
  return target.number != null ? `${who} · task #${target.number}` : who;
}

/** The line under the box after a send: "Sent to @product-designer · task #212 with 3 pinned notes." plus what the box did with it. */
export function sentLine(target: ArtifactFeedbackTarget, projectName: string, sent: Pick<ArtifactFeedbackSent, "delivery"> | null, pinned = 0): string {
  const base = `Sent to ${toLine(target, projectName)}${pinned > 0 ? ` with ${pinned} pinned note${pinned === 1 ? "" : "s"}` : ""}`;
  if (!sent) return `${base}.`;
  if (sent.delivery === "continue") return `${base}. It started a new round.`;
  if (sent.delivery === "continue-pending") return `${base}. It will start a new round when the task's current step ends.`;
  return `${base}.`;
}

/**
 * The note as the agent reads it. It names the page, the version the person was looking at and the artifact, so the agent can deliver the next version under the same title; then the person's own words about the
 * whole page (when there are any) and the pinned notes (`pageNotesView.notesBlock`, when there are any): ONE message for the whole bundle.
 */
export function feedbackMessage(o: { title: string; shown: number; latest: number; artifactId: string; text: string; notes?: string }): string {
  const which = o.shown === o.latest ? versionLabel(o.shown) : `${versionLabel(o.shown)}, the latest is ${versionLabel(o.latest)}`;
  const head = `Feedback on the page "${o.title}" (${which}, artifact ${o.artifactId}). Deliver the next version with the same title.`;
  return [head, o.text.trim(), o.notes].filter((part) => part).join("\n\n");
}
