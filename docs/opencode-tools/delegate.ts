// OpenCode V1 named tool exports. For a standalone copy, see INSTALL.md.
import { tool } from "@opencode-ai/plugin";
import { createTools, ASK_DESCRIPTION, BASE_DESCRIPTION, ON_BOX_DESCRIPTION, EFFORT_DESCRIPTION, NOW_DESCRIPTION } from "../opencode-plugins-v2/manta/tools/delegate.ts";
import { call, serverUrl } from "../opencode-plugins-v2/manta/lib/server.ts";
import { requestFields } from "./request-fields";

const baseUrl = serverUrl(); // V1 resolves its target when the tools load.
const definitions = createTools((method, path, body) => call(method, path, body, baseUrl));
const z = tool.schema;
const askFields = { ask: z.string().optional().describe(ASK_DESCRIPTION), now: z.string().optional().describe(NOW_DESCRIPTION) };

export const delegate = tool({
  description: definitions.delegate.description,
  args: {
    prompt: z
      .string()
      .describe(
        "The full task prompt for the background job. The job's session has no " +
          "knowledge of this conversation, so include everything it needs: the " +
          "goal, the relevant files/paths, constraints, and what 'done' looks like.",
      ),
    model: z
      .string()
      .optional()
      .describe(
        "Optional model id for the job's session, as free text.\u200b " +
          "Naming a model is the OFF switch for automatic routing: the job " +
          "runs on EXACTLY this model and Auto never overrides it. It must be " +
          "a model you approved (ticked) for subagents on this box — an " +
          "unapproved / unknown value fails loudly naming the closest " +
          "candidates rather than silently picking a different model. " +
          "Omit to let Auto route the subagent on its own intent. " +
          "Not validated client-side.",
      ),
    effort: z.string().optional().describe(EFFORT_DESCRIPTION),
    subagent_type: z
      .string()
      .optional()
      .describe(
        "The subagent type / role for this background job, passed to the " +
          "router as the job's intent ('general', 'explore', 'build', 'plan', " +
          "or a custom named agent). Auto applies that agent's tier floor. " +
          "Omit to default to 'general'.",
      ),
    tools: z
      .array(
        z.object({
          permission: z
            .string()
            .describe(
              'The opencode permission category the job needs, e.g. "bash", ' +
                '"edit" (covers write/edit/apply_patch), "read" (covers ' +
                'read/glob/grep), "webfetch". A bash/edit/read grant with pattern ' +
                '"**" also lets the job reach files outside its worktree.',
            ),
          pattern: z
            .string()
            .describe(
              'A glob pattern scoping the grant, e.g. "pytest *", "**/*.ts", ' +
                '"/tmp/*". Matches the `patterns` field on a PermissionRequest.',
            ),
        }),
      )
      .optional()
      .describe(
        "The access the job needs, declared up front. When trust mode is OFF, " +
          "the user sees ONE approval card before the job starts (Start / Edit " +
          "access / Not now) listing exactly what it will be allowed to do; the " +
          "job then NEVER asks again. A catch-all deny is appended automatically " +
          "so any tool you did NOT declare is refused (not prompted). Declare " +
          "the minimum set: a job lacking a tool it needs FAILS its first " +
          "command instead of hanging. Omit when the job needs no tool access.",
      ),
    maxDurationMinutes: z
      .number()
      .int()
      .min(10)
      .max(720)
      .optional()
      .describe(
        "Optional hard limit for the job, in minutes (an integer, 10 to 720). Default 4 hours " +
          "of work; the job is also stopped after 15 minutes with no progress. You can add " +
          "time to a running job later with `delegate_extend`.",
      ),
    topic: z
      .string()
      .optional()
      .describe("Optional: the id of an existing topic of this chat (from the topic note's list) whose work this job continues. The job then joins that topic. Leave it out otherwise: topics are retired and no new one is made."),
    item: z
      .string()
      .optional()
      .describe("Optional: the tracker item (its id or #number) this job is for. Without one the box files an item from the job's title; give new work a title that names the deliverable."),
    base: z.string().optional().describe(BASE_DESCRIPTION),
    onBox: z.boolean().optional().describe(ON_BOX_DESCRIPTION),
    ...requestFields(),
    ...askFields,
  },
  execute: (args, context) => {
    const identity = context as typeof context & { callID?: string; id?: string };
    return definitions.delegate.execute(args, { ...context, callID: identity.callID ?? identity.id });
  },
});

export const delegate_list = tool({
  description: definitions.delegate_list.description,
  args: {},
  execute: definitions.delegate_list.execute,
});

export const delegate_send = tool({
  description: definitions.delegate_send.description,
  args: {
    id: z
      .string()
      .describe("The id of the background job to send to, from `delegate_list`: a running one is steered, a finished one gets another round."),
    prompt: z
      .string()
      .describe(
        "The message. For a running job: what to change or answer, in a few plain sentences. For a finished one: what the job should do in " +
          "this round; it keeps its earlier context, but state the new task, paths and constraints explicitly.",
      ),
    onBox: z.boolean().optional().describe(`${ON_BOX_DESCRIPTION} Counts when the message starts another round; a running job is only steered.`),
    ...requestFields(),
    ...askFields,
  },
  execute: (args, context) => {
    const identity = context as typeof context & { callID?: string; id?: string };
    return definitions.delegate_send.execute(args, { ...context, callID: identity.callID ?? identity.id });
  },
});

export const delegate_extend = tool({
  description: definitions.delegate_extend.description,
  args: {
    id: z.string().describe("The id of the running background job to extend, from `delegate_list`."),
    minutes: z
      .number()
      .int()
      .min(15)
      .max(480)
      .describe("How many minutes to add to the job's time limit (an integer, 15 to 480)."),
    reason: z
      .string()
      .min(1)
      .max(200)
      .describe("Why the job needs more time, in a short sentence (1 to 200 characters)."),
  },
  execute: definitions.delegate_extend.execute,
});

export const delegate_stop = tool({
  description: definitions.delegate_stop.description,
  args: {
    id: z
      .string()
      .describe("The background job id, from `delegate_list` (8-char hex, or `job_` followed by a uuid for a handed-off task)."),
  },
  execute: definitions.delegate_stop.execute,
});
