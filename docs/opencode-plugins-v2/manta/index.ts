// The `manta` OpenCode V2 plugin: registers every Manta tool (the V2 twins of
// docs/opencode-tools/*.ts) plus todo_write. Nothing installs this yet — Phase 4
// copies the directory into $XDG_CONFIG_HOME/opencode/plugins/manta/.
//
// Tools are thin registrars over manta-server (see lib/server.ts). The V2
// execute context carries sessionID/messageID but not the directory, so each
// call resolves it through lib/context.ts (per-location plugin instance).

import { Plugin } from "@opencode/plugin";
import { installBriefing } from "./lib/briefing.ts";
import { recordPluginLoad } from "./lib/loadProbe.ts";
import { createDefaultCommandGuard, GUARDED_TOOLS } from "./lib/commandGuard.ts";
import { createDefaultFileGuard, FILE_TOOLS, READ_TOOLS, refuseFileTool, refuseReadTool } from "./lib/fileGuard.ts";
import { createDefaultLead } from "./lib/lead.ts";
import { createDefaultMergeGuard } from "./lib/mergeGuard.ts";
import { describeQuestionTool } from "./lib/questionText.ts";
import { createDefaultRetiredGuard } from "./lib/retiredGuard.ts";
import { createDefaultShellCap } from "./lib/shellCap.ts";
import { registerShellEnvStrip } from "./lib/shellEnv.ts";
import { addPortLine } from "./lib/shellLock.ts";
import { createShellWait } from "./lib/shellWait.ts";
import { createDefaultToolScope } from "./lib/toolScope.ts";
import { createDefaultCodeMode, trialEnabled } from "./lib/codemode.ts";
import { createDefaultWebGuard, refuseWebTool, WEB_TOOLS } from "./lib/webGuard.ts";
import { resolveToolContext, type ExecuteContextLike } from "./lib/context.ts";
import { callSignal } from "./lib/server.ts";
import type { ToolDef } from "./lib/types.ts";
import { allTools } from "./tools/index.ts";
import { CODE_MODE_NAMESPACE, isCodeModeTool } from "./tools/codemode.ts";

/** Setups of THIS module copy (a fresh copy per location boot reads 1: the probe's evidence that plugins are reloaded, lib/loadProbe.ts). */
let moduleGen = 0;

export default Plugin.define({
  id: "manta",
  async setup(ctx) {
    void recordPluginLoad("manta", ctx, ++moduleGen); // never throws, never awaited
    // No shell a session runs inherits the serve's live database path or password (lib/shellEnv.ts). Registered first, with the web guard
    // and outside the fail-open blocks below: a registration that fails is logged as an error (never silent) and never takes the tools down.
    try {
      await registerShellEnvStrip(ctx);
    } catch (e) {
      console.log(`[manta] shell_env_strip_error ${String((e as any)?.message ?? e)}: agent shells keep OPENCODE_DB and OPENCODE_PASSWORD, and the secrets lock is off (commands can read every secret)`);
    }

    // The built-in `websearch` / `webfetch` are checked for private material BEFORE they run (research layer spec §6.3a):
    // a throw in this blocking hook fails the call and nothing is sent. Registered FIRST and outside the fail-open
    // block below. If it can't be registered (no hook on this instance, or the registration throws) the guard is
    // missing, and the two tools are then REPLACED, in the tool transform below, by ones that refuse every call:
    // an unguarded web tool is never left standing. Once registered the hook itself fails closed.
    let webGuardRegistered = false;
    try {
      if (typeof ctx?.tool?.hook === "function") {
        const guard = createDefaultWebGuard();
        await ctx.tool.hook("execute.before", (event: any) => guard.beforeExecute(event));
        webGuardRegistered = true;
      }
    } catch {
      webGuardRegistered = false;
    }

    // The file tools don't write in another project's folder or Manta's own (lib/fileGuard.ts), and write nothing when the box can't say.
    // Fail closed like the web guard: with no hook, `edit` / `write` / `patch` are replaced by refusals in the transform below.
    let fileGuardRegistered = false;
    const fileGuard = createDefaultFileGuard((ctx as any)?.location?.directory); // the event stream below tells it when a waiting call was interrupted
    try {
      if (typeof ctx?.tool?.hook === "function") {
        await ctx.tool.hook("execute.before", (event: any) => fileGuard.beforeExecute(event));
        fileGuardRegistered = true;
      }
    } catch (e) {
      console.log(`[manta] file_guard_error ${String((e as any)?.message ?? e)}: the file tools refuse every write`);
    }

    // The Code Mode trial (lib/codemode.ts): decided once, here, so the registration below and the hook agree for the life of this process.
    const codeModeTrial = trialEnabled();

    // Ask and Never in chats (lib/commandGuard.ts): the shell through the hook below, the two guarded tools here.
    const commandGuard = createDefaultCommandGuard();

    const run = async (def: ToolDef, input: unknown, context: ExecuteContextLike) => {
      const toolContext = await resolveToolContext(ctx, context);
      if (GUARDED_TOOLS.includes(def.name)) await commandGuard.beforeExecute({ tool: def.name, sessionID: toolContext.sessionID });
      return { content: await callSignal.run(context.signal, () => def.execute(input, toolContext)) };
    };

    // Transforms replay on every registry rebuild, so the callback only does
    // synchronous registration over data captured here.
    await ctx.tool.transform((editor: any) => {
      if (!webGuardRegistered) for (const name of WEB_TOOLS) editor.update(name, refuseWebTool);
      if (!fileGuardRegistered) for (const name of FILE_TOOLS) editor.update(name, refuseFileTool);
      if (!fileGuardRegistered) for (const name of READ_TOOLS) editor.update(name, refuseReadTool);
      editor.update("question", describeQuestionTool);
      for (const def of allTools) {
        // The rare tools (tools/codemode.ts) get a SECOND registration, reachable only through `execute` as `tools.manta.<name>`. Which copy
        // a session sees is lib/codemode.ts's call, per request; with the trial off there is no second copy and nothing changes.
        if (codeModeTrial && isCodeModeTool(def.name)) {
          editor.add({
            name: def.name,
            description: def.description,
            input: def.input,
            options: { codemode: true, namespace: CODE_MODE_NAMESPACE },
            async execute(input: unknown, context: ExecuteContextLike) {
              return run(def, input, context);
            },
          });
        }
        editor.add({
          name: def.name,
          description: def.description,
          input: def.input,
          // V2 folds plugin tools into "Code Mode" by default: the model then
          // calls them from JavaScript inside one generic `execute` tool, and
          // the transcript shows `execute` + metadata.toolCalls instead of a
          // part per tool (observed on 2.0.30). `codemode: false` lists each
          // tool directly, so a call is a tool part named exactly like V1
          // (`schedule_create`, `todo_write`, `media_show`, …) with the input in
          // state.input — what the Manta renderer and the Phase 2 todos mapper
          // key on. Cost: the schemas ride every request, as they did on V1 (the groups no session can use are
          // removed per request by lib/toolScope.ts).
          options: { codemode: false },
          async execute(input: unknown, context: ExecuteContextLike) {
            return run(def, input, context);
          },
        });
      }
    });

    // A raw forge merge command in a chat the lead leads is refused with the `git_merge` tool's name (lib/mergeGuard.ts). Registered after
    // the tools, so the refusal never comes without the tool. Fail-open: with no hook the command runs as before.
    try {
      if (typeof ctx?.tool?.hook === "function") {
        const mergeGuard = createDefaultMergeGuard();
        await ctx.tool.hook("execute.before", (event: any) => mergeGuard.beforeExecute(event));
      }
    } catch (e) {
      console.log(`[manta] merge_guard_error ${String((e as any)?.message ?? e)}: merge commands run unchecked`);
    }

    // A command the user's settings put on Ask or Never doesn't run unasked in a chat Manta leads (lib/commandGuard.ts).
    try {
      if (typeof ctx?.tool?.hook === "function") {
        await ctx.tool.hook("execute.before", (event: any) => commandGuard.beforeExecute(event));
      }
    } catch (e) {
      console.log(`[manta] command_guard_error ${String((e as any)?.message ?? e)}: commands run unchecked`);
    }

    // System-prompt additions, ONE `context` hook composing both appenders in a fixed order: the lead brief (Agents
    // Phase 2: Manta leads a chat the box says is led) first, then the shared-knowledge briefing (spec
    // 2026-11-16-shared-knowledge §7.1). Each fails open independently — never blocks the tools.
    // The same hook scopes the tool list (docs/specs/token-optimisation.md step 1): the box says which groups of
    // tools (tools/scopes.ts) this session keeps, and the rest are removed from the request. It edits `event.tools`
    // and nothing else, so it runs beside the lead brief rather than after it; it fails open to every tool.
    const toolScope = createDefaultToolScope(); // shared with the shell-wait hook below, which reads its answers
    try {
      if (typeof ctx?.session?.hook === "function") {
        const lead = createDefaultLead();
        const codeMode = createDefaultCodeMode(codeModeTrial);
        const retiredGuard = createDefaultRetiredGuard();
        let briefing: { onContext(event: any): Promise<void>; settled(sessionID: unknown): Promise<void> } | null = null;
        await ctx.session.hook("context", async (event: any) => {
          // First, and not caught: a handed-off chat woken by a late result ends here, before anything is asked or added (lib/retiredGuard.ts).
          await retiredGuard.onContext(event);
          // a compaction that just ended is heard before anything is decided, so a reply never changes instructions between two of its requests
          await briefing?.settled(event?.sessionID);
          const [, answered] = await Promise.all([lead.onContext(event).catch(() => {}), toolScope.onContext(event).catch(() => false)]);
          codeMode.onContext(event, { answered: answered === true }); // after the scoping: it needs to know whether the box answered
          await briefing?.onContext(event).catch(() => {});
        });
        // the briefing owns the compaction hook and the event stream; the lead and the tool scoping listen to the same stream
        briefing = await installBriefing(ctx, {}, {
          contextHook: false,
          onEvent: (ev: any) => {
            lead.onEvent(ev);
            toolScope.onEvent(ev);
            fileGuard.onEvent(ev);
          },
          onSessionCreated: (data: any) => lead.onSessionCreated(data),
        });
      }
    } catch {
      /* no briefing / lead brief for this instance */
    }

    // An empty port lookup says why (lib/shellLock.ts). Fail-open: it is only a hint.
    try {
      if (typeof ctx?.tool?.hook === "function") await ctx.tool.hook("execute.after", (event: any) => addPortLine(event));
    } catch {
      /* no hint for this instance */
    }

    // In a chat the lead leads, a long foreground shell wait runs in the background (lib/shellWait.ts). Fail-open: with no hook the call runs as asked.
    try {
      if (typeof ctx?.tool?.hook === "function") {
        const shellWait = createShellWait({ isLed: (sessionID) => toolScope.isLed(sessionID) });
        await ctx.tool.hook("execute.before", (event: any) => shellWait.beforeExecute(event));
      }
    } catch {
      /* no shell-wait rule for this instance */
    }

    // A very long shell result is capped as it arrives (token savings 6), for the trial's "on" arm only (lib/shellCap.ts). Optional and
    // fail-open: with no hook on this instance the shell result simply stays as OpenCode built it.
    try {
      if (typeof ctx?.tool?.hook === "function") {
        const shellCap = createDefaultShellCap(ctx);
        await ctx.tool.hook("execute.after", (event: any) => shellCap.afterExecute(event));
      }
    } catch {
      /* no shell cap for this instance */
    }
  },
});
