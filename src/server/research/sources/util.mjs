// Small text helpers shared by the research engine and its source adapters (no I/O).
import { convert } from "html-to-text";

export const collapse = (s) => String(s ?? "").replace(/\s+/g, " ").trim();
export const isoDay = (v) => (typeof v === "string" && /^\d{4}-\d{2}-\d{2}/.test(v) ? v.slice(0, 10) : "");
export const htmlText = (html) =>
  convert(html, { wordwrap: false, selectors: [{ selector: "img", format: "skip" }, { selector: "script", format: "skip" }, { selector: "style", format: "skip" }, { selector: "a", options: { ignoreHref: false } }] });
