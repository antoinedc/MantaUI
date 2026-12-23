// The request shape OpenCode builds for OpenAI's Responses API (from 2.3.2 on, checked on the pinned binary by gpt62-body.e2e.mjs and
// openai-ws-fingerprint.e2e.mjs): the system prompt is one leading `developer` item of `input`, and there is no `instructions`.
// Not a test file.

/** The text of a body's first `input` item: a string, or a list of text parts. */
export function firstInputText(body) {
  const c = body?.input?.[0]?.content;
  return typeof c === "string" ? c : Array.isArray(c) ? c.map((p) => p?.text ?? "").join("") : "";
}

/** Exactly one developer item, leading, holding the system prompt (thousands of characters); no `instructions`. */
export const hasNativeSystemShape = (body) =>
  !!body &&
  !("instructions" in body) &&
  body.input?.[0]?.role === "developer" &&
  body.input.filter((i) => i.role === "developer").length === 1 &&
  firstInputText(body).length > 5_000;
