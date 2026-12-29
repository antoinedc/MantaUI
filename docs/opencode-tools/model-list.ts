// OpenCode V1 named tool export. For a standalone copy, see INSTALL.md.
// The description and the request live in the V2 registrar (docs/opencode-plugins-v2/manta/tools/model-list.ts).
import { tool } from "@opencode-ai/plugin";
import { tools } from "../opencode-plugins-v2/manta/tools/model-list.ts";

const [definition] = tools;

export const model_list = tool({
  description: definition.description,
  args: {},
  execute: definition.execute,
});
