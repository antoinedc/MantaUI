// Reasoning that another provider produced must not be replayed to Anthropic.
//
// A conversation can run on several providers (DeepSeek-style, OpenAI, Kimi, ...). Each assistant turn keeps its
// reasoning in the history. When the model is switched to Claude, that history is sent to Anthropic, and reasoning
// that Anthropic did not produce has no valid thinking-block form there (a thinking block needs Anthropic's own
// signature). OpenCode either drops such a part or demotes it to plain assistant text; plain text that reads as the
// model's reasoning is exactly what Anthropic refuses with `stop_details.category: "reasoning_extraction"`
// ("Earlier assistant turns ... that show reasoning in tags might also trigger this refusal",
// platform.claude.com/docs/en/build-with-claude/refusals-and-fallback). The refusal then repeats on every turn
// until the model is switched back (issue #97: ~450 turns of history, every turn refused for 2.5 h).
//
// So before an Anthropic request goes out we remove every reasoning part that carries no Anthropic thinking, i.e.
// no signature and no redacted payload under the `anthropic` metadata key. Anthropic's own thinking is never
// touched: its signature covers the block, and the current tool loop needs it back exactly as it was streamed.
// Only the outgoing request changes; the transcript the user sees is not edited.

const KEY = "anthropic";

function isAnthropicThinking(part: any): boolean {
  // `providerMetadata` is the hook-side name, `native` the newer one; both can be present.
  for (const bag of [part?.providerMetadata, part?.native]) {
    const own = bag?.[KEY];
    if (own && typeof own === "object") {
      if (typeof own.signature === "string" && own.signature.trim() !== "") return true;
      if (typeof own.redactedData === "string" && own.redactedData !== "") return true;
    }
  }
  return false;
}

/**
 * Remove, in place, the reasoning parts of assistant messages that Anthropic did not produce.
 * Returns how many were removed. A message left with no parts stays in the list (the request builder skips it).
 */
export function dropForeignReasoning(messages: unknown): number {
  if (!Array.isArray(messages)) return 0;
  let dropped = 0;
  for (const message of messages) {
    if (message?.role !== "assistant" || !Array.isArray(message.content)) continue;
    const kept = message.content.filter((part: any) => part?.type !== "reasoning" || isAnthropicThinking(part));
    if (kept.length === message.content.length) continue;
    dropped += message.content.length - kept.length;
    message.content = kept;
  }
  return dropped;
}
