// Trusted, candidate-shipped expectations. Never read a plan from an agent's
// checkout or accept a caller's list of whichever checks happened to pass.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

export const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
export const DATASET = Object.freeze([{ id: "alpha-10", category: "Alpha", total: 10 }, { id: "beta-30", category: "Beta", total: 30 }, { id: "alpha-5", category: "Alpha", total: 5 }]);
export const HARNESS_HASH = sha256(["fixture.mjs", "verify.mjs", "activate.mjs", "serve.mjs", "workers.mjs", "../../src/server/requests/fixture.mjs"].map((path) => readFileSync(new URL(path, import.meta.url))).reduce((all, bytes) => Buffer.concat([all, bytes]), Buffer.alloc(0)));
const plan = { planId: "seeded-table-v1", version: 1, criterionIds: ["sort-asc", "sort-desc", "reload-default"], expectedDatasetHash: sha256(JSON.stringify(DATASET)), harnessHash: HARNESS_HASH };
export const PLAN = Object.freeze({ ...plan, hash: sha256(JSON.stringify(plan)) });
export const BEGIN = "/* REQUEST_PILOT_SORT_BEGIN */";
export const END = "/* REQUEST_PILOT_SORT_END */";

export function fixtureHtml({ seed = false } = {}) {
  return `<!DOCTYPE html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Request pilot table</title>
<style>body{font:1rem system-ui;max-width:40rem;margin:2rem auto;padding:1rem}.table-scroll{overflow-x:auto}table{border-collapse:collapse;min-inline-size:20rem}th,td{padding:.75rem;text-align:left;border-bottom:1px solid #888}button{font:inherit;min-height:2rem}button:focus-visible{outline:2px solid currentColor;outline-offset:3px}</style>
<main><h1>Fixture test target</h1><p>This synthetic table is not a production service.</p>
<div role="region" aria-labelledby="caption" tabindex="0" class="table-scroll"><table id="table"><caption id="caption">Seeded totals</caption><thead><tr><th scope="col">Category</th><th scope="col" data-type="number">${seed ? "Total" : '<button type="button" aria-description="Sortable" commandfor="table" command="--sort">Total</button>'}</th></tr></thead><tbody>
<tr data-row-id="alpha-10" data-total="10"><td>Alpha</td><td>10</td></tr>
<tr data-row-id="beta-30" data-total="30"><td>Beta</td><td>30</td></tr>
<tr data-row-id="alpha-5" data-total="5"><td>Alpha</td><td>5</td></tr>
</tbody></table></div><p role="status" id="status"></p></main>
<script>
${BEGIN}
function sortRows(rows, direction) { return ${seed ? "rows.slice()" : 'rows.slice().sort((a, b) => (a.total - b.total) * (direction === "desc" ? -1 : 1))'}; }
${END}
${seed ? "" : `const table = document.querySelector('#table');
const body = table.tBodies[0]; const th = table.tHead.rows[0].cells[1];
function sortTable() {
 const direction = th.getAttribute('aria-sort') === 'ascending' ? 'desc' : 'asc';
 const rows = [...body.rows].map(row => ({id:row.dataset.rowId,total:Number(row.dataset.total),row}));
 for (const item of sortRows(rows,direction)) { if (body.moveBefore) body.moveBefore(item.row,null); else body.append(item.row); }
 th.setAttribute('aria-sort',direction === 'asc' ? 'ascending' : 'descending');
 document.querySelector('#status').textContent = 'Sorted by total, ' + (direction === 'asc' ? 'ascending' : 'descending');
}
table.addEventListener('command',event => { if(event.command === '--sort') sortTable(); });
if (!('commandForElement' in HTMLButtonElement.prototype)) th.querySelector('button').addEventListener('click',sortTable);`}
</script></html>`;
}

export function verifyHtml(html) {
  if (typeof html !== "string" || Buffer.byteLength(html) > 2 * 1024 * 1024) throw new Error("Fixture HTML is missing or too large");
  const chunks = html.split(BEGIN);
  if (chunks.length !== 2 || chunks[1].split(END).length !== 2) throw new Error("The fixture must contain exactly one marked pure sorting module");
  const module = chunks[1].split(END)[0];
  if (module.length > 16 * 1024) throw new Error("The sorting module is too large");
  const observations = [];
  const expected = { "sort-asc": ["alpha-5", "alpha-10", "beta-30"], "sort-desc": ["beta-30", "alpha-10", "alpha-5"], "reload-default": ["alpha-10", "beta-30", "alpha-5"] };
  for (const criterionId of PLAN.criterionIds) {
    let actual;
    if (criterionId === "reload-default") actual = [...html.matchAll(/<tr data-row-id="([a-z0-9-]+)" data-total="(\d+)">/g)].map((m) => ({ id: m[1], total: Number(m[2]) }));
    else {
      // No host objects/callbacks enter the context. JSON parsing and the sort
      // both run inside the deadline. The caller runs this in a separate,
      // memory-bounded controller process, never the server's event loop.
      const code = `"use strict"; ${module}\nJSON.stringify(sortRows(${JSON.stringify(DATASET)}, ${JSON.stringify(criterionId === "sort-asc" ? "asc" : "desc")}))`;
      actual = JSON.parse(runInNewContext(code, Object.create(null), { timeout: 100, contextCodeGeneration: { strings: false, wasm: false }, microtaskMode: "afterEvaluate" }));
    }
    const unchangedDataset = Array.isArray(actual) && actual.length === DATASET.length && actual.every((r) => DATASET.some((d) => r.id === d.id && r.total === d.total));
    const passed = unchangedDataset && JSON.stringify(actual.map((r) => r.id)) === JSON.stringify(expected[criterionId]);
    observations.push({ criterionId, result: passed ? "passed" : "failed", actual });
  }
  return { planHash: PLAN.hash, harnessHash: HARNESS_HASH, expectedDatasetHash: PLAN.expectedDatasetHash, observations, result: observations.every((o) => o.result === "passed") ? "passed" : "failed" };
}

export function validateVerification(run, pinned = PLAN) {
  if (!run || pinned.hash !== PLAN.hash || run.planHash !== pinned.hash || run.harnessHash !== pinned.harnessHash || run.expectedDatasetHash !== pinned.expectedDatasetHash) throw new Error("The pinned plan/dataset/harness changed");
  const ids = run.observations?.map((o) => o.criterionId);
  if (!ids || ids.length !== pinned.criterionIds.length || new Set(ids).size !== ids.length || pinned.criterionIds.some((id) => !ids.includes(id))) throw new Error("All pinned criteria are required exactly once");
  if (run.result !== "passed" || run.observations.some((o) => o.result !== "passed")) throw new Error("The fixture checks did not all pass");
  return true;
}
