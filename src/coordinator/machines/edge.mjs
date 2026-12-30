// The model login, added outside the machine: Freestyle's edge puts the headers on the one request a model turn needs.
// One rule per machine. Its header values are written to Freestyle and never read back (they return "***").
// A `login` is Claude's `{ token }`, or a route of `modelRoute.mjs` for any other model: `{ domain, path, headers }`.
import { PLACEHOLDER } from "../../server/modelRoute.mjs";

const CLAUDE = Object.freeze({ domain: "api.anthropic.com", path: "/v1/messages" });
const EDGE_ADDRESS = "2602:f470:1::28"; // what Freestyle's name server answers for a domain with a rule
const HOSTNAME = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/i;
const HEADER_NAME = /^[a-z0-9!#$%&'*+.^_`|~-]+$/;
const sh = (s) => `'${String(s).replaceAll("'", `'\\''`)}'`;

/** What the machine's one rule holds. Throws for anything that could not be sent, or could add a header of its own. */
function wanted(login) {
  const refuse = () => {
    throw new Error("no usable model login for this task");
  };
  if (login?.domain === undefined) {
    const token = login?.token;
    if (typeof token !== "string" || !/^[\x21-\x7e]+$/.test(token)) refuse();
    return { ...CLAUDE, headers: { authorization: `Bearer ${token}` } };
  }
  const { domain, path, headers } = login;
  const all = Object.entries(headers ?? {});
  if (!HOSTNAME.test(domain) || !String(path).startsWith("/") || !all.length) refuse();
  if (all.some(([name, value]) => !HEADER_NAME.test(name) || !/^[\x20-\x7e]+$/.test(value))) refuse();
  return { domain, path, headers };
}

/**
 * A command for the machine itself: one empty call to the run's own path, as its worker would make it. It prints nothing when the
 * answer says the edge put the login in (not 401, for a route not 403 either), else the status and the address the call went to.
 */
export function loginCheck(login) {
  const { domain, path, headers } = wanted(login);
  const claude = login.domain === undefined;
  const sent = [];
  // Placeholders for the edge to replace. None for Google's key header: Google answers a wrong key with 400 and no key with 403.
  if ("authorization" in headers) sent.push(`authorization: Bearer ${PLACEHOLDER}`);
  if (!claude && "x-api-key" in headers) sent.push(`x-api-key: ${PLACEHOLDER}`);
  if (claude || "x-api-key" in headers) sent.push("anthropic-version: 2023-06-01");
  if (claude) sent.push("anthropic-beta: oauth-2025-04-20");
  // (OpenCode Go answers 400 to a call without a session, whatever its key is: a wrong key would pass)
  else sent.push("x-opencode-session: ses_login_check", "x-session-id: ses_login_check");
  sent.push("content-type: application/json");
  const call = `curl -s -o /dev/null -w '%{http_code} %{remote_ip}' --connect-timeout 3 -m 4 -X POST ${sent.map((h) => `-H ${sh(h)}`).join(" ")} --data '{}' ${sh(`https://${domain}${path}`)}`;
  return `r=$(${call}); case "$r" in ""|000*|401*${claude ? "" : "|403*"}) echo "HTTP status \${r%% *}, address \${r#* }";; esac`;
}

/**
 * A command for a machine that reaches nothing by name. With a login rule, Freestyle sends every lookup to its own name server, which can
 * be dead for a machine's whole life, and plain lookups elsewhere are redirected to it (30 Dec 2026: most new machines). Encrypted ones are
 * not: the machine's resolver asks those, on the dead server's own address, because Freestyle's agent writes /etc/resolv.conf again every
 * second. Only Freestyle's server knows the edge's address, so that one is given here; `loginCheck` proves it.
 * Without `faulty` it does something only on a machine that was repaired before: a boot loses the address, and the login may go elsewhere now.
 */
export function repairNames(login, { faulty = false } = {}) {
  const conf = "/etc/systemd/resolved.conf.d/manta-names.conf";
  return [
    ...(faulty ? [] : [`[ -e ${conf} ] || exit 0`]),
    "server=$(awk '/^nameserver/ { print $2; exit }' /etc/resolv.conf)",
    "mkdir -p /etc/systemd/resolved.conf.d",
    `printf '[Resolve]\nDNS=1.1.1.1#cloudflare-dns.com 8.8.8.8#dns.google\nDNSOverTLS=yes\nDomains=~.\nDNSStubListenerExtra=%s\n' "$server" >${conf}`,
    'ip address replace "$server/32" dev lo',
    `sed -i '/ # manta-names$/d' /etc/hosts && echo '${EDGE_ADDRESS} ${wanted(login).domain} # manta-names' >>/etc/hosts`,
    "systemctl restart systemd-resolved",
    "for i in 1 2 3 4 5 6 7 8 9 10; do timeout 2 getent hosts github.com >/dev/null && exit 0; sleep 0.5; done",
    "exit 0",
  ].join("\n");
}

/** The inline rules of a new machine; `source: {}` is that machine, and the rules die with it. */
export function edgeRules(login, source = {}) {
  const { domain, path, headers } = wanted(login);
  return [{ action: "allow", domain, source, destination: { public: true }, match: { method: ["POST"], path: { exact: path } }, transform: [{ headers: { ...headers } }] }];
}

async function ruleOf(client, vmId, domain) {
  const rules = (await client.listRules(vmId)).filter((r) => r.source?.vmId === vmId);
  if (rules.length !== 1) throw new Error(rules.length ? `machine ${vmId} has more than one login rule` : `machine ${vmId} has no login rule for ${domain}`);
  return rules[0];
}

const namesOf = (transforms) => transforms.flatMap((t) => Object.keys(t.headers ?? {})).map((n) => n.toLowerCase()).sort();

/** Read the machine's rule back and compare what can be compared: host, match and header names. */
export async function checkRules(client, vmId, login) {
  const [asked] = edgeRules(login);
  const rule = await ruleOf(client, vmId, asked.domain);
  const same = rule.domain === asked.domain && rule.match?.path?.exact === asked.match.path.exact && String(rule.match?.method) === "POST" && String(namesOf(rule.transform ?? [])) === String(namesOf(asked.transform));
  if (!same) throw new Error(`machine ${vmId}: the login rule for ${asked.domain} is not the one asked for`);
  return rule;
}

/**
 * The login was refreshed, or is another one now (another seat, key or provider): the whole rule is replaced in place.
 * `sameAddress` (a running machine, whose engine keeps its config): only the header values may change → false, and nothing is
 * replaced, when the login goes elsewhere.
 */
export async function rotate(client, vmId, login, { sameAddress = false } = {}) {
  const [next] = edgeRules(login, { vmId });
  const rule = await ruleOf(client, vmId, next.domain);
  if (sameAddress && (rule.domain !== next.domain || rule.match?.path?.exact !== next.match.path.exact)) return false;
  await client.updateRule(rule.id, next);
  await checkRules(client, vmId, login);
  return true;
}
