// Small helpers the topic probes (topic-outcome-card.e2e.mjs, topic-tools.e2e.mjs) share. Not a test file.

/** `check(name, ok, detail)` prints one line per check and records it in `results` (the probe's exit code is read from them). */
export function createCheck() {
  const results = [];
  const check = (name, ok, detail = "") => {
    results.push({ name, ok: !!ok });
    console.log(`${ok ? "  ok " : "FAIL "} ${name}${!ok && detail ? `\n       ${String(detail).slice(0, 700)}` : ""}`);
  };
  return { results, check };
}

/** A JSON client for a sandboxed opencode (`sb` from sandbox.mjs): `api(method, path, body)` and `newSession()` on the sandbox's project folder. */
export function sandboxClient(sb) {
  const api = async (method, path, body) => {
    const res = await fetch(sb.url + path, { method, headers: { authorization: sb.auth, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    if (!res.ok) throw new Error(`${method} ${path} → ${res.status} ${text.slice(0, 200)}`);
    return text ? JSON.parse(text) : undefined;
  };
  const newSession = async () => (await api("POST", "/api/session", { location: { directory: sb.projectDir }, model: { providerID: "anthropic", id: "claude-haiku-4-5" } })).data.id;
  return { api, newSession };
}
