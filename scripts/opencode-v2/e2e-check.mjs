// The pass / fail lines the e2e probes print. Not a test file.

/** `{ results, check }`: `check(name, ok, detail)` prints one line, with the detail (cut to `max`) under a failure, or beside every line with `always`. */
export function createCheck({ max = 900, always = false } = {}) {
  const results = [];
  const check = (name, ok, detail = "") => {
    results.push({ name, ok: !!ok });
    const shown = detail && (always || !ok) ? String(detail).slice(0, max) : "";
    console.log(`${ok ? "  ok " : "FAIL "} ${name}${shown ? (always ? `  [${shown}]` : `\n       ${shown}`) : ""}`);
  };
  return { results, check };
}
