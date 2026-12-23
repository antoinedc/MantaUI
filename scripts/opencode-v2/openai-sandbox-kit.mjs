// What the OpenAI sandbox e2e files share (gpt62-body.e2e.mjs, openai-ws-fingerprint.e2e.mjs): the FAKE ChatGPT login, the sandbox's API
// client and the event-stream framing of their mock OpenAI. Not a test file.

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
/** A JWT-shaped FAKE ChatGPT access token (header.claims.signature, no real signature): OpenCode reads the claims to decide it is a plan login. */
export const FAKE_JWT = `${b64({ alg: "none" })}.${b64({ "https://api.openai.com/auth": { chatgpt_account_id: "sandbox-acct", chatgpt_plan_type: "plus" }, exp: Math.floor(Date.now() / 1000) + 3600 })}.sig`;

export const sse = (events) => events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("");

/** A call to the sandbox's OpenCode server; a non-2xx answer throws. */
export const sandboxApi = (sb) => async (method, path, body) => {
  const r = await fetch(sb.url + path, { method, headers: { authorization: sb.auth, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  if (!r.ok) throw new Error(`${method} ${path} → ${r.status} ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : {};
};

/** Sign the sandbox's `openai` integration in with the fake ChatGPT login, once its OAuth method is listed. */
export async function loginFakeChatgpt(api) {
  const deadline = Date.now() + 30_000;
  let method;
  while (Date.now() < deadline && !method) {
    const r = await api("GET", "/api/integration/openai").catch(() => null);
    method = r?.data?.methods?.find((m) => m.type === "oauth");
    if (!method) await new Promise((r) => setTimeout(r, 500));
  }
  await api("POST", "/api/credential", {
    integrationID: "openai",
    activate: true,
    value: { type: "oauth", methodID: "chatgpt-browser", access: FAKE_JWT, refresh: "sandbox-refresh", expires: Date.now() + 3_600_000, metadata: { accountID: "sandbox-acct" } },
  });
}
