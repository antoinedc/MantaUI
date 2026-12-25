// boxReadAnswer.mjs — the pure half of boxReadContext.mjs: the response envelope, the one response-size budget, and the answer of a read
// around a message. Apart so the db worker can build that answer (dbTasks `messagesAround`): it imports nothing that reads a database.

import { splitAttachedFiles } from "../shared/attachedFiles.mjs";

export const CONTEXT_LIMITS = Object.freeze({
  searchHitsDefault: 20,
  searchHitsMax: 50,
  sessionsDefault: 20,
  sessionsMax: 50,
  aroundBeforeDefault: 5,
  aroundAfterDefault: 5,
  // The 40-message cap INCLUDES the anchor (spec §4.2: "40 messages per
  // request"), so at most 39 neighbors.
  aroundMessagesMax: 40,
  // Spec §4.2: 24 KiB returned text per call, measured on the SERIALIZED
  // response, enforced server-side.
  textBudgetBytes: 24 * 1024,
  // Per-part evidence cap inside an `around` window, so one huge tool dump
  // cannot blind the rest of the neighborhood (each cut is reported).
  partEvidenceMaxBytes: 6 * 1024,
  // Per-message bound on how many parts one `around` evidence read may fetch
  // (read-bound; anything beyond is reported via `partsOmitted`). When the
  // read is anchored at a partId, the window is centered on that part.
  partsPerMessageMax: 50,
  // Scan window before the JS-side filter pass (mirrors messageSearch.mjs).
  // When a page fills this window, the cursor advances past the last
  // CONSUMED candidate so older matches stay reachable.
  scanLimit: 800,
});

import { splitAttachedFiles } from "../shared/attachedFiles.mjs";

const ENC = new TextEncoder();
const DEC = new TextDecoder();
export const byteLen = (s) => ENC.encode(s).length;
export const serializedBytes = (o) => byteLen(JSON.stringify(o));

// ---------------------------------------------------------------------------
// Shared envelope + the ONE authoritative budget helper
// ---------------------------------------------------------------------------

export function envelope(status, extra = {}) {
  const observedAt = new Date().toISOString();
  const coverage =
    status === "ok"
      ? { mode: "direct-source", indexed: false }
      : { mode: "none", indexed: false };
  return { supported: status === "ok" || status === "reference_expired" || status === "invalid_input", status, observedAt, coverage, ...extra };
}

// The source(s) that couldn't be read: the answer is from the other one only, and says so.
export function markUnreadable(result, unreadable) {
  if (!unreadable?.length) return result;
  result.coverage.unreadable = unreadable;
  result.truncated = true;
  return result;
}

// Pure: cut `text` to at most `maxBytes` UTF-8 bytes WITHOUT splitting a
// code point. Linear: encode once, back up over UTF-8 continuation bytes,
// decode the prefix — never the O(n²) slice-and-reencode loop.
function fitText(text, maxBytes) {
  const source = byteLen(text);
  if (source <= maxBytes) return { text, truncated: false, returnedBytes: source, sourceBytes: source };
  if (maxBytes <= 0) return { text: "", truncated: source > 0, returnedBytes: 0, sourceBytes: source };
  const bytes = ENC.encode(text);
  let end = maxBytes;
  while (end > 0 && (bytes[end] & 0b11000000) === 0b10000000) end--;
  const cut = DEC.decode(bytes.subarray(0, end));
  return { text: cut, truncated: true, returnedBytes: byteLen(cut), sourceBytes: source };
}

// The ONE authoritative budget mechanism — there is no parallel per-field
// accounting and no slack guesses. Items are constructed FULLY first
// (including pre-caps and markers); then `compactToBudget` enforces the only
// invariant that matters: the COMPLETED response's serialized size.
// Phase 1 bounds the largest field with an exact minimal cut (content-
// maximal); phase 2 fair-shares the remaining overflow across all boundable
// fields; phase 3 drops units tail-first only when bounding is exhausted.
// Every step is measured on the completed response, so JSON escape expansion
// (newlines, quotes, \uXXXX) cannot defeat a cut. JSON sizes add up, so a
// change is measured on the object it touches and added to the size of the
// rest: serializing a many-MB response once per candidate cut takes minutes.
// Stable IDs are never cut — only the named text fields shrink; every cut is
// stamped with omitted-size metadata.
function stampBound(obj, field, text, markerObj, prefix, sourceBytes) {
  obj[field] = text;
  if (!markerObj || typeof markerObj !== "object") return;
  markerObj[`${prefix}Truncated`] = true;
  markerObj[`${prefix}SourceBytes`] = sourceBytes;
  markerObj[`${prefix}ReturnedBytes`] = byteLen(text);
}

function clearBound(markerObj, prefix) {
  if (!markerObj || typeof markerObj !== "object") return;
  delete markerObj[`${prefix}Truncated`];
  delete markerObj[`${prefix}SourceBytes`];
  delete markerObj[`${prefix}ReturnedBytes`];
}

// Serialized-aware exact minimal cut of one field: binary-search the largest
// raw cut whose COMPLETED serialized response fits the budget. Returns the
// best text, or null when even an emptied field cannot make it fit. `rest` is
// the size of the response without `markerObj` (which holds `obj`).
function exactBoundField(rest, obj, field, markerObj, prefix, sourceBytes) {
  const val = obj[field];
  const fits = () => rest + serializedBytes(markerObj) <= CONTEXT_LIMITS.textBudgetBytes;
  stampBound(obj, field, "", markerObj, prefix, sourceBytes);
  if (!fits()) return null;
  let lo = 0;
  let hi = byteLen(val);
  let best = null;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    stampBound(obj, field, fitText(val, mid).text, markerObj, prefix, sourceBytes);
    if (fits()) {
      best = obj[field];
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return best;
}

export function compactToBudget(result, units) {
  // `units`: drop-order list (tail first) of { fields: [{obj, field,
  // sourceBytes?, markerObj?, prefix?}], item: what pop removes, pop: () => void }.
  if (serializedBytes(result) <= CONTEXT_LIMITS.textBudgetBytes) return;
  result.truncated = true; // any compaction is an honest cut — reported
  const allFields = units
    .flatMap((u) => u.fields)
    .filter((f) => typeof f.obj?.[f.field] === "string" && f.obj[f.field] !== "");
  const markerOf = (f) => ({ markerObj: f.markerObj ?? f.obj, prefix: f.prefix ?? f.field });
  const originalOf = (f) => {
    const { markerObj, prefix } = markerOf(f);
    return f.sourceBytes ?? markerObj[`${prefix}SourceBytes`] ?? byteLen(f.obj[f.field]);
  };
  // Snapshot the TRUE original sizes ONCE — phase 1's restores clear markers,
  // and later phases must still report the full source size, not a shrunk
  // intermediate.
  const trueOriginal = new Map(allFields.map((f) => [f, originalOf(f)]));
  const srcOf = (f) => trueOriginal.get(f);

  // Protected fields (the requested anchor part's evidence) are excluded
  // from EVERY non-final pass: neighbors relieve the overflow first — the
  // decisive anchor text is trimmed only in the final pass, and only when no
  // neighbor shrink can satisfy the budget.
  const protectedSet = new Set(
    units
      .filter((u) => u.canDrop === false)
      .flatMap((u) => u.fields)
      .filter((f) => f.protected),
  );
  // Phase 1 — exact minimal cut, largest field first — over UNPROTECTED
  // fields only. A field that cannot cover the whole overflow is restored
  // (markers cleaned — later phases decide).
  const bySize = allFields
    .filter((f) => !protectedSet.has(f))
    .map((f) => ({ f, bytes: byteLen(f.obj[f.field]) }))
    .sort((a, b) => b.bytes - a.bytes);
  let size = serializedBytes(result);
  for (const { f } of bySize) {
    if (size <= CONTEXT_LIMITS.textBudgetBytes) return;
    const val = f.obj[f.field];
    const { markerObj, prefix } = markerOf(f);
    const rest = size - serializedBytes(markerObj);
    const best = exactBoundField(rest, f.obj, f.field, markerObj, prefix, srcOf(f));
    if (best != null) {
      stampBound(f.obj, f.field, best, markerObj, prefix, srcOf(f));
      return;
    }
    f.obj[f.field] = val;
    clearBound(markerObj, prefix);
    size = rest + serializedBytes(markerObj);
  }

  // Phase 2 — proportional fair share over the UNPROTECTED fields: no single
  // field covers the overflow, so each gives up an amount PROPORTIONAL to
  // its size (small evidence survives; big dumps give the most; PROTECTED
  // fields — the requested anchor part's evidence — give last). Rounds
  // re-measure the completed response until it fits or nothing is left.
  let guard = 64;
  while (guard-- > 0) {
    const over = serializedBytes(result) - CONTEXT_LIMITS.textBudgetBytes;
    if (over <= 0) break;
    const live = allFields.filter((f) => f.obj[f.field] !== "" && !protectedSet.has(f));
    if (live.length === 0) break;
    const total = live.reduce((n, f) => n + byteLen(f.obj[f.field]), 0);
    for (const f of live) {
      const val = f.obj[f.field];
      const share = Math.min(byteLen(val), Math.ceil((over * byteLen(val)) / total) + 1);
      const { markerObj, prefix } = markerOf(f);
      stampBound(f.obj, f.field, fitText(val, byteLen(val) - share).text, markerObj, prefix, srcOf(f));
    }
  }

  // Phase 3 — drop units tail-first until the response fits. Protected
  // units (canDrop:false, e.g. the requested anchor part's evidence) are
  // skipped, never omitted.
  // `size` follows the drops; the response is measured again only near the
  // budget. The slack covers what a drop changes besides removing its item (a
  // comma, a `partsOmitted` flag, the omitted count).
  const slack = 1024;
  size = serializedBytes(result);
  for (const unit of units) {
    if (size <= CONTEXT_LIMITS.textBudgetBytes + slack) {
      size = serializedBytes(result);
      if (size <= CONTEXT_LIMITS.textBudgetBytes) return;
    }
    if (unit.canDrop === false) continue;
    size -= serializedBytes(unit.item) + 1;
    unit.pop();
    result.truncated = true;
  }

  // Phase 4 — last resort: bound the PROTECTED fields themselves (the
  // requested evidence is bounded, never omitted).
  for (const f of allFields) {
    if (serializedBytes(result) <= CONTEXT_LIMITS.textBudgetBytes) return;
    if (!protectedSet.has(f)) continue;
    const val = f.obj[f.field];
    if (typeof val !== "string" || val === "") continue;
    const { markerObj, prefix } = markerOf(f);
    const rest = serializedBytes(result) - serializedBytes(markerObj);
    const best = exactBoundField(rest, f.obj, f.field, markerObj, prefix, srcOf(f));
    if (best != null) stampBound(f.obj, f.field, best, markerObj, prefix, srcOf(f));
    result.truncated = true;
  }
}

// Pure: the decoded scalar strings of a structured JSON value (bounded) —
// the serializer-independent searchable representation, aligned with the
// SQL json_tree atoms so a SQL candidate is always verifiable in JS.
function scalarTexts(value, out = [], seen = { n: 0 }, depth = 0) {
  if (out.length >= 32 || seen.n >= 64 || depth > 4) return out;
  seen.n++;
  if (typeof value === "string") {
    if (value !== "") out.push(value);
    return out;
  }
  if (value && typeof value === "object") {
    for (const v of Array.isArray(value) ? value : Object.values(value)) {
      scalarTexts(v, out, seen, depth + 1);
      if (out.length >= 32) break;
    }
    return out;
  }
  if (value != null) out.push(String(value));
  return out;
}

// Pure: the searchable text candidates of one parsed part, most-specific
// first. Returns [] for parts with no text evidence.
export function partCandidates(part) {
  if (!part || typeof part !== "object") return [];
  if (part.type === "text") {
    if (part.synthetic || part.ignored) return [];
    if (typeof part.text !== "string" || part.text === "") return [];
    // The attached-files note is Manta's, not the person's words: no paths in history search results.
    const text = splitAttachedFiles(part.text).text;
    return text === "" ? [] : [{ field: "text", text }];
  }
  if (part.type === "tool") {
    const out = [];
    if (typeof part.tool === "string" && part.tool !== "") out.push({ field: "tool_name", text: part.tool });
    const state = part.state && typeof part.state === "object" ? part.state : null;
    // Structured input/output contribute their DECODED scalar strings —
    // never a JSON.stringify re-serialization, whose escaping would diverge
    // from what the SQL json_tree atoms matched.
    for (const t of scalarTexts(state?.input)) out.push({ field: "input", text: t });
    for (const t of scalarTexts(state?.output)) out.push({ field: "output", text: t });
    return out.filter((c) => c.text !== "");
  }
  return [];
}

// Pure: for an `around` evidence item, the most decisive field of a tool
// part is its RESULT (output) — the thing that can contradict a claim
// (spec U05) — then the input, then the bare tool name.
function primaryEvidenceField(candidates) {
  const byPreference = ["output", "input", "tool_name", "text"];
  for (const field of byPreference) {
    const found = candidates.find((c) => c.field === field);
    if (found) return found;
  }
  return candidates[candidates.length - 1];
}

// Pure: one evidence item from a part row. The text is pre-capped to
// partEvidenceMaxBytes (a shape bound — one huge tool dump cannot eat the
// whole window); the authoritative completed-response budget bounds it
// further after the push.
function buildPartItem(row) {
  let part;
  try {
    part = JSON.parse(row.data);
  } catch {
    return null;
  }
  const candidates = partCandidates(part);
  if (candidates.length === 0) return null;
  const primary = primaryEvidenceField(candidates);
  const isTool = part.type === "tool";
  const item = {
    partId: row.id,
    kind: isTool ? "tool" : "text",
    timeCreated: row.time_created ?? null,
    text: primary.text,
  };
  if (isTool) {
    item.tool = { name: typeof part.tool === "string" ? part.tool : null, status: part.state?.status ?? null };
  }
  if (byteLen(item.text) > CONTEXT_LIMITS.partEvidenceMaxBytes) {
    const fit = fitText(item.text, CONTEXT_LIMITS.partEvidenceMaxBytes);
    item.text = fit.text;
    item.textTruncated = true;
    item.textSourceBytes = fit.sourceBytes;
    item.textReturnedBytes = fit.returnedBytes;
  }
  return item;
}

function messageRecord(row, { anchor = false } = {}) {
  return {
    id: row.id,
    role: row.role === "user" ? "user" : "assistant",
    timeCreated: row.time_created ?? null,
    anchor,
    parts: [],
  };
}

// Pure: the observed-identity reference block for a session row.
function sessionRefOf(sess) {
  return {
    sessionId: sess.id,
    projectId: sess.project_id ?? null,
    workspaceId: sess.workspace_id ?? null,
    directory: sess.directory ?? null,
    archived: sess.time_archived != null,
    projectMapping: "unmapped",
  };
}

/** contextAround's answer from the rows `messagesAround` read: the message records, cut to the response budget. */
export function aroundAnswer(found, { sessionId, messageId, partId }) {
  const sess = found.session;
  const missing = !sess
    ? `session ${sessionId} not found in source`
    : !found.anchor
      ? `message ${messageId} not found in source session ${sessionId}`
      : partId != null && !found.anchorPart
        ? `part ${partId} not found in source message ${messageId}`
        : null;
  if (missing) {
    // with a source unread, "not found" proves nothing: it may be in that one
    const status = found.unreadable?.length ? "source_unavailable" : "reference_expired";
    return markUnreadable(envelope(status, { detail: missing, messages: [], truncated: false, omittedCount: 0 }), found.unreadable);
  }

  const result = markUnreadable(
    {
      ...envelope("ok"),
      session: { ...sessionRefOf(sess), anchorMessageId: messageId, anchorPartId: partId ?? null },
      messages: [],
      truncated: false,
      omittedCount: 0,
    },
    found.unreadable,
  );

  // Items are constructed fully; the compaction below is the only budget authority.
  for (const { row, parts, capped } of found.messages) {
    const rec = messageRecord(row, { anchor: row.id === found.anchor.id });
    for (const partRow of parts) {
      const item = buildPartItem(partRow);
      if (item) rec.parts.push(item);
    }
    if (capped || rec.parts.some((it) => it.textTruncated)) {
      rec.partsOmitted = capped;
      result.truncated = true;
    }
    result.messages.push(rec);
  }

  // ONE authoritative compaction over the COMPLETED response. Units remove
  // their OWN object by reference — never a blind pop, which removed the
  // anchor message while compacting an earlier one. The requested anchor
  // part's evidence is protected (boundable, never omitted); the anchor
  // message is never dropped.
  const units = [];
  for (let m = result.messages.length - 1; m >= 0; m--) {
    const rec = result.messages[m];
    if (Array.isArray(rec.parts)) {
      for (let p = rec.parts.length - 1; p >= 0; p--) {
        const item = rec.parts[p];
        units.push({
          item,
          fields: [{ obj: item, field: "text", protected: item.partId === partId }],
          canDrop: item.partId !== partId,
          pop: () => {
            const at = rec.parts.indexOf(item);
            if (at >= 0) rec.parts.splice(at, 1);
            rec.partsOmitted = true;
            result.omittedCount++;
          },
        });
      }
    }
    if (!rec.anchor) {
      units.push({
        item: rec,
        fields: [],
        pop: () => {
          const at = result.messages.indexOf(rec);
          if (at >= 0) result.messages.splice(at, 1);
          result.omittedCount++;
        },
      });
    }
  }
  compactToBudget(result, units);
  return result;
}
