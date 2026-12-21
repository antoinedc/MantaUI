// A research report's link to the research-library entry its task saved (HTML artifacts step 3, spec §4.B).
//
// There is no new artifact kind: a report (or page) delivered by a task that SAVED a research-library entry records `payload.research`
// (`{ id, topic, project?, sourceCount }`) when it is delivered, so the row can say "Research · N sources" without reading the library.
// The "Research library" block of the Read panel is read live from the library when the artifact is opened (`artifacts:get`), so its age
// and fresh / stale are today's, and an entry saved again under the same topic is still found.
//
// The block never lists a finding that rests on a private source (the library keeps no quote or link for it; the Research tab counts
// such sources and never lists them): it only counts them.

const LINK_KINDS = new Set(["report", "page"]);

/** The link as it is stored in an artifact's payload, from what the library says its task saved; null when there is nothing to link. */
export function researchLinkOf(saved) {
  if (!saved || typeof saved.id !== "string" || typeof saved.topic !== "string") return null;
  return {
    id: saved.id, topic: saved.topic,
    ...(typeof saved.project === "string" && saved.project ? { project: saved.project } : {}),
    sourceCount: Number.isInteger(saved.sourceCount) ? saved.sourceCount : 0,
  };
}

/** The stored link of a row's payload (a report or page only), or null. */
export function storedResearch(kind, payload) {
  const r = payload?.research;
  if (!LINK_KINDS.has(kind) || !r || typeof r.id !== "string" || typeof r.topic !== "string") return null;
  return { id: r.id, topic: r.topic, ...(typeof r.project === "string" ? { project: r.project } : {}), sourceCount: Number.isInteger(r.sourceCount) ? r.sourceCount : 0 };
}

const httpUrl = (u) => {
  try {
    const p = new URL(u);
    return p.protocol === "https:" || p.protocol === "http:" ? p.href : null;
  } catch {
    return null;
  }
};

/**
 * The Read panel's block for a stored link: the entry as the library has it now, found by its id EXACTLY. An entry saved again under the same topic is a new entry with a new id (and may be another task's,
 * another agent's or another scope's), so a replaced or removed entry is `missing`, never shown as the topic's replacement.
 * `entryById({ project, id })` is the library's own (the entry in its `find` shape, or null); `usersOf({ id, exceptSlug })` the names of the agents, other than the one that saved it, whose applied changes rest on that exact entry.
 * `{ state: "ok", …, usedBy }` (`usedByError: true` when who uses it couldn't be read), `{ state: "missing", topic }`, or `{ state: "unavailable", topic }` (the library couldn't be read: logged, and said in the panel).
 */
export async function researchBlock(link, { entryById, usersOf, warn = console.warn }) {
  let found;
  try {
    found = await entryById({ project: link.project, id: link.id });
  } catch (e) {
    warn("[artifacts] couldn't read the research library entry of a report:", e?.message ?? e);
    return { state: "unavailable", topic: link.topic };
  }
  if (!found) return { state: "missing", topic: link.topic };
  const all = Array.isArray(found.findings) ? found.findings : [];
  const open = all.filter((f) => f && f.private !== true);
  let who = {};
  try {
    who = { usedBy: await usersOf({ id: found.id, exceptSlug: found.checkedBy || null }) };
  } catch (e) {
    warn("[artifacts] couldn't read which agents use a research library entry:", e?.message ?? e);
    who = { usedBy: [], usedByError: true };
  }
  return {
    state: "ok", id: found.id, topic: found.topic, scope: found.scope, status: found.status === "stale" ? "stale" : "fresh", thin: found.thin === true,
    ageDays: found.ageDays, checkedAt: found.checkedAt, checkedBy: found.checkedBy || null, sourceCount: found.sourceCount,
    findings: open.map((f) => ({ claim: f.claim, quote: f.quote ?? null, url: typeof f.url === "string" ? httpUrl(f.url) : null, date: f.date, ...(f.publisher ? { publisher: f.publisher } : {}) })),
    privateFindings: all.length - open.length,
    ...who,
  };
}
