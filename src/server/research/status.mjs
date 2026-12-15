// status.mjs — the honest outcome vocabulary of a research call (docs/specs/research-upgrade.md, "Data shape returned to agents").
//
// A failed search or fetch carries ONE of these statuses, so a model can tell "the source answered and nothing matched" (status `empty`, a
// success) from "the source never answered":
//   blocked        the provider refused this box (403 / a block or challenge page / a login wall)
//   rate-limited   a provider or box-wide limit was reached (HTTP 429, a quota)
//   not-configured a credential the route needs isn't set up
//   timeout        the provider didn't answer before the deadline
//   failed         the provider answered with an error or something unreadable
//   refused        Manta's own refusal (privacy check, turn cap, bad input, source switched off)
// Successful searches carry `ok | empty | partial`. The HTTP mapping lives here, in one place.

import { ResearchError } from "./transport.mjs";

export const FAILURE_STATUSES = Object.freeze(["blocked", "rate-limited", "not-configured", "timeout", "failed", "refused"]);
// codes older code paths raise, folded into the vocabulary
const LEGACY_CODES = Object.freeze({ "too-large": "failed", broken: "failed", unreadable: "failed", corrupt: "failed", "bad-input": "refused" });

/** The status a ResearchError carries (anything the vocabulary doesn't name is Manta's own refusal). */
export function statusOf(error) {
  const code = typeof error?.code === "string" ? error.code : "refused";
  if (FAILURE_STATUSES.includes(code)) return code;
  return LEGACY_CODES[code] ?? "refused";
}

/** A provider's block, challenge or login page (high-confidence signs only). Reddit answers its block page with HTTP 200 through Jina. */
export function isBlockPage(body) {
  const sample = String(body ?? "").slice(0, 4096).toLowerCase();
  return ["blocked by network security", "you've been blocked", "you have been blocked", "attention required! | cloudflare", "performing security verification", "title: just a moment"].some((m) => sample.includes(m));
}

/**
 * The failure status of an HTTP answer that wasn't a success: 401/403 → blocked (the provider refuses this box), 429 → rate-limited,
 * 408/504 → timeout, everything else (5xx, 404, 400…) → failed.
 */
export function statusOfHttp(status) {
  if (status === 401 || status === 403) return "blocked";
  if (status === 429) return "rate-limited";
  if (status === 408 || status === 504) return "timeout";
  return "failed";
}

/** A ResearchError for a non-success answer: `sentence` for the model, the status from the HTTP code. */
export function httpError(sentence, res) {
  return new ResearchError(sentence, statusOfHttp(res?.status));
}
