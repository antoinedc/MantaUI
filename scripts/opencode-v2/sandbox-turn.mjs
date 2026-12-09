// One scripted turn against a sandboxed OpenCode V2 (sandbox.mjs) whose model is mock-anthropic.mjs, and the REAL provider request it sent
// (captured by the mock server, after every plugin hook ran). Shared by the tool-scoping spike / e2e and the footprint report.

/** A JSON client for a started sandbox: throws on a non-2xx answer with the start of its body. */
export function sandboxApi(sb) {
  return async (method, path, body) => {
    const res = await fetch(sb.url + path, { method, headers: { authorization: sb.auth, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    if (!res.ok) throw new Error(`${method} ${path} -> ${res.status} ${text.slice(0, 300)}`);
    return text ? JSON.parse(text) : undefined;
  };
}

/**
 * Create a session (`session`: extra body fields such as `agent` or `permissions`), send one prompt, wait for the turn to end and return
 * `{ sid, main }`: `main` is the first request that carried tools (the title and other side requests carry none), or null.
 */
export async function runOneTurn(sb, mock, { model = "claude-haiku-4-5", text = "Reply with exactly these words: one", session = {}, onSession } = {}) {
  const api = sandboxApi(sb);
  const sid = (await api("POST", "/api/session", { location: { directory: sb.projectDir }, model: { providerID: "anthropic", id: model }, ...session })).data.id;
  onSession?.(sid);
  const from = mock.requests.length;
  await api("POST", `/api/session/${sid}/prompt`, { text });
  await api("POST", `/api/experimental/session/${sid}/wait`);
  await new Promise((r) => setTimeout(r, 400)); // let the title / side requests land
  return { sid, main: mock.requests.slice(from).find((r) => (r.body.tools ?? []).length > 0) ?? null };
}
