import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkedPacket, extractionInstruction, EXTRACTION_VERSION, packetHash, parseExtraction } from "./extraction.mjs";
import { createRequestStore } from "./store.mjs";
import { semanticCases } from "./fixtures/semantic.cases.mjs";
import { assertSemanticResult } from "./fixtures/semantic.assertions.mjs";

const sha = (text) => createHash("sha256").update(text).digest("hex");
function assertDomainProjection(example, output) {
  const dir = mkdtempSync(join(tmpdir(), "request-recording-")), store = createRequestStore({ path: join(dir, "state.sqlite"), now: () => 1000 });
  const p = example.input, ids = new Map(), intakes = new Map();
  const human = (messageId, text, createdAt) => { store.reserveHuman({ sessionId: p.source.sessionId, messageId, text, createdAt }); store.delivered({ sessionId: p.source.sessionId, messageId, origin: "user" }); };
  try {
    store.enroll({ sessionId: p.source.sessionId, projectSlug: p.projectSlug, enabled: true });
    for (const candidate of p.candidates) {
      const source = candidate.sourceSpans[0]; human(source.userMessageId, source.quote, 1001);
      const [created] = store.classify({ sessionId: p.source.sessionId, messageId: source.userMessageId, intents: [{ kind: "new", title: candidate.objective, span: { start: source.start, end: source.end, quote: source.quote } }] });
      ids.set(candidate.request.requestId, created.requestId);
    }
    for (const pending of p.pendingClarifications) {
      const source = pending.sourceSpan; human(source.userMessageId, pending.text, 1002);
      const [created] = store.classify({ sessionId: p.source.sessionId, messageId: source.userMessageId, intents: [{ kind: "uncertain", span: { start: source.start, end: source.end, quote: source.quote } }] });
      intakes.set(pending.intakeId, created.intakeId);
    }
    human(p.source.userMessageId, p.source.text, p.source.createdAt);
    const accepted = store.classify({ sessionId: p.source.sessionId, messageId: p.source.userMessageId, targetIds: p.targets.map((t) => t.targetId), intents: output.intents.map(({ reason, ...i }) => ({ ...i, requestId: i.requestId ? ids.get(i.requestId) : null, resolvesIntakeId: i.resolvesIntakeId ? intakes.get(i.resolvesIntakeId) : null })) });
    const read = store.readList({ sessionId: p.source.sessionId });
    assert.equal(read.requests.length, p.candidates.length + example.expected.kinds.filter((k) => k === "new").length, `${example.id}: no invented requests`);
    for (const candidate of p.candidates) {
      const revised = example.expected.kinds.filter((kind, index) => kind === "revise" && example.expected.requestIds[index] === candidate.request.requestId).length;
      const actual = read.requests.find((r) => r.request.requestId === ids.get(candidate.request.requestId));
      assert.equal(actual.requestRevision, 1 + revised, `${example.id}: only the intended issued ask may be revised`);
    }
    if (example.expected.kinds.includes("uncertain")) assert.equal(store.hasUncertain(p.source.sessionId), true, `${example.id}: ambiguity remains unassigned`);
    for (const [index, target] of example.expected.notifyTargets.entries()) if (target) {
      const request = { projectSlug: p.projectSlug, requestId: accepted[index].requestId }, policy = store.readDetail(request).request.notifyPolicy;
      assert.equal(policy.targetId, target, `${example.id}: only the nominated registered target`);
      assert.equal(policy.requestRevision, accepted[index].requestRevision);
      if (output.intents[index].resolvesIntakeId) {
        assert.equal(policy.sourceSpan.userMessageId, p.pendingClarifications.find((c) => c.intakeId === output.intents[index].resolvesIntakeId).sourceSpan.userMessageId);
        assert.equal(policy.clarificationSpan.userMessageId, p.source.userMessageId);
      }
    }
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
}
test("two independently recorded OpenAI passes qualify the current prompt/schema on synthetic intent, ambiguity, revision, answer and consent cases offline", () => {
  const path = new URL("./fixtures/semantic.recordings.json", import.meta.url);
  assert.ok(existsSync(path), "Current extraction requires two real recorded qualification passes; CI must never fabricate them or call a provider");
  const recording = JSON.parse(readFileSync(path, "utf8"));
  assert.equal(recording.schemaVersion, EXTRACTION_VERSION);
  assert.equal(recording.contractSha256, sha(readFileSync(new URL("./extraction.mjs", import.meta.url))), "Any prompt/schema change requires rerecording and review");
  assert.equal(recording.syntheticOnly, true);
  assert.equal(recording.model.providerID, "openai");
  assert.equal(recording.model.modelID, "gpt-6.1-sol", "A different qualification model requires explicit re-recording and review");
  assert.equal(recording.passes.length, 2);
  for (const [pass, rows] of recording.passes.entries()) {
    assert.deepEqual(rows.map((r) => r.id).sort(), semanticCases.map((c) => c.id).sort(), `pass ${pass + 1}: no missing/skipped examples`);
    for (const example of semanticCases) {
      const row = rows.find((r) => r.id === example.id), packet = checkedPacket(example.kind, example.input);
      assert.equal(row.qualified, true, `${example.id}: live recording failed qualification`);
      assert.equal(row.packetHash, packetHash(packet), `${example.id}: immutable input`);
      assert.equal(row.promptSha256, sha(extractionInstruction(example.kind, packet)), `${example.id}: exact qualified prompt`);
      const output = parseExtraction(example.kind, row.raw, packet);
      assertSemanticResult(example, output);
      if (example.kind === "intent" && output.intents.some((i) => i.notify)) {
        assert.ok(row.consent, `${example.id}: nomination alone isn't consent`);
        const guard = checkedPacket("consent", { v: 1, packet, intents: output.intents, priorPolicies: [] });
        assert.equal(row.consent.packetHash, packetHash(guard));
        assert.equal(row.consent.promptSha256, sha(extractionInstruction("consent", guard)));
        assert.ok(parseExtraction("consent", row.consent.raw, guard).decisions.every((d) => d.confirmed));
      }
      if (example.kind === "intent") assertDomainProjection(example, output);
    }
  }
});
