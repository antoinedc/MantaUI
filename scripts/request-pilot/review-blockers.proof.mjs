// Explicit take-the-fix-out checks. Run only on a disposable Freestyle VM:
// node --test scripts/request-pilot/review-blockers.proof.mjs
// Every mutation is confined to a synthetic copy, never the source worktree.
import { test } from "node:test";
import { mutationProof } from "./proofFixture.mjs";

const prove = mutationProof("fleet-blocker-proof-");
const mutations = [
  ["1 handoff callback", "src/server/agents.mjs", 'input, launch: launchHandoff', 'input, launch: handoff', "src/server/agentsHandoffProject.test.mjs", "boot-registered"],
  ["1 specialist callback", "src/server/agents.mjs", 'input, launch: launchChatStart', 'input, launch: chatStart', "src/server/agentsChatTasks.test.mjs", "boot-registered"],
  ["1 opt-out legacy path", "src/server/requests/delivery.mjs", '(!ctx || !ctx.enabled)', '(!ctx)', "src/server/requests/delivery.test.mjs", "opt-out restores"],
  ["2 child owned slice", "src/server/requests/store.mjs", 'text: s.text.slice(span.start, span.end)', 'text: s.text', "src/server/requests/store.test.mjs", "child context serializes"],
  ["3 context continuation", "src/server/requests/store.mjs", 'nextCursor: evidence.length < evidenceRows.length && evidence.length', 'nextCursor: false', "src/server/requests/delivery.test.mjs", "scoped context pages"],
  ["3 direct scoped inputs", "src/server/requests/delivery.mjs", 'const evidence = store.scopedEvidence({ sessionId: input.sessionID, request: op.request, requestRevision: op.requestRevision, ids });', 'const evidence = ids.map(id => store.context({ sessionId: input.sessionID }).eligible.evidence.find(ev => ev.id === id));', "src/server/requests/delivery.test.mjs", "scoped context pages"],
  ["3 scoped review nomination", "src/server/requests/delivery.mjs", 'store.scopedEvidence({ sessionId: input.sessionID, request: a.request, requestRevision: a.requestRevision, ids: [evidence.revisionEvidenceId] })', 'store.context({ sessionId: input.sessionID }).eligible.evidence', "src/server/requests/liveBinding.test.mjs", "registered core"],
  ["3 scoped terminal review", "src/server/requests/delivery.mjs", 'store.scopedEvidence({ sessionId: job.childSessionID, request: t.request, requestRevision: t.requestRevision, ids: t.inputEvidenceIds })', 'store.context({ sessionId: job.childSessionID }).eligible.evidence', "src/server/requests/liveBinding.test.mjs", "registered core"],
  ["3 registered context cursor", "src/server/requests/engine.mjs", 'cursor: input.cursor', 'cursor: undefined', "src/server/requests/liveBinding.test.mjs", "registered core"],
  ["3 tool cursor forwarding", "docs/opencode-plugins-v2/manta/tools/requests.ts", '...(typeof args.cursor === "string" ? { cursor: args.cursor } : {})', '', "scripts/opencode-v2/request-tools.test.mjs", "real tool twins"],
  ["4 terminal new round", "src/server/requests/store.mjs", 'if (ended.length && !ended.some', 'if (false && ended.length && !ended.some', "src/server/requests/liveBinding.test.mjs", "registered core"],
  ["5 definite pending refusal", "src/server/requests/store.mjs", 'if (!(e instanceof RequestError) || !["SOURCE_AMBIGUOUS"', 'if (true || !(e instanceof RequestError) || !["SOURCE_AMBIGUOUS"', "src/server/requests/delivery.test.mjs", "recovery refuses"],
  ["5 atomic dispatch journal", "src/server/requests/store.mjs", 'if (dispatchRecord) run("INSERT INTO request_delivery VALUES (\'dispatch\',?,?)", dispatchRecord.key, json({ ...dispatchRecord, operationId: id }));', '', "src/server/requests/delivery.test.mjs", "reservation and verified"],
  ["6 registered active target", "src/server/requests/artifactsIntegration.mjs", 'return registration.targetView(input, principal,', 'return registration.missingTargetView(input, principal,', "src/server/requests/fixture.test.mjs", "operator entry"],
  ["7 durable opt-out", "src/server/requests/store.mjs", "WHERE kind='notification' AND json_extract(data,'$.state')", "WHERE kind='no-notification' AND json_extract(data,'$.state')", "src/server/requests/registration.test.mjs", "enrollment opt-out"],
];
for (const [name, file, from, to, target, pattern] of mutations) {
  test(`red without ${name}, green after restoration`, () => prove({ name, file, from, to, targets: [target], pattern, timeout: 60_000 }));
}
