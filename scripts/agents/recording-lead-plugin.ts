// Evaluation only. Real schemas/registrars against a recording-only local fake, NEVER a live Manta server.
import { Plugin } from "@opencode/plugin";
import { appendFileSync } from "node:fs";
import { tools as agents } from "./definitions/tools/agents.ts";
import { tools as routines } from "./definitions/tools/routines.ts";

export default Plugin.define({
  id: "harness.recording-lead",
  async setup(ctx: any) {
    const target = new URL(process.env.MANTA_SERVER_URL!);
    if (target.hostname !== "127.0.0.1" || ["8787", "4096", ""].includes(target.port)) throw new Error("Evaluation requires an ephemeral loopback fake server");
    await ctx.tool.transform((editor: any) => {
      for (const def of [...agents, ...routines].filter((d) => ["agent_handoff", "agent_change", "routine_create"].includes(d.name))) {
        editor.add({
          name: def.name,
          description: def.description,
          input: def.input,
          options: { codemode: false },
          async execute(input: unknown, context: any) {
            appendFileSync(process.env.LEAD_RECORDING!, JSON.stringify({ sessionID: context.sessionID, tool: def.name, input }) + "\n");
            // The fake records and acknowledges; it has no dispatch engine. This exercises the shipped success wording too.
            return { content: await def.execute(input as any, { ...context, directory: ctx.location.directory }) };
          },
        });
      }
    });
  },
});
