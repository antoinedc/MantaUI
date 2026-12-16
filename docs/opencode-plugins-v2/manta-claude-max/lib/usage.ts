// What a model response says about the prompt cache, read WITHOUT changing the response (observation only, for the request
// fingerprint log: lib/fingerprint.ts `result`).
//
//   Anthropic  `message_start` carries message.usage {input_tokens, cache_read_input_tokens, cache_creation_input_tokens};
//              `message_delta` and a non-streamed body carry `usage` at the top. input_tokens is the UNCACHED input.
//   OpenAI     `response.completed` carries response.usage {input_tokens (total), input_tokens_details.cached_tokens}; the uncached
//              input is the difference. OpenAI reports no cache write.
//
// Pure text in, numbers out; never throws. Only the counts leave this module: no text of the response is kept.

import type { CacheResult } from "./fingerprint.ts";

export type UsageProvider = "claude" | "codex";

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null);

/** The cache counts of one parsed event / body, or null when it carries none. */
export function cacheCountsOf(provider: UsageProvider, json: any): Pick<CacheResult, "read" | "write" | "input"> | null {
  if (!json || typeof json !== "object") return null;
  if (provider === "claude") {
    const u = json.message?.usage ?? json.usage;
    if (!u || typeof u !== "object") return null;
    const read = num(u.cache_read_input_tokens);
    const write = num(u.cache_creation_input_tokens);
    const input = num(u.input_tokens);
    return read === null && write === null && input === null ? null : { read, write, input };
  }
  const u = json.response?.usage ?? json.usage;
  if (!u || typeof u !== "object") return null;
  const total = num(u.input_tokens);
  const cached = num(u.input_tokens_details?.cached_tokens);
  if (total === null && cached === null) return null;
  return { read: cached, write: null, input: total === null ? null : Math.max(0, total - (cached ?? 0)) };
}

/** The JSON of one SSE event (its `data:` lines) or of a plain JSON body; null when it is neither. */
function jsonOfEvent(event: string): any {
  try {
    const data = event
      .split(/\r?\n/)
      .filter((l) => l.startsWith("data:"))
      .map((l) => l.slice(5).trimStart())
      .join("\n");
    return JSON.parse(data || event);
  } catch {
    return null;
  }
}

/**
 * Feed it the decoded text of a response as it arrives; `counts()` is what the events said so far (later events override earlier
 * ones field by field, as Anthropic's `message_delta` restates the totals). Only events that mention usage are parsed.
 */
export function createUsageTap(provider: UsageProvider) {
  let buffer = "";
  const got: { read: number | null; write: number | null; input: number | null } = { read: null, write: null, input: null };
  let seen = false;
  const take = (event: string) => {
    if (!event.includes("usage")) return;
    const c = cacheCountsOf(provider, jsonOfEvent(event));
    if (!c) return;
    seen = true;
    if (c.read !== null) got.read = c.read;
    if (c.write !== null) got.write = c.write;
    if (c.input !== null) got.input = c.input;
  };
  return {
    push(text: string): void {
      buffer += text;
      for (;;) {
        const lf = buffer.indexOf("\n\n");
        const crlf = buffer.indexOf("\r\n\r\n");
        if (lf === -1 && crlf === -1) break;
        const useCrlf = crlf !== -1 && (lf === -1 || crlf < lf);
        const end = useCrlf ? crlf : lf;
        take(buffer.slice(0, end));
        buffer = buffer.slice(end + (useCrlf ? 4 : 2));
      }
    },
    /** What was seen; the unterminated tail (a plain JSON body, a last event with no blank line) is read now. */
    counts(): Pick<CacheResult, "read" | "write" | "input"> | null {
      if (buffer.trim()) {
        take(buffer);
        buffer = "";
      }
      return seen ? { ...got } : null;
    },
  };
}

/**
 * A copy of `response` whose body passes through unchanged (same chunks, same backpressure, same cancel) while `onEnd` learns the
 * cache counts when the body ends or is cancelled. A response with no body reports at once. `onEnd` never throws into the stream.
 */
export function tapResponse(
  response: Response,
  provider: UsageProvider,
  onEnd: (result: CacheResult) => void,
): Response {
  const status = response.status;
  const done = (counts: Pick<CacheResult, "read" | "write" | "input"> | null) => {
    try {
      onEnd({ status, read: counts?.read ?? null, write: counts?.write ?? null, input: counts?.input ?? null });
    } catch {
      /* observation must never touch the response */
    }
  };
  if (!response.body) {
    done(null);
    return response;
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const tap = createUsageTap(provider);
  let ended = false;
  const finish = () => {
    if (ended) return;
    ended = true;
    done(tap.counts());
  };
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const { done: eof, value } = await reader.read();
      if (eof) {
        try {
          tap.push(decoder.decode());
        } catch {
          /* observation only */
        }
        finish();
        controller.close();
        return;
      }
      try {
        tap.push(decoder.decode(value, { stream: true }));
      } catch {
        /* observation only */
      }
      controller.enqueue(value);
    },
    cancel(reason) {
      finish();
      return reader.cancel(reason);
    },
  });
  return new Response(stream, { status, statusText: response.statusText, headers: response.headers });
}
