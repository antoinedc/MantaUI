// The two prompt variants the unhobbling eval compares. `baseline` is what ships today (read from the repo's own sources);
// `revised` is the proposed rewording kept under ./variants/ and NOT shipped: nothing here changes what a box runs.
//
//   guidance   docs/opencode-tools/GUIDANCE.md          ↔ variants/GUIDANCE.revised.md
//   leadBrief  manta agent.md + MECHANICS (agents.mjs)  ↔ variants/manta-agent.revised.md + variants/mechanics.revised.md
//   jobPrompt  buildJobPrompt (delegate.mjs)            ↔ the same text with one paragraph reworded (below)
//
// Everything else a model sees (the roster, the user's autonomy rules, the dev template, the tool schemas) is identical in both.

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildLeadBrief, parseAgentMd } from "../../../src/server/agents.mjs";
import { buildJobPrompt } from "../../../src/server/delegate.mjs";
import { DECISION_MARKER } from "../../../src/server/taskDecision.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
export const ROOT = join(HERE, "..", "..", "..");
const read = (p) => readFileSync(p, "utf-8");
const TEMPLATES = join(ROOT, "src", "server", "agentTemplates");

export const VARIANTS = ["baseline", "revised"];

function teamInfo(slug) {
  if (slug === "dev" || slug === "architect") return { slug, ...parseAgentMd(read(join(TEMPLATES, slug, "agent.md"))).meta };
  if (slug === "seo") {
    return {
      slug,
      name: "SEO",
      description: "Audits pages, copy and metadata for search and AI-search visibility and recommends concrete fixes.",
      isolation: "none",
      useWhen: "Audits and reviews of pages, titles, metadata, sitemaps and content for search visibility.",
      notFor: "Changing code.",
    };
  }
  throw new Error(`unknown team member ${slug}`);
}

export function guidance(variant) {
  return variant === "revised" ? read(join(HERE, "variants", "GUIDANCE.revised.md")) : read(join(ROOT, "docs", "opencode-tools", "GUIDANCE.md"));
}

/** The lead brief for a team of slugs, exactly as `buildLeadBrief` assembles it (roster, autonomy rules and all). */
export function leadBrief(variant, team) {
  const roster = team.map(teamInfo);
  if (variant === "revised") {
    return buildLeadBrief({
      body: read(join(HERE, "variants", "manta-agent.revised.md")),
      roster,
      mechanics: read(join(HERE, "variants", "mechanics.revised.md")).replaceAll("{{DECISION_MARKER}}", DECISION_MARKER).trim(),
    });
  }
  const lead = parseAgentMd(read(join(TEMPLATES, "manta", "agent.md")));
  if (!lead.ok) throw new Error(`the Manta template does not parse: ${lead.error}`);
  return buildLeadBrief({ body: lead.body, roster });
}

const OLD_PROGRESS = "Progress: keep your todo list current — it is shown to the user as your\nprogress. At each plan step call progress_report with a one-line label; when\nyou find or finish something the user would want to know, add it as a\nmilestone.";
const NEW_PROGRESS =
  "Progress: your todo list and progress_report label are shown to the user as your progress, so keep them current as the plan changes. Add a milestone when you find or finish something the user would want to know, or when the task or its environment looks broken (a missing file, a credential that doesn't work, a tool that fails without an error): name what is broken, never a secret value.";

/** The opening prompt of a background job. The revised one rewords the Progress paragraph only; it throws if the shipped text moved. */
export function jobPrompt(variant, args) {
  const base = buildJobPrompt(args);
  if (variant !== "revised") return base;
  if (!base.includes(OLD_PROGRESS)) throw new Error("the Progress paragraph of buildJobPrompt changed: update scripts/audit/unhobbling/variants.mjs");
  return base.replace(OLD_PROGRESS, NEW_PROGRESS);
}

/** The Dev template body, the same in both variants (the audit found nothing in it worth changing). */
export function devInstructions() {
  return parseAgentMd(read(join(TEMPLATES, "dev", "agent.md"))).body;
}
