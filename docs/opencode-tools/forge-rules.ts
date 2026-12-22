// MantaUI forge-rules tools — OpenCode V1 named tool exports, for authoring the
// box-side forge rules that turn an inbound forge webhook into an action.
// For a standalone copy, see INSTALL.md.
//
// Thin registrars over the V2 pack's implementation
// (../opencode-plugins-v2/manta/tools/forge-rules.ts): manta-server owns the
// rules store (src/server/forgeRules.mjs) and the shared validator
// (src/shared/forgeRules.mjs).
//
// A "rules file" is one YAML file per repo, box-side, AI-authored. See
// forge_rules_docs() for the full authoring guide.

import { tool } from "@opencode-ai/plugin";
import { createTools } from "../opencode-plugins-v2/manta/tools/forge-rules.ts";
import { call, serverUrl } from "../opencode-plugins-v2/manta/lib/server.ts";

const baseUrl = serverUrl(); // V1 resolves its target when the tools load.
const definitions = createTools((method, path, body) => call(method, path, body, baseUrl));
const z = tool.schema;

export const forge_rules_save = tool({
  description: definitions.forge_rules_save.description,
  args: {
    repo: z
      .string()
      .describe(
        "The canonical repository identity as host/owner/repo, e.g. \"github.com/anomalyco/manta\".",
      ),
    yaml: z
      .string()
      .describe(
        "Full rules YAML. Grammar: an `on:` block keyed by issue.labeled / checks.failed / review.requested, each with do: delegate | notify | inbox. See forge_rules_docs().",
      ),
  },
  execute: definitions.forge_rules_save.execute,
});

export const forge_rules_get = tool({
  description: definitions.forge_rules_get.description,
  args: {
    repo: z
      .string()
      .describe("Repository identity as host/owner/repo, e.g. \"github.com/anomalyco/manta\"."),
  },
  execute: definitions.forge_rules_get.execute,
});

export const forge_rules_list = tool({
  description: definitions.forge_rules_list.description,
  args: {},
  execute: definitions.forge_rules_list.execute,
});

export const forge_rules_docs = tool({
  description: definitions.forge_rules_docs.description,
  args: {},
  execute: definitions.forge_rules_docs.execute,
});
