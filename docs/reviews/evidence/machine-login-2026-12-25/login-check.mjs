// The check a machine gets before its worker starts (`loginCheck` in src/coordinator/machines/edge.mjs), run on real machines:
// one with no login rule and one with a made-up login. Both must fail it with a 401. No real login is used.
// Run from the repo root: FREESTYLE_API_KEY=… node docs/reviews/evidence/machine-login-2026-12-25/login-check.mjs
// (FREESTYLE_SDK=/path/to/node_modules/freestyle/dist/index.mjs when the package isn't installed here.) Deletes its own machines.
import { edgeRules, HOSTS, loginCheck } from "../../../../src/coordinator/machines/edge.mjs";

const { Freestyle } = await import(process.env.FREESTYLE_SDK ?? "freestyle");
const f = new Freestyle({ apiKey: process.env.FREESTYLE_API_KEY, fetch: (i, o) => globalThis.fetch(i, o) });
const made = new Set();
const clean = async () => {
  for (const id of made) await f.vms.delete(id).then(() => made.delete(id), (e) => console.log("delete failed", id, e?.message));
};
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => clean().finally(() => process.exit(1)));
const command = loginCheck(HOSTS);
try {
  for (const [what, rules] of [["no login rule", []], ["made-up login", edgeRules({ token: `sk-ant-oat01-${"made-up-".repeat(12)}AA` })]]) {
    const { data } = await f.vms.create({ slug: `dev-mantaui-login-${Date.now().toString(36)}`, snapshotId: "freestyle/ubuntu-sm", ttlSeconds: 600, metadata: { purpose: "dev-build", project: "mantaui" }, firewall: { rules: [{ action: "allow", source: {}, destination: { public: true } }] }, ...(rules.length ? { tls: { rules } } : {}) });
    made.add(data.id);
    const run = async (c) => {
      const from = Date.now();
      const r = await f.vms.ref(data.id).exec({ command: c, linuxUser: "root", timeoutMs: 30000 });
      return { out: (r.stdout ?? "").trim(), code: r.statusCode, ms: Date.now() - from };
    };
    await run("true");
    for (let i = 1; i <= 3; i++) {
      const [bare, check] = [await run("true"), await run(command)];
      console.log(`${what}, try ${i}: ${check.out ? "FAILS" : "passes"} [${check.out}] exit ${check.code}; ${check.ms} ms (an empty command: ${bare.ms} ms)`);
    }
    // what Anthropic said: in the second case its words differ, which shows that the edge put the made-up login in
    const said = await run(command.replace(/^r=\$\((curl .*?)\); case .*$/, "$1").replace("-o /dev/null ", "").replace(/ -w '[^']*'/, ""));
    console.log(`${what}, answer: ${said.out.slice(0, 200)}`);
  }
} finally {
  await clean();
  console.log("machines left:", made.size);
}
