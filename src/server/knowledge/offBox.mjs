// offBox.mjs — the rules for an answer that leaves the box, to a task on a sandbox machine (spec
// docs/superpowers/specs/2026-12-28-shared-knowledge-share-sandboxes-test.md, step 2).
//
//   • only the task's own project; a common or user page only when the project's sharing setting allows it AND every
//     project that contributed to the page still shares and is set up for sandboxes (no contributor, or an unknown one: refused);
//   • every text is secret-redacted here, on the WHOLE text, before any caller cuts it; no scanner: nothing is sent.
//
// Who is asking is decided by the server (`workers.authorizes(req)`), never by anything in the request.

import { KnowledgeError } from "./errors.mjs";
import { pageArea } from "./pages.mjs";
import { canReadPage, feedsShared, readsCommons } from "./sharing.mjs";

const unavailable = () => new KnowledgeError("unavailable", "Shared knowledge is not available right now. Carry on without it.", { status: 503 });

/** deps: scanner (secretScan.mjs), rules (who contributed to a page), registry, isSandboxProject(slug) → boolean. */
export function createOffBox({ scanner, rules, registry, isSandboxProject = () => false } = {}) {
  /** One read of the secret values for one answer → `redact(text)`, which throws rather than hand back unchecked text. */
  async function redactor() {
    const snap = scanner?.snapshot();
    const redact = async (text) => {
      const r = snap ? await snap.redact(text) : null;
      if (!r || r.unavailable) throw unavailable();
      return r.text;
    };
    await redact(""); // an answer with no text in it still needs a working scanner
    return { redact, valuesId: snap.valuesId };
  }

  /** `value` with every string in it redacted. */
  async function scrub(value, redact) {
    if (typeof value === "string") return redact(value);
    if (Array.isArray(value)) return Promise.all(value.map((v) => scrub(v, redact)));
    if (value === null || typeof value !== "object") return value;
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = await scrub(v, redact);
    return out;
  }

  /** → `(path) => boolean`: may this page leave the box, for this caller? */
  async function pageCheck(ctx) {
    const known = new Set((await registry.list()).map((p) => p.slug));
    return (path) => {
      const a = pageArea(path);
      if (!a) return false;
      if (a.area === "project") return a.slug === ctx.callerSlug;
      if (!readsCommons(ctx.callerMode ?? "private") || !canReadPage(path, ctx)) return false;
      const contributors = rules.contribs(path);
      if (contributors.length === 0) return false;
      // a preference line is recorded apart from page edits: its project counts as a contributor too
      return [...contributors, ...rules.bulletOrigins(path)].every((c) => known.has(c.slug) && feedsShared(ctx.modeOf(c.slug)) && isSandboxProject(c.slug));
    };
  }

  return { redactor, scrub, pageCheck };
}
