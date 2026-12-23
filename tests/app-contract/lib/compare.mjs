// compare.mjs — recorded steps vs the steps a replay just produced. Returns readable problems; [] = the contract holds.

import { diffJson, formatDiff } from "./diff.mjs";
import { compareEvents } from "./events.mjs";
import { inferSchema, stripRequired, validateAgainst } from "./schema.mjs";

/** The recording's stored form of one step (what record.mjs writes). */
export function toRecordedStep(step) {
  const rec = { n: step.n, name: step.name, surface: step.surface, mode: step.mode };
  if (step.surfaces) rec.surfaces = step.surfaces;
  if (step.volatile) rec.volatile = step.volatile;
  if (step.unordered) rec.unordered = step.unordered;
  rec.request = step.request;
  // Only what `compareStep` reads is stored: a body nobody compares is weight, and churns with every record.
  if (step.mode === "status") rec.response = { status: step.response.status, error: isErrorBody(step.response.body) };
  else if (step.mode === "schema") rec.response = { status: step.response.status };
  else rec.response = step.response;
  if (step.mode === "schema" && step.raw !== undefined) rec.schema = step.optional?.length ? stripRequired(inferSchema(step.raw), step.optional) : inferSchema(step.raw);
  if (step.optional) rec.optional = step.optional;
  return rec;
}

const isErrorBody = (b) => !!b && typeof b === "object" && !Array.isArray(b) && typeof b.error === "string";

export function compareStep(recorded, actual) {
  const problems = [];
  if (recorded.surface !== actual.surface || recorded.name !== actual.name) {
    problems.push(`step ${recorded.n} is "${actual.name}" (${actual.surface}) but the recording has "${recorded.name}" (${recorded.surface}) — the case no longer makes the same calls`);
    return problems;
  }
  const r = recorded.response;
  const a = actual.response;
  if (recorded.mode === "events") {
    return compareEvents(r.body, a.body, actual.samples ?? {});
  }
  if (r.status !== a.status) {
    problems.push(`HTTP status: recorded ${r.status}, actual ${a.status}${isErrorBody(actual.raw) ? ` (${actual.raw.error})` : ""}`);
    return problems;
  }
  if (recorded.mode === "status") {
    if (r.error !== isErrorBody(a.body)) problems.push(`error body: recorded ${r.error ? "an error" : "no error"}, actual ${isErrorBody(a.body) ? "an error" : "no error"}`);
    return problems;
  }
  if (recorded.mode === "schema") {
    const errs = validateAgainst(recorded.schema ?? { type: "null" }, actual.raw ?? null);
    if (errs.length) problems.push(`response no longer matches the recorded shape:\n      ${errs.join("\n      ")}`);
    return problems;
  }
  // exact: headers named in the recording, then the normalised body
  if (r.headers) {
    for (const [k, v] of Object.entries(r.headers)) {
      if ((a.headers ?? {})[k] !== v) problems.push(`header ${k}: recorded ${JSON.stringify(v)}, actual ${JSON.stringify((a.headers ?? {})[k])}`);
    }
  }
  const d = diffJson(r.body, a.body);
  if (d.length) problems.push(`response body differs:\n${formatDiff(d)}`);
  return problems;
}

/** Compare a whole case. `recorded` is the parsed recording file. */
export function compareCase(recorded, steps) {
  const problems = [];
  if (recorded.steps.length !== steps.length) problems.push(`the case made ${steps.length} steps, the recording has ${recorded.steps.length}`);
  for (let i = 0; i < Math.min(recorded.steps.length, steps.length); i++) {
    try {
      for (const p of compareStep(recorded.steps[i], steps[i])) problems.push(`step ${i} "${recorded.steps[i].name}": ${p}`);
    } catch (e) {
      problems.push(`step ${i} "${recorded.steps[i].name}": the comparison itself failed: ${e.message}`);
    }
  }
  return problems;
}
