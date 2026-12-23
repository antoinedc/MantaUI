// What the e2e probes with a scripted model share: how far the script is, and running one turn to its end. Not a test file.

/** The N of "this request asks for the N-th tool call": the tool results the model has been sent. */
export function toolResultCount(body) {
  let n = 0;
  for (const m of body.messages ?? []) if (Array.isArray(m.content)) n += m.content.filter((c) => c.type === "tool_result").length;
  return n;
}

/** Send one prompt and wait for the turn to end. `api`: the sandbox's HTTP caller. */
export async function runTurn(api, sessionId, ms = 90_000) {
  await api("POST", `/api/session/${sessionId}/prompt`, { text: "go" });
  await Promise.race([api("POST", `/api/experimental/session/${sessionId}/wait`), new Promise((_, rej) => setTimeout(() => rej(new Error("turn timed out")), ms))]);
}
