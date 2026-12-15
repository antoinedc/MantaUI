// The pass/fail reporter the live opencode-v2 smoke scripts (c1-smoke, plugin-pack.e2e) share.
export function createChecker() {
  const results = [];
  function check(name, ok, detail = "") {
    results.push({ name, ok: !!ok });
    console.log(`${ok ? "  ok " : "FAIL "} ${name}${!ok && detail ? `\n       ${detail}` : ""}`);
  }
  return { results, check };
}
