// node mask.mjs <out dir>: copies the SHAPE of this box's JSON stores (sizes, record counts, ids, dates, states) with every text masked. No credential file is on the list.
import { readFileSync, writeFileSync, mkdirSync, readdirSync } from "node:fs"; import { createHash } from "node:crypto";
const H = `${process.env.HOME}/.manta/`, OUT = process.argv[2]; mkdirSync(OUT, { recursive: true });
const FILES = ["delegate-jobs.json", "handoffs.json", "routines.json", "progress.json", "agent-learning.json", "endpoint-attempts.json", "usage-history.json", "usage-calibration-samples.json", "optimizer-counterfactual.json", "optimizer-log.json", "optimizer-constraints.json", "internal-sessions.json", "model-catalog.json", "model-prices.json", "background-budget.json"];
const PUBLIC = new Set(["model-catalog.json", "model-prices.json"]), ID = /^(ses|msg|prt|job|itm|req|que|per|att|op|hof|run|rtn|evt)_[\w-]+$|^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$|^[0-9a-f]{8}$|^\d[\d.:TZ+-]*$/, WORD = /^[a-z][a-zA-Z0-9_-]{0,18}$/, MODEL = /^[\w.-]+\/(claude|gpt|kimi|haiku|opus|sonnet)[\w.-]*$/;
const NAMES = new RegExp([...new Set(readdirSync(`${process.env.HOME}/projects`).map((n) => n.split("-")[0].toLowerCase()).filter((n) => n.length > 3 && !["better", "shared", "manta", "server"].includes(n)))].map((n) => n.replace(/\W/g, "\\$&")).join("|"), "gi"); // project names
const h = (s) => createHash("sha256").update("salt" + s).digest("hex").slice(0, Math.max(4, Math.min(s.length, 16)));
const text = (s) => (ID.test(s) || WORD.test(s) || MODEL.test(s) ? s : s.startsWith("/") && !/\s/.test(s) ? "/tmp/x" + s.split("/").filter(Boolean).map((p) => "/" + h(p)).join("") : s.replace(/[A-Za-z0-9]/g, "x"));
const mask = (v) => (typeof v === "string" ? text(v) : Array.isArray(v) ? v.map(mask) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [text(k), mask(x)])) : v);
for (const f of FILES) { let o = JSON.parse(readFileSync(H + f, "utf8")); if (!PUBLIC.has(f)) o = mask(o);
  if (f === "delegate-jobs.json") for (const j of o.jobs) { if (["running", "queued", "paused"].includes(j.status)) j.status = "done"; j.finishedAt ??= j.createdAt; j.cleanedUp = true; j.completionDelivery = "delivered"; }
  if (f === "routines.json") for (const r of Object.values(o.routines)) r.enabled = false;
  writeFileSync(`${OUT}/${f}`, JSON.stringify(o).replace(NAMES, "proj")); }
