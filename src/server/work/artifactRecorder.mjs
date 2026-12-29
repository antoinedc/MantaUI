// The automatic writers (spec §2.3): `send_file` and `serve_page` record an artifact after they succeed. A writer never changes the tool's
// answer: a failure is logged and the tool call has its own record in the transcript (accepted loss, spec §2.3).
//
// Deliberately NOT here: the `deliver` tool and PR artifacts (W6), the context text (W5). `forUserOf` already takes the `deliver` arguments so
// W6 uses the same rule.
import { openSendable } from "../sendableFile.mjs";
import { basename } from "node:path";
import { mimeForName } from "../media.mjs";

const TITLE_SCAN_BYTES = 16 * 1024;

/**
 * Does the artifact count as Ready ("for you")? True when any of:
 *  (a) the producing run's item, or the session's request, is tied to a request a person made;
 *  (b) a chat Manta leads made it in a turn answering a person;
 *  (c) `send_file` was called with notify:true;
 *  (d) `deliver` was called with for_user:true (the default).
 * `deliver` with for_user:false is never for the user, whatever else holds.
 */
export function forUserOf({ source, notify = false, forUser, requestLinked = false, answersPerson = false }) {
  if (source === "deliver") return forUser !== false;
  return requestLinked === true || answersPerson === true || notify === true;
}

/** The producing message → the facts the recorder needs. `isUserAuthored(messageID, {sessionID})` is the prompt-origin record (a person typed it). */
export async function turnFromMessage(message, { sessionID, isUserAuthored }) {
  const info = message?.info;
  if (!info) return null;
  const parent = typeof info.parentID === "string" && info.parentID ? info.parentID : null;
  return {
    byPerson: parent ? (await isUserAuthored(parent, { sessionID })) === true : false,
    agent: typeof info.agent === "string" && info.agent ? info.agent : null,
    model: typeof info.providerID === "string" && info.providerID && typeof info.modelID === "string" && info.modelID ? `${info.providerID}/${info.modelID}` : null,
  };
}

/**
 * @param {{ book, runs: { producerOf }, turnOf: (a: {sessionID: string, messageID: string|null}) => Promise<{byPerson: boolean, agent?: string|null, model?: string|null}|null>,
 *   projectOfSession: (sessionID: string) => Promise<string|null>, agentNameOf?: (slug: string) => string|null, now?: () => number, warn?: Function }} deps
 *   `turnOf` reads the producing message once (who it answers, which agent and model made it); `projectOfSession` is the registry lookup of the
 *   session's folder, for a session the request store doesn't know.
 */
export function createArtifactRecorder({ book, runs, turnOf, projectOfSession, agentNameOf = () => null, now = Date.now, warn = console.warn }) {
  /** Who and where: the project, item, run and request of the producing session, plus whether it counts as for the user. null = record nothing. */
  async function bindProducer({ sessionID, messageID, source, notify, forUser }) {
    const producer = runs.producerOf(sessionID);
    const project = producer?.project ?? (await projectOfSession(sessionID));
    if (!project) return null; // a session of no project records nothing
    let turn = null;
    if (messageID) {
      // One read of the producing message: who it answers, which agent and model made it. If it can't be read the artifact is still recorded;
      // only rule (b) and the producer's name are lost, and the log says so.
      try { turn = await turnOf({ sessionID, messageID }); }
      catch (e) { warn("[artifacts] couldn't read the producing message:", e?.code ?? e?.message ?? e); }
    }
    const agent = producer?.agent ?? turn?.agent ?? null;
    return {
      project, itemId: producer?.itemId ?? null, requestId: producer?.requestId ?? null, jobId: producer?.jobId ?? null,
      agent, agentName: producer?.agentName ?? (agent ? agentNameOf(agent) : null), model: producer?.model ?? turn?.model ?? null,
      forUser: forUserOf({ source, notify, forUser, requestLinked: producer?.requestLinked === true, answersPerson: turn?.byPerson === true }),
      scope: producer?.itemId ?? project,
    };
  }

  const guarded = async (what, fn) => {
    try { return await fn(); }
    catch (e) { warn(`[artifacts] couldn't record ${what}:`, e?.code ?? e?.message ?? e); return null; }
  };

  return {
    bindProducer,
    /** After `pushArtifact` returned ok. `row` is the outbox row it returned. */
    file({ sessionID, messageID, callID, notify, row, receiptId = null }) {
      return guarded("a sent file", async () => {
        const who = await bindProducer({ sessionID, messageID, source: "send_file", notify });
        if (!who) return null;
        const name = basename(row.name ?? row.path);
        const ids = messageID && callID ? `${messageID}:${callID}` : `${name}:${Math.trunc(row.mtime ?? 0)}`;
        return book.record({
          sourceKey: `file:${sessionID}:${ids}`, versionKey: `file:${who.scope}:${name}`,
          project: who.project, itemId: who.itemId, requestId: who.requestId, jobId: who.jobId, sessionId: sessionID,
          kind: "file", source: "send_file", title: name, preview: name,
          payload: { path: row.path, name, mime: mimeForName(name) ?? "application/octet-stream", size: row.size ?? null, ...(receiptId ? { receiptId } : {}) },
          size: row.size ?? null, agent: who.agent, agentName: who.agentName, model: who.model, forUser: who.forUser,
          createdAt: now(), expiresAt: row.expiresAt ?? null,
        });
      });
    },
    /** After `registerPage` returned ok: `result` is its `{url, subdomain, expiresAt}`. */
    page({ sessionID, messageID, callID, filePath, result, receiptId = null }) {
      return guarded("a served page", async () => {
        const who = await bindProducer({ sessionID, messageID, source: "serve_page" });
        if (!who) return null;
        const ids = messageID && callID ? `${messageID}:${callID}` : `${result.subdomain}:${result.expiresAt ?? 0}`;
        const title = (await pageTitle(filePath)) ?? result.subdomain;
        return book.record({
          sourceKey: `page:${sessionID}:${ids}`, versionKey: `page:${result.subdomain}`,
          project: who.project, itemId: who.itemId, requestId: who.requestId, jobId: who.jobId, sessionId: sessionID,
          kind: "link", source: "serve_page", title, preview: null,
          payload: { url: result.url, subdomain: result.subdomain, expiresAt: result.expiresAt ?? null, ...(receiptId ? { receiptId } : {}) },
          agent: who.agent, agentName: who.agentName, model: who.model, forUser: who.forUser,
          createdAt: now(), expiresAt: result.expiresAt ?? null,
        });
      });
    },
  };
}

/** The page's own <title>, from the first 16 KB of the file; null when it has none or can't be read (the title then falls back to the name). */
async function pageTitle(filePath) {
  let head;
  try {
    const opened = await openSendable(filePath);
    if (!opened) return null;
    const fh = opened.handle;
    try {
      const buf = Buffer.alloc(TITLE_SCAN_BYTES);
      const { bytesRead } = await fh.read(buf, 0, TITLE_SCAN_BYTES, 0);
      head = buf.subarray(0, bytesRead).toString("utf8");
    } finally { await fh.close(); }
  } catch (e) { if (e?.code === "ENOENT" || e?.code === "EACCES" || e?.name === "RefusedFileError") return null; throw e; }
  const m = /<title[^>]*>([^<]{1,200})<\/title>/i.exec(head);
  const t = m?.[1]?.replace(/\s+/g, " ").trim();
  return t || null;
}
