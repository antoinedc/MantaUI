// OpenCode V1 named tool export. For a standalone copy, see INSTALL.md.
// The description, the verb list and the request all live in the V2 registrar
// (docs/opencode-plugins-v2/manta/tools/box-read.ts); this file only gives them
// V1's zod argument shape.
import { tool } from "@opencode-ai/plugin";
import { tools } from "../opencode-plugins-v2/manta/tools/box-read.ts";

const [definition] = tools;
const z = tool.schema;

export const box_read = tool({
  description: definition.description,
  args: {
    tool: z.string().describe(definition.input.properties.tool.description),
    args: z
      .object({})
      .passthrough()
      .describe(definition.input.properties.args.description),
  },
  execute: definition.execute,
});
