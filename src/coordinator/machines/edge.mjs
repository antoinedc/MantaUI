// The model login, added outside the machine: Freestyle's edge puts the header on the one request a model turn needs.
// One rule per machine and model host. The token is written to Freestyle and never read back (it returns "***").

/** M1 is Claude only. */
export const HOSTS = Object.freeze([{ domain: "api.anthropic.com", method: "POST", path: "/v1/messages" }]);
/**
 * For the join's first real task, only when the test asks for it: GLM through an OpenCode Go key, the one path the engine calls. `env`:
 * what the engine needs on the machine to send the request at all; the edge replaces the header.
 */
export const OPENCODE_GO = Object.freeze([{ domain: "opencode.ai", method: "POST", path: "/inference/go/openai/v1/chat/completions", env: { OPENCODE_API_KEY: "placeholder-replaced-at-the-edge" } }]);
const HEADER = "authorization";

/** The inline rules of a new machine; `source: {}` is that machine, and the rules die with it. `login` = { token } of the task's seat. */
export function edgeRules(login, source = {}, hosts = HOSTS) {
  const token = login?.token;
  if (typeof token !== "string" || !/^[\x21-\x7e]+$/.test(token)) throw new Error("no usable model login for this task");
  return hosts.map(({ domain, method, path }) => ({ action: "allow", domain, source, destination: { public: true }, match: { method: [method], path: { exact: path } }, transform: [{ headers: { [HEADER]: `Bearer ${token}` } }] }));
}

/** Read the machine's rules back and compare what can be compared: host, match and header names. Returns them by host. */
export async function checkRules(client, vmId, hosts = HOSTS) {
  const rules = await client.listRules(vmId);
  return hosts.map(({ domain, method, path }) => {
    const rule = rules.find((r) => r.domain === domain && r.source?.vmId === vmId);
    if (!rule) throw new Error(`machine ${vmId} has no login rule for ${domain}`);
    const names = (rule.transform ?? []).flatMap((t) => Object.keys(t.headers ?? {})).map((n) => n.toLowerCase());
    if (rule.match?.path?.exact !== path || String(rule.match?.method) !== method || String(names) !== HEADER) throw new Error(`machine ${vmId}: the login rule for ${domain} is not the one asked for`);
    return rule;
  });
}

/** The seat's token was refreshed, or the seat changed: replace each rule in place. */
export async function rotate(client, vmId, login, hosts = HOSTS) {
  const next = edgeRules(login, { vmId }, hosts);
  const rules = await checkRules(client, vmId, hosts);
  for (const [i, rule] of rules.entries()) await client.updateRule(rule.id, next[i]);
  await checkRules(client, vmId, hosts);
}
