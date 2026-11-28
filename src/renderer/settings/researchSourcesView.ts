// The pure side of Settings → Research sources (spec docs/superpowers/specs/2026-11-28-research-layer.md US1; decisions in
// docs/screens/research/decisions.md): what goes back to `research:sources-save`, reordering, the words of a row, a test's answer and
// the Add / Edit form's checks. No React, no I/O. The box re-checks everything on save; these checks only tell the user early, at the field.

import type { ResearchSource, ResearchSourceInput, ResearchSourcesTestResult } from "../../shared/types";
import { BASE_SOURCE_IDS, CREDENTIAL_HINT, QUERY_TOKEN, SOURCES_MAX, SOURCE_DESCRIPTION_MAX, SOURCE_ID_RE, SOURCE_NAME_MAX, isCredentialEnv, isCredentialHeader, validateSource } from "../../shared/architectSources.mjs";

/** "At most 20 sources of your own" (AC-1.12): the user's own, not the built-ins. */
export const SOURCES_LIMIT: number = SOURCES_MAX;
/** A private source's test sample: the first 200 characters (AC-1.11). */
export const SAMPLE_CHARS = 200;

export const userSources = (list: readonly ResearchSource[]): ResearchSource[] => list.filter((s) => !s.builtin);

// ---------- the list ----------

/** A row as `research:sources-save` takes it: a built-in is its id and switch only; a user source its own fields. */
export function toInput(s: ResearchSource): ResearchSourceInput {
  if (s.builtin) return { id: s.id, enabled: s.enabled };
  return {
    id: s.id,
    enabled: s.enabled,
    name: s.name,
    description: s.description,
    private: s.private,
    ...(s.command ? { command: [...s.command] } : {}),
    ...(s.url ? { url: s.url } : {}),
    ...(s.env && Object.keys(s.env).length > 0 ? { env: { ...s.env } } : {}),
    ...(s.headers && Object.keys(s.headers).length > 0 ? { headers: { ...s.headers } } : {}),
  };
}

/** One step up (-1) or down (+1); null at an end or for an unknown id. Never mutates. */
export function moveSource(list: readonly ResearchSource[], id: string, dir: -1 | 1): ResearchSource[] | null {
  const i = list.findIndex((s) => s.id === id);
  const j = i + dir;
  if (i < 0 || j < 0 || j >= list.length) return null;
  const next = list.slice();
  [next[i], next[j]] = [next[j], next[i]];
  return next;
}

export const moveAnnouncement = (name: string, position: number, total: number): string => `${name} moved to position ${position} of ${total}`;

/** Why a switched-off source is off, in the effect's words (decisions §14). */
export function offReason(s: ResearchSource): string | null {
  if (s.enabled) return null;
  return s.id === "web" ? "Off: agents can't search the web" : "Off: agents don't search it";
}

export type MetaPart = { text: string; mono?: boolean; warn?: boolean; secret?: string };

/** The meta line under a row (decisions §3, §10): where it runs, where it came from, a missing secret by NAME, why it is off. */
export function metaLine(s: ResearchSource): MetaPart[] {
  const parts: MetaPart[] = [];
  if (s.builtin) parts.push({ text: "Built in" });
  else if (s.command) parts.push({ text: s.command.join(" "), mono: true });
  else if (s.url) parts.push({ text: s.url, mono: true });
  if (!s.builtin && s.addedBy === "migration") parts.push({ text: "Moved from the Architect" });
  for (const name of s.missingSecrets) parts.push({ text: `Missing secret ${name}`, warn: true, secret: name });
  const off = offReason(s);
  if (off) parts.push(s.id === "web" ? { text: off, warn: true } : { text: off });
  return parts;
}

/** A save that didn't go through: what was undone, why, and that the list is as it was. */
export const saveFailure = (what: string, reason: string | undefined): string =>
  `Couldn't save ${what}: ${reason && reason.trim() ? reason.trim() : "the box didn't answer"}. The list is back to how it was; try again.`;

// ---------- Test ----------

export type TestSummary = { tone: "ok"; text: string; sample?: string } | { tone: "error"; text: string; sample?: undefined };

/** A test's answer (decisions §9). A sample exists only for a private source, cut to 200 characters. */
export function summarizeTest(r: ResearchSourcesTestResult, isPrivate: boolean): TestSummary {
  if (!r.ok) return { tone: "error", text: r.error };
  const seconds = (r.ms / 1000).toFixed(1);
  const base = `Works — ${r.count} ${r.count === 1 ? "result" : "results"} in ${seconds} s`;
  return {
    tone: "ok",
    text: r.first?.title ? `${base}. First: “${r.first.title}”` : base,
    sample: isPrivate && typeof r.sample === "string" && r.sample ? r.sample.slice(0, SAMPLE_CHARS) : undefined,
  };
}

// ---------- the Add / Edit form ----------

export type Pair = { k: string; v: string };
export interface Draft {
  name: string;
  id: string;
  /** The user typed in Id: it no longer follows the name. */
  idTouched: boolean;
  description: string;
  kind: "command" | "url";
  commandText: string;
  url: string;
  pairs: Pair[];
  private: boolean;
}

export const emptyDraft = (): Draft => ({ name: "", id: "", idTouched: false, description: "", kind: "command", commandText: "", url: "", pairs: [{ k: "", v: "" }], private: true });

export function draftFromSource(s: ResearchSource): Draft {
  const kind = s.command ? "command" : "url";
  const pairs = Object.entries((kind === "command" ? s.env : s.headers) ?? {}).map(([k, v]) => ({ k, v }));
  return {
    name: s.name,
    id: s.id,
    idTouched: true,
    description: s.description,
    kind,
    commandText: (s.command ?? []).join("\n"),
    url: s.url ?? "",
    pairs: pairs.length > 0 ? pairs : [{ k: "", v: "" }],
    private: s.private,
  };
}

/** An id that follows the name: lowercase letters, digits and dashes, starting with a letter, at most 30. */
export function suggestId(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^[^a-z]+/, "")
    .slice(0, 30)
    .replace(/-+$/, "");
}

const lines = (text: string): string[] => text.split("\n").map((l) => l.trim()).filter(Boolean);
const filled = (pairs: readonly Pair[]): Pair[] => pairs.filter((p) => p.k.trim() !== "" || p.v.trim() !== "");

/** What Add / Save sends for this form. */
export function draftToInput(d: Draft, enabled: boolean): ResearchSourceInput {
  const kv = Object.fromEntries(filled(d.pairs).map((p) => [p.k.trim(), p.v]));
  const hasKv = Object.keys(kv).length > 0;
  return {
    id: d.id.trim(),
    enabled,
    name: d.name.trim(),
    description: d.description.trim(),
    private: d.private,
    ...(d.kind === "command" ? { command: lines(d.commandText), ...(hasKv ? { env: kv } : {}) } : { url: d.url.trim(), ...(hasKv ? { headers: kv } : {}) }),
  };
}

export interface DraftCheck {
  ok: boolean;
  fields: { name?: string; id?: string; description?: string; command?: string; url?: string; pairs: Record<number, string> };
  /** The footer sentence when something is wrong ("Not added. Fix the 2 fields marked in red."). */
  summary?: string;
}

const REFERENCE_ONLY = /^(?:(?:Bearer|Token|Basic) )?\{secret:[A-Za-z_][A-Za-z0-9_]{0,63}\}$/;
const STRIP_LABEL = /^(?:source "[^"]*"|a source): /;

/**
 * The form's checks, all at once (the form shows each field's after the user has touched it). Mirrors the box's own rules
 * (`validateSource`); a credential-looking value in a credential-named header or variable is marked at THAT value. A literal the box's
 * secret scanner finds anywhere else is refused by the box and shown in the footer.
 */
export function validateDraft(d: Draft, { mode, takenIds }: { mode: "add" | "edit"; takenIds: readonly string[] }): DraftCheck {
  const fields: DraftCheck["fields"] = { pairs: {} };
  const name = d.name.trim();
  const id = d.id.trim();
  if (!name) fields.name = "Give it a name.";
  else if (name.length > SOURCE_NAME_MAX) fields.name = `At most ${SOURCE_NAME_MAX} characters.`;
  if (!id || !SOURCE_ID_RE.test(id)) fields.id = "Lowercase letters, digits and dashes, starting with a letter (at most 30).";
  else if (BASE_SOURCE_IDS.includes(id)) fields.id = `“${id}” is a built-in source id. Pick another, e.g. ${id}-mine.`;
  else if (mode === "add" && takenIds.includes(id)) fields.id = `You already have a source with the id “${id}”.`;
  if (!d.description.trim()) fields.description = "Say what it's good for.";
  else if (d.description.trim().length > SOURCE_DESCRIPTION_MAX) fields.description = `At most ${SOURCE_DESCRIPTION_MAX} characters.`;

  if (d.kind === "command") {
    const [program, ...rest] = lines(d.commandText);
    if (!program) fields.command = "Give the program.";
    else if (program.includes(QUERY_TOKEN)) fields.command = "{query} can't be part of the program name.";
    else if (rest.filter((w) => w === QUERY_TOKEN).length !== 1 || rest.some((w) => w !== QUERY_TOKEN && w.includes(QUERY_TOKEN))) fields.command = "One line must be exactly {query}.";
  } else {
    const url = d.url.trim();
    if (!url) fields.url = "Give the address.";
    else if (!url.startsWith("https://")) fields.url = "The address must start with https://";
    else if (url.split(QUERY_TOKEN).length !== 2) fields.url = "Put {query} as one query value, e.g. ?q={query}.";
  }

  d.pairs.forEach((p, n) => {
    if (p.k.trim() === "" && p.v.trim() === "") return;
    if (p.k.trim() === "") fields.pairs[n] = "Give it a name.";
    else if ((d.kind === "command" ? isCredentialEnv(p.k) : isCredentialHeader(p.k)) && !REFERENCE_ONLY.test(p.v)) fields.pairs[n] = CREDENTIAL_HINT;
  });

  const verb = mode === "add" ? "added" : "saved";
  const count = (["name", "id", "description", "command", "url"] as const).filter((k) => fields[k]).length + Object.keys(fields.pairs).length;
  if (count > 0) return { ok: false, fields, summary: `Not ${verb}. Fix the ${count === 1 ? "field" : `${count} fields`} marked in red.` };

  // anything the field checks above don't name: the box's own shape rules, as one sentence
  const { enabled: _enabled, ...fieldsOnly } = draftToInput(d, true); // `enabled` is the list's, not a source key
  const checked = validateSource(fieldsOnly, { reservedIds: BASE_SOURCE_IDS });
  if (!checked.ok) return { ok: false, fields, summary: `Not ${verb}. ${checked.error.replace(STRIP_LABEL, "")}` };
  return { ok: true, fields };
}

/** "Insert a secret": a reference in the value, never a value. A scheme word stays ("Bearer "); anything else is replaced. */
export function insertSecret(value: string, name: string): string {
  const ref = `{secret:${name}}`;
  if (/\{secret:[^}]*\}/.test(value)) return value.replace(/\{secret:[^}]*\}/, ref);
  const scheme = /^\s*(Bearer|Token|Basic)\s*$/.exec(value);
  return scheme ? `${scheme[1]} ${ref}` : ref;
}
