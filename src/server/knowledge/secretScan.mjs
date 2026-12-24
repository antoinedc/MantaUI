// secretScan.mjs — the secret scanner every knowledge write passes through (spec §9.1).
//
// secretlint's recommended preset minus its `secretlint-disable` comments (shipped inside @secretlint/core 14 as
// `@secretlint/core/builtin` → `presetRecommend`) PLUS an exact-match check
// against the values in Manta's own secrets store. A hit redacts (notes) or
// drops the decision (store commits, managed blocks, PR text, commit messages).
//
// Fails CLOSED: when the scanner library cannot be loaded, `scan` reports
// `unavailable: true` and callers refuse to write.

import { createHash } from "node:crypto";
import { loadSecretsStrict } from "../secrets.mjs";

export const REDACTED = "[REDACTED]";
// Values shorter than this are never treated as secrets (a 4-char "true"
// password would redact half the language).
export const MIN_SECRET_LENGTH = 8;

async function defaultLoadLint() {
  const core = await import("@secretlint/core");
  const builtin = await import("@secretlint/core/builtin");
  // without the rule that lets `secretlint-disable` comments switch the check off: whoever writes the text could then hide a secret in it
  const rules = builtin.recommendedRules.filter((r) => r.meta.id !== "@secretlint/secretlint-rule-filter-comments");
  const preset = { ...builtin.presetRecommend, rules, create: (context) => rules.forEach((r) => context.registerRule(r)) };
  return { lintSource: core.lintSource, preset };
}

/**
 * Default Manta secrets-store values (strings ≥ MIN_SECRET_LENGTH), read STRICTLY: a store that can't be read or parsed THROWS (an unreadable
 * store is not "no secrets"; `createSecretScanner` turns the throw into `unavailable`, so callers refuse like they do for a missing library).
 * A missing store is empty. `path` is a test seam.
 */
export function defaultSecretValues(path) {
  return loadSecretsStrict(path)
    .map((s) => s?.value)
    .filter((v) => typeof v === "string" && v.length >= MIN_SECRET_LENGTH);
}

/** What may be logged of an error here: its message can hold the text being scanned or the secrets store itself. */
const errorKind = (e) => e?.code ?? e?.name ?? "unknown error";

function mergeRanges(ranges) {
  const sorted = ranges.filter((r) => r[1] > r[0]).sort((a, b) => a[0] - b[0]);
  const out = [];
  for (const r of sorted) {
    const last = out[out.length - 1];
    if (last && r[0] <= last[1]) last[1] = Math.max(last[1], r[1]);
    else out.push([r[0], r[1]]);
  }
  return out;
}

/**
 * deps: loadLint() → {lintSource, preset} (injectable), secretValues() → string[] (it may throw: the scanner is then `unavailable`),
 * secretsPath (a test seam for the default reader).
 * `scan(text)` → `{ clean, unavailable, hits: [{ source: "secretlint"|"store", ruleId?, range }] }`
 * `redact(text)` → `{ text, redacted, unavailable }`
 * `snapshot()` → `{ scan, redact, valuesId }` over ONE read of the secret values, for a caller that checks several texts of one piece of
 * work. `valuesId`: the same for the same values, so a verdict can be kept until they change; absent when they can't be read.
 */
export function createSecretScanner({ loadLint = defaultLoadLint, secretValues: readValues, secretsPath } = {}) {
  const secretValues = readValues ?? (() => defaultSecretValues(secretsPath));
  let lintP = null;
  const lint = () => {
    lintP ??= loadLint().catch((e) => {
      lintP = null;
      throw e;
    });
    return lintP;
  };

  async function scanWith(content, values) {
    const hits = [];
    for (const v of values) {
      let from = 0;
      for (;;) {
        const i = content.indexOf(v, from);
        if (i < 0) break;
        hits.push({ source: "store", range: [i, i + v.length] });
        from = i + v.length;
      }
    }
    let unavailable = false;
    try {
      const { lintSource, preset } = await lint();
      const result = await lintSource({
        source: { content, filePath: "knowledge.md", contentType: "text" },
        options: { config: { rules: [{ id: preset.meta.id, rule: preset }] }, maskSecrets: false, noPhysicFilePath: true },
      });
      for (const m of result?.messages ?? []) {
        if (m.type === "message" && Array.isArray(m.range)) hits.push({ source: "secretlint", ruleId: m.ruleId, range: [m.range[0], m.range[1]] });
      }
    } catch (e) {
      console.warn("[knowledge] secret scanner unavailable:", errorKind(e));
      unavailable = true;
    }
    return { clean: hits.length === 0 && !unavailable, unavailable, hits };
  }

  async function redactWith(content, values) {
    const r = await scanWith(content, values);
    const ranges = mergeRanges(r.hits.map((h) => h.range));
    let out = "";
    let pos = 0;
    for (const [s, e] of ranges) {
      out += content.slice(pos, s) + REDACTED;
      pos = e;
    }
    out += content.slice(pos);
    return { text: out, redacted: ranges.length, unavailable: r.unavailable };
  }

  /** One read of the secret values. A store that can't be read makes every check `unavailable`: nothing is scanned against a guess. */
  function snapshot() {
    let values;
    try {
      values = secretValues();
    } catch (e) {
      console.warn("[knowledge] secret scanner unavailable: the secrets store can't be read:", errorKind(e));
      return {
        scan: async () => ({ clean: false, unavailable: true, hits: [] }),
        redact: async (text) => ({ text: String(text ?? ""), redacted: 0, unavailable: true }),
      };
    }
    const valuesId = createHash("sha256").update(JSON.stringify(values)).digest("hex");
    return { scan: (text) => scanWith(String(text ?? ""), values), redact: (text) => redactWith(String(text ?? ""), values), valuesId };
  }

  return { scan: (text) => snapshot().scan(text), redact: (text) => snapshot().redact(text), snapshot };
}
