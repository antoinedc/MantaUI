// Area: settings and the long tail of /rpc channels the apps call (accounts, models, usage, agents, forge, knowledge, research, …).
//
// Table-driven. Each row is ONE channel called as the app calls it; a read is recorded as a schema (types + required keys), a write is
// called with arguments the box must refuse (or that change nothing), so the sandbox stays as seeded and the channel's existence,
// argument checking and error class are pinned. A channel that would reach outside the sandbox (network, a provider, the self-update
// script) is not called: it is listed with its reason in notcovered.mjs.

import { fixture, sweep } from "./_kit.mjs";

export const cases = [
  {
    id: "channels-reads",
    area: "settings",
    title: "read channels: usage, models, accounts, agents, optimizer, ledger, knowledge, research, forge, handoff, topics",
    surfaces: [
      "rpc:usage:list", "rpc:usage:alerts", "rpc:usage-stopped:list", "rpc:usage-stopped:view", "rpc:models:table", "rpc:models:picker", "rpc:models:unidentified",
      "rpc:ledger:summary", "rpc:optimizer:summary", "rpc:optimizer:series", "rpc:optimizer:prices", "rpc:accounts:health", "rpc:accounts:row-states", "rpc:accounts:list", "rpc:accounts:retry",
      "rpc:accounts:endpoint-probe", "rpc:background:status", "rpc:summary-model:status", "rpc:summary-model:search", "rpc:opencode:get-providers", "rpc:opencode:get-subagents", "rpc:opencode:claude-cli-status",
      "rpc:agents:approved-models", "rpc:agents:history", "rpc:agents:profile", "rpc:agents:fleet-seen", "rpc:agents:project-summary-seen",
      "rpc:knowledge:settings-get", "rpc:knowledge:changes", "rpc:research:sources-list", "rpc:forge:status", "rpc:forge:probe", "rpc:forge:repos", "rpc:forge:inbox", "rpc:handoff:list", "rpc:handoff:get",
      "rpc:work:counts", "rpc:work:home", "rpc:work:project", "rpc:work:activity", "rpc:work:item", "rpc:artifacts:all", "rpc:artifacts:ready", "rpc:artifacts:get", "rpc:artifacts:feedback-target", "rpc:artifacts:page-changes", "rpc:needs:context", "rpc:agents:tracker-item", "rpc:voice:list-notes", "rpc:claude:login-cancel", "rpc:server:changelog",
      "rpc:agents:change-for", "rpc:agents:changes-for-job", "rpc:agents:task-research", "rpc:agents:trial-transcript", "rpc:accounts:seat-status", "rpc:accounts:resign-status",
      "rpc:clipboard:write-text", "rpc:clipboard:read-image", "rpc:usage-stopped:stamp-last-looked", "rpc:routing:choose", "rpc:model-prefs:seed", "rpc:providers:order-list",
    ],
    async run(ctx) {
      await fixture(ctx);
      const sid = ctx.session("alpha/Chat one").id;
      const none = { mode: "status" };
      await sweep(ctx, [
        ["usage:list"], ["usage:alerts"], ["usage-stopped:list"], ["usage-stopped:view"], ["usage-stopped:stamp-last-looked", [], none],
        ["models:table"], ["models:picker"], ["models:unidentified"], ["ledger:summary"], ["optimizer:summary", [], { mode: "status" }], ["optimizer:series", [{ range: "24h" }], { mode: "status" }], ["optimizer:prices", [], { mode: "status" }],
        ["accounts:health"], ["accounts:row-states"], ["accounts:list", [{}]], ["accounts:retry", [{ providerID: "no-such-provider" }], none], ["accounts:endpoint-probe", [{ endpointKey: "no-such-endpoint" }], none],
        ["accounts:seat-status", [{ seatId: "no-such-seat" }], none], ["accounts:resign-status", [{ flowId: "no-such-flow" }], none],
        ["background:status"], ["summary-model:status"], ["summary-model:search", [{ query: "haiku" }], none], ["opencode:get-providers"], ["opencode:get-subagents"], ["opencode:claude-cli-status"],
        ["agents:approved-models"], ["agents:history", [{ slug: "dev" }], none], ["agents:profile", [{ slug: "dev" }], none], ["agents:fleet-seen", [{}], none], ["agents:project-summary-seen", [{}], none],
        ["agents:change-for", [{ sessionId: sid }], none], ["agents:changes-for-job", [{ jobId: "00000000" }], none], ["agents:task-research", [{ jobId: "00000000" }], none], ["agents:trial-transcript", [{ trialId: "none" }], none],
        ["knowledge:settings-get"], ["knowledge:changes", [{}], none], ["research:sources-list"], ["forge:status"], ["forge:probe", [], none], ["forge:repos", [], none], ["forge:inbox", [], none],
        ["handoff:list", [{ sessionId: sid }], none], ["handoff:get", [{ id: "nope" }], { exact: true }],
        ["work:counts", [], none], ["work:home", [], none], ["work:project", [{ project: "alpha" }], none], ["work:activity", [{ project: "alpha" }], none], ["work:item", [{ item: "no-such" }], none],
        ["artifacts:all", [{}], none], ["artifacts:ready", [{}], none], ["artifacts:get", [{ id: "no-such" }], none], ["artifacts:feedback-target", [{ id: "no-such" }], none], ["artifacts:page-changes", [{ id: "no-such" }], none], ["needs:context", [{ key: "no-such" }], none], ["agents:tracker-item", [{ item: "no-such" }], none],
        ["voice:list-notes", [sid]], ["claude:login-cancel"], ["server:changelog", [], none],
        ["clipboard:write-text", ["x"], none], ["clipboard:read-image", [], none], ["routing:choose", [{ sessionId: sid, text: "hi" }], none], ["model-prefs:seed", [{ sessions: {} }], none], ["providers:order-list"],
      ]);
    },
  },
  {
    id: "channels-asks",
    area: "settings",
    title: "the list of asks where side chats are off (the sandbox box lists no project): the list says so, no conversation or question finds a line, and no line can be marked seen",
    surfaces: ["rpc:asks:list", "rpc:asks:find", "rpc:asks:seen"],
    async run(ctx) {
      await fixture(ctx);
      await sweep(ctx, [["asks:list", [{ project: "alpha" }], { exact: true }], ["asks:find", [{ question: "no-such" }], { exact: true }], ["asks:seen", [{ ask: "no-such" }], { exact: true }]]);
    },
  },
  {
    id: "channels-servers",
    area: "settings",
    title: "the user's own servers: the list, an add command, removing one that isn't there (no server joins), a limit out of bounds, the sandbox time report and the steps of a task that isn't there",
    surfaces: ["rpc:servers:list", "rpc:servers:addCommand", "rpc:servers:remove", "rpc:servers:setLimit", "rpc:servers:time", "rpc:servers:timeSteps"],
    async run(ctx) {
      await fixture(ctx);
      await sweep(ctx, [["servers:list"], ["servers:addCommand", [], { mode: "status" }], ["servers:remove", [{ id: "no-such-server" }], { exact: true }], ["servers:setLimit", [{ key: "maxMachines", value: 0 }], { exact: true }], ["servers:time", [], { mode: "schema" }], ["servers:timeSteps", [{ id: "no-such-task" }], { exact: true }]]);
    },
  },
  {
    id: "channels-writes",
    area: "settings",
    title: "write channels, called with arguments the box refuses (or that change nothing): accounts, models, providers, agents, usage, forge, handoff, knowledge",
    surfaces: [
      "rpc:accounts:set-mode", "rpc:accounts:set-active", "rpc:accounts:rename", "rpc:accounts:add-seat", "rpc:accounts:add-seat-confirm", "rpc:accounts:cancel-seat", "rpc:accounts:resign-seat", "rpc:accounts:resign-cancel", "rpc:accounts:remove-seat",
      "rpc:models:set-default", "rpc:models:set-main", "rpc:models:set-sub", "rpc:models:retry-sub-sync", "rpc:models:opt-in", "rpc:models:set-override", "rpc:models:declare", "rpc:models:set-price", "rpc:model-prefs:set",
      "rpc:opencode:set-providers", "rpc:opencode:discover-models", "rpc:opencode:set-subagents", "rpc:opencode:sync-subagents", "rpc:opencode:set-references", "rpc:opencode:set-model-cost", "rpc:opencode:provider-auth",
      "rpc:summary-model:set", "rpc:usage-stopped:arm", "rpc:usage-stopped:disarm", "rpc:usage-stopped:apply", "rpc:usage:remind-at-reset", "rpc:agents:autonomy-set", "rpc:agents:settings-set", "rpc:agents:clear-chat",
      "rpc:agents:create", "rpc:agents:delete-conversation", "rpc:agents:dispatch", "rpc:agents:open-chat", "rpc:agents:open-project-chat", "rpc:agents:refresh-set",
      "rpc:agents:review-done", "rpc:agents:seat-add", "rpc:agents:seat-remove", "rpc:agents:seat-set", "rpc:agents:change-apply", "rpc:agents:change-discard", "rpc:agents:change-file", "rpc:agents:change-restore", "rpc:agents:change-undo",
      "rpc:agents:learned-undo", "rpc:agents:project-summary-refresh", "rpc:agents:trial", "rpc:handoff:create", "rpc:handoff:start", "rpc:handoff:retry", "rpc:handoff:rewrite", "rpc:handoff:dismiss", "rpc:handoff:set-mode", "rpc:handoff:draft-consumed",
      "rpc:knowledge:settings-set", "rpc:knowledge:undo", "rpc:research:sources-save", "rpc:research:sources-test", "rpc:work:looked", "rpc:work:resume", "rpc:work:run-again", "rpc:work:drop", "rpc:artifacts:seen", "rpc:artifacts:dismiss", "rpc:artifacts:send-feedback", "rpc:artifacts:share-page", "rpc:artifacts:page-changes-write", "rpc:artifacts:page-changes-sent", "rpc:artifacts:page-changes-checked", "rpc:agents:item-wait-answer", "rpc:agents:item-wait-dismiss", "rpc:agents:open-session-chat", "rpc:routines:send-to-chat", "rpc:delegate:approve", "rpc:forge:clone-cancel", "rpc:forge:clone-status", "rpc:forge:device-cancel",
      "rpc:forge:disconnect", "rpc:forge:draft-comment", "rpc:forge:draft-get", "rpc:forge:draft-submit", "rpc:forge:merge", "rpc:forge:pull-request", "rpc:forge:ship", "rpc:forge:ship-preview", "rpc:forge:thread-reply", "rpc:forge:diff",
      "rpc:routines:run-get", "rpc:providers:order-save",
    ],
    async run(ctx) {
      await fixture(ctx);
      const sid = ctx.session("alpha/Chat one").id;
      const refused = { mode: "status" };
      await sweep(ctx, [
        ["accounts:set-mode", [{ provider: "no-such", mode: "auto" }], refused], ["accounts:set-active", [{ provider: "no-such", seatId: "x" }], refused], ["accounts:rename", [{ provider: "no-such", seatId: "x", label: "y" }], refused],
        ["accounts:add-seat", [{ provider: "no-such" }], refused], ["accounts:add-seat-confirm", [{ seatId: "no-such", newAccount: false }], refused], ["accounts:cancel-seat", [{ seatId: "no-such" }], refused],
        ["accounts:resign-seat", [{ provider: "no-such", seatId: "x" }], refused], ["accounts:resign-cancel", [{ flowId: "no-such" }], refused], ["accounts:remove-seat", [{ provider: "no-such", seatId: "x" }], refused],
        ["models:set-default", [{ key: "no-such/model" }], refused], ["models:set-main", [{ key: "no-such/model" }], refused], ["models:set-sub", [{ key: "no-such/model" }], refused], ["models:retry-sub-sync", [], refused],
        ["models:opt-in", [{ key: "no-such/model", on: true }], refused], ["models:set-override", [{ key: "no-such/model" }], refused], ["models:declare", [{ key: "no-such/model" }], refused], ["models:set-price", [{ key: "no-such/model" }], refused],
        ["model-prefs:set", [{ sessionId: sid, selection: { providerID: "anthropic", modelID: "claude-haiku-4-5" } }], { mode: "schema" }],
        ["opencode:set-providers", [[{ op: "no-such-op" }]], refused], ["opencode:discover-models", ["http://127.0.0.1:9/v1", ""], refused], ["opencode:set-subagents", [[{ op: "no-such-op" }]], refused],
        ["opencode:sync-subagents", [{ dryRun: true }], refused], ["opencode:set-references", [[{ op: "no-such-op" }]], refused], ["opencode:set-model-cost", [{ key: "no-such/model" }], refused],
        ["opencode:provider-auth", [{ action: "status", provider: "no-such-provider" }], refused], ["summary-model:set", [{ providerID: "no-such", modelID: "no-such" }], refused],
        ["usage-stopped:arm", ["no-such-conversation"], refused], ["usage-stopped:disarm", ["no-such-conversation"], refused], ["usage-stopped:apply", [{ keys: [] }], refused], ["usage:remind-at-reset", [{ key: "no-such", sessionID: sid }], refused],
        ["agents:autonomy-set", [{ mode: "no-such-mode" }], refused], ["agents:settings-set", [{ slug: "no-such-agent" }], refused], ["agents:clear-chat", [{ slug: "no-such-agent" }], refused], ["agents:create", [{}], refused],
        ["agents:delete-conversation", [{ id: "no-such" }], refused], ["agents:dispatch", [{}], refused], ["agents:open-chat", [{ slug: "no-such-agent" }], refused], ["agents:open-project-chat", [{ project: "no-such" }], refused],
        ["agents:refresh-set", [{ slug: "no-such-agent" }], refused], ["agents:review-done", [{ id: "no-such" }], refused],
        ["agents:seat-add", [{ slug: "no-such-agent" }], refused], ["agents:seat-remove", [{ slug: "no-such-agent" }], refused], ["agents:seat-set", [{ slug: "no-such-agent" }], refused],
        ["agents:change-apply", [{ id: "no-such" }], refused], ["agents:change-discard", [{ id: "no-such" }], refused], ["agents:change-file", [{ id: "no-such" }], refused], ["agents:change-restore", [{ id: "no-such" }], refused], ["agents:change-undo", [{ id: "no-such" }], refused],
        ["agents:learned-undo", [{ id: "no-such" }], refused], ["agents:project-summary-refresh", [{ project: "no-such" }], refused], ["agents:trial", [{ trialId: "no-such" }], refused],
        ["handoff:create", [{ sessionId: "ses_no_such" }], refused], ["handoff:start", [{ id: "no-such" }], refused], ["handoff:retry", [{ id: "no-such" }], refused], ["handoff:rewrite", [{ id: "no-such" }], refused], ["handoff:dismiss", [{ id: "no-such" }], refused],
        ["handoff:set-mode", [{ sessionId: sid, mode: "no-such-mode" }], refused], ["handoff:draft-consumed", [{ sessionId: sid }], refused],
        ["knowledge:settings-set", [{ enabled: "no-such" }], refused], ["knowledge:undo", [{ id: "no-such" }], refused], ["research:sources-save", [{ id: "no-such" }], refused], ["research:sources-test", [{ id: "no-such" }], refused],
        ["work:looked", [{ project: "no-such", at: 1 }], refused], ["work:resume", [{ item: "no-such", project: "no-such" }], refused], ["work:run-again", [{ item: "no-such", project: "no-such" }], refused], ["work:drop", [{ item: "no-such", project: "no-such" }], refused],
        ["artifacts:seen", [{ id: "no-such" }], refused], ["artifacts:dismiss", [{ id: "no-such" }], refused], ["artifacts:send-feedback", [{ id: "no-such" }], refused], ["artifacts:share-page", [{ id: "no-such" }], refused],
        ["artifacts:page-changes-write", [{ id: "no-such", set: [], remove: [] }], refused], ["artifacts:page-changes-sent", [{ id: "no-such", sent: [], line: "" }], refused], ["artifacts:page-changes-checked", [{ id: "no-such", results: [] }], refused],
        ["agents:item-wait-answer", [{ id: "no-such" }], refused], ["agents:item-wait-dismiss", [{ id: "no-such" }], refused], ["agents:open-session-chat", [{ sessionId: "ses_no_such" }], refused], ["routines:send-to-chat", [{ id: "no-such" }], refused],
        ["delegate:approve", [{ id: "00000000" }], refused],
        ["forge:clone-cancel", [{ id: "no-such" }], refused], ["forge:clone-status", [{ id: "no-such" }], refused], ["forge:device-cancel", [{ grantId: "no-such" }], refused], ["forge:disconnect", [], refused],
        ["forge:draft-comment", [{}], refused], ["forge:draft-get", [{}], refused], ["forge:draft-submit", [{}], refused], ["forge:merge", [{}], refused], ["forge:pull-request", [{ cwd: ctx.fixture.projects.alpha }], refused],
        ["forge:ship", [{}], refused], ["forge:ship-preview", [{}], refused], ["forge:thread-reply", [{}], refused], ["forge:diff", [{}], refused], ["routines:run-get", ["0000000000"], refused], ["providers:order-save", [{ order: ["no-such"] }], refused],
      ]);
    },
  },
];
