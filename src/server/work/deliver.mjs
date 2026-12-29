// The `deliver` tool's box side (spec 2026-12-18-work-modes-backend.md §2.4): an agent, or the lead, hands the person text to paste, a report to
// read, a link or a file, and it becomes an artifact record instead of staying in the chat.
//
// `POST /api/artifacts/deliver` (class 2: the answer goes straight back to the model, so a refusal is a plain sentence it can act on).
//   1. the arguments are checked (kind, sizes, https url, a file inside the session's folder);
//   2. the call is verified: it must be the RUNNING `deliver` call of that session with exactly these arguments (`verifyRequestCall`, the
//      check every launching tool uses), so a bearer token alone can't file an artifact as someone else's session;
//   3. the producer is bound (project, item, run, agent, model, "for you") the way `send_file` does it (`recorder.bindProducer`);
//   4. a text or report body is written to its own file (the row never holds it), then the row is recorded, in one idempotent step on
//      `deliver:<session>:<message>:<call>`.
// Unlike the automatic writers, a failure here is the tool's failure: the model asked for this record, so it is told when there isn't one.
import { randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, relative, resolve } from "node:path";
import { verifyRequestCall } from "../requests/delivery.mjs";
import { RequestError } from "../requests/errors.mjs";
import { mimeForName } from "../media.mjs";
import { PAGE_MAX_BYTES, feedbackSpots, genPageId } from "./pageStore.mjs";
import { ConfinedFileError, readConfinedFile } from "./confinedFile.mjs";
import { researchLinkOf } from "./researchLink.mjs";
import { parsedOnce, readPageBoards, readPageViews } from "./pageViews.mjs";

export const DELIVER_KINDS = Object.freeze(["text", "report", "link", "file", "page"]);
export const TITLE_MAX = 120;
export const TEXT_MAX_BYTES = 64 * 1024;
export const REPORT_MAX_BYTES = 256 * 1024;
export const URL_MAX = 2048;
export const PREVIEW_CHARS = 240;
export const CHANGES_MAX = 300;
export const ANSWERS_MAX = 100;
export const ANSWER_MAX = 300;
const ARGS = ["kind", "title", "body", "url", "path", "for_user", "changes", "answers"];

/** The agent's answer per numbered change. Never a refusal: what can't be kept is left out, and `dropped` says which and why. Pure. */
function parseAnswers(kind, answers) {
  if (kind !== "page") return { kept: [], dropped: ['only kind "page" takes `answers`'] };
  if (!Array.isArray(answers)) return { kept: [], dropped: ["`answers` is not a list"] };
  const kept = new Map(), why = new Map();
  const drop = (reason, what) => why.set(reason, [...(why.get(reason) ?? []), what]);
  for (const a of answers.slice(0, ANSWERS_MAX)) {
    const n = a?.n, text = typeof a?.text === "string" ? a.text.trim() : "";
    if (!Number.isInteger(n) || n < 1) drop("no change number", null);
    else if (!text) drop("no text", n);
    else if (text.length > ANSWER_MAX) drop(`over ${ANSWER_MAX} characters`, n);
    else if (kept.has(n)) drop("answered twice", n);
    else kept.set(n, text);
  }
  const dropped = [...why].map(([reason, which]) => `${which[0] === null ? `${which.length} ${which.length === 1 ? "entry" : "entries"}` : which.join(", ")} (${reason})`);
  const over = answers.length - ANSWERS_MAX;
  if (over > 0) dropped.push(`${over} ${over === 1 ? "answer" : "answers"} (over the limit of ${ANSWERS_MAX})`);
  return { kept: [...kept].map(([n, text]) => ({ n, text })), dropped };
}

function boardsIn(html, document) {
  try { return readPageBoards(html, document); }
  catch (e) {
    console.warn("[deliver] couldn't read a page's boards:", e?.message ?? e);
    return "Boards not read: the box couldn't read the page.";
  }
}

function declaredIn(html, document) {
  try { return readPageViews(html, document); }
  catch (e) {
    console.warn("[deliver] couldn't read a page's controls:", e?.message ?? e);
    return { views: null, report: "Controls read from this page: none. The page was delivered as a plain page.\nNot read: the box couldn't read the declaration" };
  }
}

/** A refusal with the status the route sends and a sentence for the model. */
export class DeliverError extends Error {
  constructor(status, message) { super(message); this.name = "DeliverError"; this.status = status; }
}
const bad = (message) => new DeliverError(400, message);

/** The title as a version key part: a newer delivery with the same title (case, punctuation and spacing aside) replaces the older one. */
export const normaliseTitle = (title) => String(title).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

/** The model's arguments → what is delivered, or a `DeliverError` naming what is wrong. Pure. */
export function parseDeliverArgs(args) {
  if (!args || typeof args !== "object" || Array.isArray(args)) throw bad("deliver needs its arguments");
  for (const k of Object.keys(args)) if (!ARGS.includes(k)) throw bad(`Unknown argument "${k}"`);
  const { kind, title, body, url, path, for_user: forUser, changes, answers } = args;
  if (!DELIVER_KINDS.includes(kind)) throw bad(`kind must be one of ${DELIVER_KINDS.join(", ")}`);
  if (typeof title !== "string" || !title.trim()) throw bad("title is required");
  if (title.trim().length > TITLE_MAX) throw bad(`title is at most ${TITLE_MAX} characters`);
  if (forUser !== undefined && typeof forUser !== "boolean") throw bad("for_user must be true or false");
  if (changes !== undefined && (typeof changes !== "string" || !changes.trim() || changes.trim().length > CHANGES_MAX)) throw bad(`changes must be 1 to ${CHANGES_MAX} characters of plain text`);
  const only = { text: ["body"], report: ["body"], link: ["url"], file: ["path"], page: ["path"] }[kind];
  for (const k of ["body", "url", "path"]) {
    if (args[k] !== undefined && !only.includes(k)) throw bad(`${k} is not used by kind "${kind}" (it takes ${only[0]})`);
  }
  const spec = {
    kind, title: title.trim(), forUser: forUser !== false, ...(changes !== undefined ? { changes: changes.trim() } : {}),
    ...(answers !== undefined ? { answers: parseAnswers(kind, answers) } : {}),
  };
  if (kind === "text" || kind === "report") {
    if (typeof body !== "string" || !body.trim()) throw bad(`body is required for kind "${kind}"`);
    const max = kind === "text" ? TEXT_MAX_BYTES : REPORT_MAX_BYTES;
    if (Buffer.byteLength(body, "utf8") > max) throw bad(`body is too long for kind "${kind}" (at most ${max / 1024} KB)`);
    return { ...spec, body };
  }
  if (kind === "link") {
    if (typeof url !== "string" || !url.trim()) throw bad('url is required for kind "link"');
    let parsed;
    try { parsed = new URL(url.trim()); } catch { throw bad("url is not a valid address"); }
    if (parsed.protocol !== "https:") throw bad("url must be an https address");
    if (url.trim().length > URL_MAX) throw bad(`url is at most ${URL_MAX} characters`);
    return { ...spec, url: parsed.href };
  }
  if (typeof path !== "string" || !path.trim()) throw bad(`path is required for kind "${kind}"`);
  if (kind === "page" && !/\.html?$/i.test(path.trim())) throw bad('path must be an .html file for kind "page"');
  return { ...spec, path: path.trim() };
}

/** V2 hands back a tool part's input with the V1 `filePath` alias next to `path` (`normalizeToolInput`); it is the box's own, never a model argument. */
function withoutPathAlias(messages) {
  return messages.map((m) => ({
    ...m,
    parts: m.parts?.map((p) => {
      const input = p?.state?.input;
      if (p?.type !== "tool" || p.tool !== "deliver" || !input || input.filePath === undefined || input.filePath !== input.path) return p;
      const { filePath: _alias, ...rest } = input;
      return { ...p, state: { ...p.state, input: rest } };
    }),
  }));
}

/** The file at `path` (relative to the folder, or absolute) when it is inside `folder`: `{ real, name }`, the resolved path to copy and the name the model gave it; else a `DeliverError`. */
async function fileInside(folder, path) {
  const lexical = resolve(folder, path);
  let real, root;
  try { [real, root] = await Promise.all([realpath(lexical), realpath(folder)]); }
  catch (e) {
    if (e?.code === "ENOENT" || e?.code === "ENOTDIR") throw bad(`No file at "${path}"`);
    throw e;
  }
  const rel = relative(root, real);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) throw bad("A delivered file must be inside this conversation's folder");
  return { real, name: basename(lexical) };
}

/**
 * @param {{ book: { record: Function }, recorder: { bindProducer: Function }, listMessages: (sessionID: string, o?: object) => Promise<any[]>,
 *   sessionFolder: (sessionID: string) => Promise<string|null>, pushFile: (path: string, sessionID: string, o?: object) => Promise<any>,
 *   writeBody: (id: string, text: string) => Promise<void>, removeBody: (id: string) => Promise<void>,
 *   writePage: (pageId: string, html: Buffer) => Promise<void>, removePage: (pageId: string) => Promise<void>,
 *   readSource?: typeof readConfinedFile (a page's file, confined to the folder; a test swaps the path while it runs), now?: () => number,
 *   isRoutineRun?: (sessionID: string) => Promise<boolean> (a page delivered by a routine run's own session is part of that run's report: not a second Ready item),
 *   researchOf?: (a: { sessionID: string }) => Promise<{ id: string, topic: string, project?: string|null, sourceCount: number }|null> (the research-library entry the producing TASK saved, if any: a report or page is marked as its research, work/researchLink.mjs) }} deps
 * @returns {(body: object) => Promise<{ status: number, body: object }>}
 */
export function createDeliver({ book, recorder, listMessages, sessionFolder, pushFile, writeBody, removeBody, writePage, removePage, readSource = readConfinedFile, isRoutineRun = async () => false, researchOf = async () => null, now = Date.now }) {
  async function verify(ids, args) {
    try {
      await verifyRequestCall((sid, opts) => listMessages(sid, opts).then(withoutPathAlias), "deliver", { ...ids, ...args });
    } catch (e) {
      if (e instanceof RequestError) throw new DeliverError(e.status ?? 403, "Couldn't verify this deliver call. Only the running deliver call of this conversation can deliver; try again");
      console.warn("[deliver] couldn't read the calling conversation:", e?.message ?? e);
      throw new DeliverError(503, "Couldn't verify which conversation is delivering; nothing was delivered. Try again");
    }
  }
  async function producer(ids, spec) {
    let who;
    try { who = await recorder.bindProducer({ ...ids, source: "deliver", forUser: spec.forUser }); }
    catch (e) {
      console.warn("[deliver] couldn't place the conversation:", e?.message ?? e);
      throw new DeliverError(503, "Couldn't tell which project this conversation is in; nothing was delivered. Try again");
    }
    if (!who) throw new DeliverError(409, "This conversation isn't in a project, so there is nowhere to deliver this. Put it in your reply instead");
    return who;
  }

  async function folderOf(sessionID) {
    let folder;
    try { folder = await sessionFolder(sessionID); }
    catch (e) {
      console.warn("[deliver] couldn't read the conversation's folder:", e?.message ?? e);
      throw new DeliverError(503, "Couldn't read this conversation's folder; nothing was delivered. Try again");
    }
    if (!folder) throw bad("This conversation has no folder to deliver a file from");
    return folder;
  }
  /** The page file's bytes, read through ONE open handle (confinedFile.mjs): inside the folder, a regular file, at most `PAGE_MAX_BYTES` (enforced while reading), not empty. */
  async function readPage(folder, path) {
    let html;
    try { html = await readSource(folder, path, { maxBytes: PAGE_MAX_BYTES }); }
    catch (e) {
      if (!(e instanceof ConfinedFileError)) throw e;
      if (e.code === "too-large") throw bad(`The page is too large (at most ${PAGE_MAX_BYTES / (1024 * 1024)} MB)`);
      throw bad(e.message);
    }
    if (html.length === 0 || html.toString("utf8").trim() === "") throw bad("The page file is empty");
    return html;
  }

  /**
   * The library entry the producing task saved, as the link a report or page records; null when it saved none. The link only marks the row, so a library that can't be read
   * does not stop the delivery: it is logged and the report goes out without the marker.
   */
  async function researchLinkFor(sessionID) {
    try { return researchLinkOf(await researchOf({ sessionID })); }
    catch (e) { console.warn("[deliver] couldn't tell which research library entry this task saved, so the delivery carries no research link:", e?.message ?? e); return null; }
  }

  // `readFrom`: the box's copy of the file, when the call's `path` is on a task's machine (checked there to be inside its folder)
  async function deliver(request, { readFrom } = {}) {
    try {
      const { sessionID, messageID, callID, ...args } = request && typeof request === "object" ? request : {};
      for (const [k, v] of Object.entries({ sessionID, messageID, callID })) if (typeof v !== "string" || !v) throw bad(`${k} is required`);
      const ids = { sessionID, messageID, callID };
      const spec = parseDeliverArgs(args);
      await verify(ids, args);
      const who = await producer(ids, spec);

      const id = `art_${randomUUID()}`;
      let payload, size = null, preview = null, expiresAt = null, wroteBody = false, pageId = null, controls = null, boards = null;
      // a research result: a report or a page from a task that saved a library entry is linked to it (a text to paste is not one)
      const research = spec.kind === "report" || spec.kind === "page" ? await researchLinkFor(sessionID) : null;
      // a page a routine run delivers is drawn in that run's report (the run's own page); the routine's ONE Ready item stays its report, so the page is not "for you" as well
      const forUser = who.forUser && !(spec.kind === "page" && await isRoutineRun(sessionID));
      if (spec.kind === "text" || spec.kind === "report") {
        size = Buffer.byteLength(spec.body, "utf8");
        preview = spec.body.replace(/\s+/g, " ").trim().slice(0, PREVIEW_CHARS);
        payload = { bodyFile: `${id}.md`, chars: spec.body.length, ...(spec.kind === "report" && research ? { research } : {}) };
        await writeBody(id, spec.body);
        wroteBody = true;
      } else if (spec.kind === "link") {
        payload = { url: spec.url };
      } else if (spec.kind === "page") {
        const html = readFrom ? await readPage(dirname(readFrom), basename(readFrom)) : await readPage(await folderOf(sessionID), spec.path);
        // the box keeps its own copy (what was checked is what is stored), under an id nobody can guess; the marked feedback spots are read now, once
        pageId = genPageId();
        await writePage(pageId, html);
        size = html.length;
        // what the page says its own controls show, read once like the spots; a bad declaration is said to the agent and never stops the delivery
        const document = parsedOnce(html); // the two readers share one parse
        const declared = declaredIn(html, document);
        controls = declared.report;
        boards = boardsIn(html, document);
        payload = { pageId, size, feedback: feedbackSpots(html), ...(declared.views ? { views: declared.views } : {}), ...(research ? { research } : {}) };
      } else {
        const source = readFrom ? { real: readFrom, name: basename(spec.path) } : await fileInside(await folderOf(sessionID), spec.path);
        // what was checked is what is copied (the resolved path), shown under the name the model gave
        const pushed = await pushFile(source.real, sessionID, { messageID, callID, announce: false, name: source.name });
        if (!pushed?.ok) throw bad(pushed?.error ?? "The file couldn't be delivered");
        const name = basename(pushed.row.name ?? pushed.row.path);
        payload = { path: pushed.row.path, name, mime: mimeForName(name) ?? "application/octet-stream", size: pushed.row.size ?? null };
        size = pushed.row.size ?? null;
        preview = name;
        expiresAt = pushed.row.expiresAt ?? null;
      }

      const discard = async () => {
        if (wroteBody) await removeBody(id).catch((r) => console.warn("[deliver] couldn't remove an unused body:", r?.message ?? r));
        if (pageId) await removePage(pageId).catch((r) => console.warn("[deliver] couldn't remove an unused page:", r?.message ?? r));
      };
      const versionKey = `deliver:${who.scope}:${spec.kind === "page" ? "page:" : ""}${normaliseTitle(spec.title)}`; // (a page's versions are pages: the picker lists them)
      const dropped = [...(spec.answers?.dropped ?? [])];
      let out;
      try {
        // only a number that was sent for this page has somewhere to be shown
        let answers = spec.answers?.kept ?? [];
        if (answers.length) {
          const sent = new Set(book.sentNumbers(versionKey));
          const unsent = answers.filter((a) => !sent.has(a.n));
          if (unsent.length) dropped.push(`${unsent.map((a) => a.n).join(", ")} (not a sent change of this page)`);
          answers = answers.filter((a) => sent.has(a.n));
        }
        out = book.record({
          id, sourceKey: `deliver:${sessionID}:${messageID}:${callID}`, versionKey,
          project: who.project, itemId: who.itemId, requestId: who.requestId, jobId: who.jobId, sessionId: sessionID,
          kind: spec.kind, source: "deliver", title: spec.title, preview, payload: { ...payload, ...(spec.changes ? { changes: spec.changes } : {}), ...(answers.length ? { answers } : {}) }, size,
          agent: who.agent, agentName: who.agentName, model: who.model, forUser, createdAt: now(), expiresAt,
        });
      } catch (e) {
        await discard();
        throw e;
      }
      // a retried call is answered with the artifact the first one made; the body this retry wrote is not needed
      if (!out.created) await discard();
      // a later version of a page with no `changes`: it is delivered, and the model is told (only a page's screen shows the text)
      const noChanges = spec.kind === "page" && !spec.changes && out.previous;
      const answersDropped = dropped.length ? `Answers not kept: ${dropped.join(", ")}.` : null;
      return { status: 200, body: { ok: true, id: out.row.id, title: out.row.title, ...(noChanges ? { noChanges: true } : {}), ...(controls ? { controls } : {}), ...(boards ? { boards } : {}), ...(answersDropped ? { answersDropped } : {}) } };
    } catch (e) {
      if (e instanceof DeliverError) return { status: e.status, body: { error: e.message } };
      throw e;
    }
  }
  return deliver;
}
