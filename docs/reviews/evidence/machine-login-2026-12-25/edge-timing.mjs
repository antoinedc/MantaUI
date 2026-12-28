// Does Freestyle put the header in on every call of a new machine, and after a pause, a login change and a wake? Made-up token, echo service.
// Needs the freestyle package (0.2.20) and FREESTYLE_API_KEY; makes and deletes its own machines: node edge-timing.mjs <machines> <seconds>
import { Freestyle } from "freestyle";
const f = new Freestyle({ apiKey: process.env.FREESTYLE_API_KEY, fetch: (i, o) => globalThis.fetch(i, o) });
const N = Number(process.argv[2] ?? 1), SECS = Number(process.argv[3] ?? 25);
const rule = (v, source) => ({ action: "allow", domain: "postman-echo.com", source, destination: { public: true }, match: { method: ["POST"], path: { exact: "/post" } }, transform: [{ headers: { authorization: `Bearer ${v}` } }] });
// one line per try: ms since start, address used, what the far side saw (E1/E2 = put in by the edge, PH = the placeholder went out, NONE = no header)
const loop = (s) => `S=$(date +%s%3N); while [ $(( $(date +%s%3N) - S )) -lt ${s * 1000} ]; do for h in PH NONE; do if [ $h = PH ]; then A="authorization: Bearer PH"; else A="x-none: 1"; fi; O=$(curl -sS -m 8 -w ' ip=%{remote_ip} code=%{http_code}' -X POST -H "$A" 'https://postman-echo.com/post?beta=true' 2>&1 | tr -d '\\n'); G=$(echo "$O" | grep -oE '"authorization": ?"[^"]*"' | grep -oE 'E[0-9]+|PH'); echo "$(( $(date +%s%3N) - S )) sent=$h got=\${G:-NONE} $(echo "$O" | grep -oE 'ip=.*')"; done; sleep 0.4; done`;
const made = new Set();
const clean = async () => { for (const id of made) await f.vms.delete(id).then(() => made.delete(id), (e) => console.log("delete failed", id, e?.message)); };
const bad = (out) => out.split("\n").filter((l) => l && !/got=E/.test(l));
const sum = (n, phase, out, want) => { const ls = out.trim().split("\n"); const b = bad(out); const old = ls.filter((l) => /got=E/.test(l) && !l.includes(`got=${want} `)); console.log(`vm${n} ${phase}: ${ls.length} calls, not put in: ${b.length}, old value: ${old.length}; first: ${ls[0]}`); for (const l of b.slice(0, 6)) console.log("    ", l); if (old.length) console.log("     last old:", old.at(-1)); };
const run = async (id, s) => (await f.vms.ref(id).exec({ command: loop(s), linuxUser: "root", timeoutMs: (s + 40) * 1000 })).stdout ?? "";
async function one(n) {
  const t0 = Date.now();
  const { data } = await f.vms.create({ slug: `dev-mantaui-edge-${Date.now().toString(36)}-${n}`, snapshotId: "freestyle/ubuntu-sm", ttlSeconds: 900, metadata: { purpose: "dev-build", project: "mantaui" }, firewall: { rules: [{ action: "allow", source: {}, destination: { public: true } }] }, tls: { rules: [rule("E1", {})] } });
  made.add(data.id);
  console.log(`vm${n} created in ${Date.now() - t0} ms`);
  sum(n, "new", await run(data.id, SECS), "E1");
  const vm = f.vms.ref(data.id);
  await vm.pause();
  const { rules } = await f.tls.rules.list({ vmId: data.id });
  await f.tls.rules.update(rules[0].id, rule("E2", { vmId: data.id }));
  await vm.start();
  sum(n, "woken after a login change", await run(data.id, 12), "E2");
}
process.on("SIGTERM", () => clean().finally(() => process.exit(1)));
try { for (const r of await Promise.allSettled(Array.from({ length: N }, (_, i) => one(i)))) if (r.status === "rejected") console.log("failed:", String(r.reason?.message).slice(0, 300)); } finally { await clean(); console.log("left:", made.size); }
