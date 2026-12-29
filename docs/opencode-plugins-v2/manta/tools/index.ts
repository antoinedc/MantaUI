// Every Manta tool, in a stable order. One file per V1 tool file
// (docs/opencode-tools/*.ts) plus the V2-only todo.ts, handoff.ts, knowledge.ts, agents.ts, asks.ts, ask-line.ts, research.ts, topics.ts, deliver.ts, git.ts, box-settings.ts and questions.ts.

import type { ToolDef } from "../lib/types.ts";
import { tools as agents } from "./agents.ts";
import { tools as askLine } from "./ask-line.ts";
import { tools as asks } from "./asks.ts";
import { tools as boxRead } from "./box-read.ts";
import { tools as boxSettings } from "./box-settings.ts";
import { tools as delegate } from "./delegate.ts";
import { tools as deliver } from "./deliver.ts";
import { tools as forgeRules } from "./forge-rules.ts";
import { tools as git } from "./git.ts";
import { tools as handoff } from "./handoff.ts";
import { tools as knowledge } from "./knowledge.ts";
import { tools as mantaApp } from "./manta-app.ts";
import { tools as media } from "./media.ts";
import { tools as modelList } from "./model-list.ts";
import { tools as notify } from "./notify.ts";
import { tools as peers } from "./peers.ts";
import { tools as planRender } from "./plan-render.ts";
import { tools as plugins } from "./plugins.ts";
import { tools as progress } from "./progress.ts";
import { tools as questions } from "./questions.ts";
import { tools as research } from "./research.ts";
import { tools as requests } from "./requests.ts";
import { tools as resourceSnapshot } from "./resource-snapshot.ts";
import { tools as routines } from "./routines.ts";
import { tools as schedule } from "./schedule.ts";
import { tools as secrets } from "./secrets.ts";
import { tools as sessionLinks } from "./session-links.ts";
import { tools as sendFile } from "./send-file.ts";
import { tools as servePage } from "./serve-page.ts";
import { tools as todo } from "./todo.ts";
import { tools as topics } from "./topics.ts";
import { tools as tracker } from "./tracker.ts";
import { tools as webhook } from "./webhook.ts";
import { tools as widget } from "./widget.ts";

export const allTools: ToolDef[] = [
  ...agents,
  ...asks,
  ...askLine,
  ...boxRead,
  ...boxSettings,
  ...delegate,
  ...deliver,
  ...forgeRules,
  ...git,
  ...handoff,
  ...knowledge,
  ...mantaApp,
  ...media,
  ...modelList,
  ...notify,
  ...peers,
  ...planRender,
  ...plugins,
  ...progress,
  ...questions,
  ...research,
  ...requests,
  ...resourceSnapshot,
  ...routines,
  ...schedule,
  ...secrets,
  ...sessionLinks,
  ...sendFile,
  ...servePage,
  ...todo,
  ...topics,
  ...tracker,
  ...webhook,
  ...widget,
];

// A duplicate name would silently shadow another tool ("a later valid
// registration overrides the same effective tool name") — fail at load instead.
const seen = new Set<string>();
for (const t of allTools) {
  if (seen.has(t.name)) throw new Error(`duplicate manta tool name: ${t.name}`);
  seen.add(t.name);
}
