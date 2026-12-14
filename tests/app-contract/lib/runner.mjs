// runner.mjs — runs cases against a server (any server) and, in replay mode, compares them with the recordings.

import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createClient } from "./client.mjs";
import { compareCase, toRecordedStep } from "./compare.mjs";
import { CaseFailure, createContext, schemasOfSteps } from "./context.mjs";
import { createNormalizer } from "./normalize.mjs";
import { CASES } from "../cases/index.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
export const RECORDINGS_DIR = join(HERE, "..", "recordings");
export const SCHEMAS_PATH = join(HERE, "..", "schemas.json");

/**
 * What the cases need to know about the server's fixture: where the projects live and the box identity. For a server we booted this is
 * known; for an external one it is READ from the server (the fixture project `alpha` names its folder).
 */
export async function describeFixture(client, { root, home } = {}) {
  const projects = (await client.http("GET", "/api/projects")).body;
  if (!Array.isArray(projects)) throw new Error("cannot read /api/projects: is the token right and the server up?");
  const alpha = projects.find((p) => p.tmuxSession === "alpha");
  const beta = projects.find((p) => p.tmuxSession === "beta");
  if (!alpha || !beta) throw new Error('the fixture is not on this server (no projects "alpha" and "beta"): seed it first (run.mjs --seed, or --local)');
  const alphaDir = alpha.defaultCwd ?? alpha.startPath;
  const betaDir = beta.defaultCwd ?? beta.startPath;
  const h = home ?? dirname(dirname(alphaDir));
  const r = root ?? (h.endsWith("/home") ? dirname(h) : h);
  const status = (await client.http("GET", "/auth/status")).body;
  return { root: r, home: h, boxId: status?.box_id, projects: { alpha: alphaDir, beta: betaDir }, uploadsDir: join(h, "fixture-files") };
}

export function selectCases(only, { skipReset = false } = {}) {
  const all = skipReset ? CASES.filter((c) => !c.resetsBox) : CASES;
  if (!only) return all;
  const wanted = only.split(",").map((s) => s.trim()).filter(Boolean);
  const picked = all.filter((c) => wanted.includes(c.area) || wanted.includes(c.id));
  if (!picked.length) throw new Error(`--only ${only}: no such area or case (areas: ${[...new Set(CASES.map((c) => c.area))].join(", ")})`);
  return picked;
}

/** Run one case; never throws. */
export async function runCase(testCase, { baseUrl, token, fixtureInfo }) {
  const client = createClient({ baseUrl, token });
  const normalizer = createNormalizer({ root: fixtureInfo.root, token, boxId: fixtureInfo.boxId, hostname: hostname() });
  const ctx = createContext({ client, normalizer, declared: testCase.surfaces, mode: "run", fixture: fixtureInfo });
  const started = Date.now();
  let error = null;
  try {
    await testCase.run(ctx);
    const missing = testCase.surfaces.filter((s) => !ctx.exercised.has(s));
    if (missing.length) error = new CaseFailure(`the case declares surfaces it did not exercise: ${missing.join(", ")}`);
  } catch (e) {
    error = e;
  }
  return { id: testCase.id, area: testCase.area, steps: ctx.steps, exercised: [...ctx.exercised], error, ms: Date.now() - started };
}

export function recordingPath(id) {
  return join(RECORDINGS_DIR, `${id}.json`);
}

export function writeRecording(testCase, result) {
  mkdirSync(RECORDINGS_DIR, { recursive: true });
  const body = { id: testCase.id, area: testCase.area, title: testCase.title, surfaces: testCase.surfaces, steps: result.steps.map(toRecordedStep) };
  writeFileSync(recordingPath(testCase.id), `${JSON.stringify(body, null, 2)}\n`);
}

export function readRecording(id) {
  const p = recordingPath(id);
  if (!existsSync(p)) return null;
  return JSON.parse(readFileSync(p, "utf8"));
}

export function recordedIds() {
  return existsSync(RECORDINGS_DIR) ? readdirSync(RECORDINGS_DIR).filter((f) => f.endsWith(".json")).map((f) => f.slice(0, -5)) : [];
}

export function mergeSchemas(into, add) {
  for (const [k, v] of Object.entries(add)) into[k] = { ...(into[k] ?? {}), ...v };
  return into;
}
export { schemasOfSteps, compareCase };

/** The error of a failed case as a readable block. */
export function describeError(e) {
  if (!e) return "";
  return e instanceof CaseFailure ? e.message : `${e.name ?? "Error"}: ${e.message}${process.env.CONTRACT_STACKS ? `\n${e.stack}` : ""}`;
}
