// Small text helpers shared by the research engine and its source adapters (no I/O).
import { convert } from "html-to-text";

export const collapse = (s) => String(s ?? "").replace(/\s+/g, " ").trim();
export const isoDay = (v) => (typeof v === "string" && /^\d{4}-\d{2}-\d{2}/.test(v) ? v.slice(0, 10) : "");
export const htmlText = (html) =>
  convert(html, { wordwrap: false, selectors: [{ selector: "img", format: "skip" }, { selector: "script", format: "skip" }, { selector: "style", format: "skip" }, { selector: "a", options: { ignoreHref: false } }] });

const DAY_MS = 24 * 60 * 60 * 1000;
/** The start of a "last N days" window: epoch milliseconds. */
export const windowStart = (now, days) => now - days * DAY_MS;
/** YYYY-MM-DD (UTC) of an epoch-millisecond instant. */
export const ymd = (ms) => new Date(ms).toISOString().slice(0, 10);
/** What a source says about a window it was given: it filtered itself ("provider"), the answer was cut here ("filtered"), or it can't ("not-supported"). */
export const APPLIED = Object.freeze({ provider: "provider", filtered: "filtered", none: "not-supported" });
