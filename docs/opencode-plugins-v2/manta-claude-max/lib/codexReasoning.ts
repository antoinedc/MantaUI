// OpenAI's hidden reasoning is tied to the ChatGPT account that made it (tracker #63, docs/reviews/2026-12-23-owner-review-codex-ws-seats.md).
//
// Each turn's reasoning comes back encrypted, and OpenCode replays it with the history. When the conversation moves to another account,
// OpenAI may refuse the request (`invalid_encrypted_content`), and every later one with it: OpenCode has no recovery of its own.
//
// Nothing is removed until OpenAI refuses, so an account that accepts the old reasoning keeps it. On a refusal the reasoning the request
// carried is remembered, OpenCode is told to try the turn once more, and those items are left out from then on (reasoning made after
// that is kept). A second refusal with nothing left to remove ends the turn, so it cannot loop. Only the outgoing request changes: the
// transcript is not edited. Held in memory only: after a restart it costs one more refused request.

import { createHash } from "node:crypto";

const MAX_SESSIONS = 500;
/** Request kinds that replay history but are not what a refusal is about: they are filtered, never recorded. */
const UNRECORDED = "generate";

const hashOf = (blob: string): string => createHash("sha256").update(blob).digest("hex").slice(0, 16);

/** Is this `retry` hook error OpenAI refusing reasoning it cannot decrypt? By code; by the message only when there is no code. */
export function isForeignReasoningRefusal(error: any): boolean {
  let detail: any = null;
  try {
    const body = JSON.parse(error?.response?.body);
    detail = body?.error ?? body?.response?.error ?? body;
  } catch {
    /* no JSON body: the message is all there is */
  }
  if (typeof detail?.code === "string" && detail.code) return detail.code === "invalid_encrypted_content";
  return /encrypted content\b.*could not be verified/is.test(`${detail?.message ?? ""} ${error?.message ?? ""}`);
}

/** The metadata bags of a message part (`providerMetadata` is the hook-side name, `native` the newer one). */
const BAGS = ["providerMetadata", "native"] as const;

function valuesOf(part: any, field: "reasoningEncryptedContent" | "itemId"): string[] {
  const out: string[] = [];
  for (const bag of BAGS) {
    for (const own of Object.values<any>(part?.[bag] ?? {})) if (typeof own?.[field] === "string" && own[field]) out.push(own[field]);
  }
  return out;
}

/** A copy of `part` without its server item id. */
function withoutItemId(part: any): any {
  if (!valuesOf(part, "itemId").length) return part;
  const copy = { ...part };
  for (const bag of BAGS) {
    if (!copy[bag]) continue;
    copy[bag] = Object.fromEntries(
      Object.entries<any>(copy[bag]).map(([key, own]) => {
        if (!own || typeof own !== "object") return [key, own];
        const { itemId: _dropped, ...rest } = own;
        return [key, rest];
      }),
    );
  }
  return copy;
}

export function createCodexReasoning() {
  const refused = new Map<string, Set<string>>(); // session id -> hashes of the reasoning no longer sent
  const carried = new Map<string, Map<string, string[]>>(); // session id -> request kind -> hashes its last request carried

  const put = <V>(map: Map<string, V>, key: string, value: V) => {
    map.delete(key);
    map.set(key, value);
    if (map.size > MAX_SESSIONS) map.delete(map.keys().next().value as string);
  };

  /**
   * On a request's messages, in place: leave refused reasoning out, and note what goes out. A turn that lost all its reasoning also
   * loses its parts' server item ids: OpenAI refuses an id whose reasoning item is missing. Returns how many parts were left out.
   */
  function filter(sessionID: string, messages: unknown, kind: string): number {
    if (!Array.isArray(messages)) return 0;
    const bad = refused.get(sessionID);
    const sending: string[] = [];
    let dropped = 0;
    for (const message of messages) {
      if (message?.role !== "assistant" || !Array.isArray(message.content)) continue;
      const reasoning = message.content.filter((p: any) => p?.type === "reasoning");
      const badIds = new Set<string>(); // one reasoning item can be several parts, with the blob on only one of them
      const isBad = (p: any) => valuesOf(p, "reasoningEncryptedContent").some((blob) => bad?.has(hashOf(blob)));
      for (const p of reasoning) if (isBad(p)) for (const id of valuesOf(p, "itemId")) badIds.add(id);
      const gone = new Set(reasoning.filter((p: any) => isBad(p) || valuesOf(p, "itemId").some((id) => badIds.has(id))));
      for (const p of reasoning) {
        if (!gone.has(p)) for (const blob of valuesOf(p, "reasoningEncryptedContent")) sending.push(hashOf(blob));
      }
      if (!gone.size) continue;
      dropped += gone.size;
      const kept = message.content.filter((p: any) => !gone.has(p));
      message.content = reasoning.length > gone.size ? kept : kept.map(withoutItemId);
    }
    if (kind !== UNRECORDED) {
      const kinds = carried.get(sessionID) ?? new Map<string, string[]>();
      kinds.set(kind, sending);
      put(carried, sessionID, kinds);
    }
    return dropped;
  }

  /**
   * The same on an already-built request body (compaction resends the request it built, so no hook sees its messages again).
   * Returns the new body text, or null when there is nothing to take out.
   */
  function filterBody(sessionID: string, text: string): string | null {
    const bad = refused.get(sessionID);
    if (!bad?.size) return null;
    let body: any;
    try {
      body = JSON.parse(text);
    } catch {
      return null;
    }
    if (!Array.isArray(body?.input)) return null;
    let dropped = 0;
    let orphaned = false; // the items after a removed reasoning item belong to it, up to the next reasoning item or user message
    const input = [];
    for (const item of body.input) {
      if (item?.type === "reasoning") {
        orphaned = typeof item.encrypted_content === "string" && bad.has(hashOf(item.encrypted_content));
        if (orphaned) {
          dropped++;
          continue;
        }
      } else if (item?.role === "user") orphaned = false;
      if (orphaned && item && "id" in item) {
        const { id: _dropped, ...rest } = item;
        input.push(rest);
      } else input.push(item);
    }
    return dropped ? JSON.stringify({ ...body, input }) : null;
  }

  /**
   * The `retry` hook, for a refusal: retry at once when the request carried reasoning not yet left out, else end the turn.
   * Returns how many items were newly refused, or null when the error is something else (the event is then untouched).
   */
  function onRetry(event: any): number | null {
    const sessionID = event?.sessionID;
    if (typeof sessionID !== "string" || !isForeignReasoningRefusal(event.error)) return null;
    const bad = refused.get(sessionID) ?? new Set<string>();
    const before = bad.size;
    for (const hashes of carried.get(sessionID)?.values() ?? []) for (const hash of hashes) bad.add(hash);
    const added = bad.size - before;
    if (added) put(refused, sessionID, bad);
    event.decision = added ? { retry: true, delay: 0 } : { retry: false };
    return added;
  }

  return { filter, filterBody, onRetry };
}

export type CodexReasoning = ReturnType<typeof createCodexReasoning>;

// The host imports a fresh copy of the plugin at every location boot: what was refused is kept for the whole process.
const STATE_KEY = Symbol.for("manta.claude-max.codex-reasoning");
export function processCodexReasoning(): CodexReasoning {
  return ((globalThis as any)[STATE_KEY] ??= createCodexReasoning());
}
