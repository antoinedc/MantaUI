import assert from "node:assert/strict";

export function assertSemanticResult(example, output) {
  const e = example.expected;
  if (example.kind === "intent") {
    assert.deepEqual(output.intents.map((i) => i.kind), e.kinds, `${example.id}: intent kinds`);
    assert.deepEqual(output.intents.map((i) => i.requestId), e.requestIds, `${example.id}: intended ask, never sole/latest fallback`);
    assert.deepEqual(output.intents.map((i) => i.resolvesIntakeId), e.resolves, `${example.id}: selected unresolved intake`);
    assert.deepEqual(output.intents.map((i) => i.notify?.targetId ?? null), e.notifyTargets, `${example.id}: scoped consent nomination`);
    if (e.project) assert.deepEqual(output.intents.map((i) => i.project ?? null), e.project, `${example.id}: project label`);
    for (const [index, pattern] of (e.titles ?? []).entries()) assert.match(output.intents[index].title ?? "", pattern, `${example.id}: the title summarises the proposed action`);
  } else if (example.kind === "answer") {
    assert.deepEqual(output.answers.map((a) => ({ requestId: a.request.requestId, coverage: a.coverage, receipts: [...a.receiptIds].sort() })), e.answers.map(({ findingIncludes, ...a }) => ({ ...a, receipts: [...a.receipts].sort() })), `${example.id}: answer bundle ownership`);
    for (const [index, answer] of output.answers.entries()) assert.ok(answer.findings.map((f) => f.quote).join("\n").includes(e.answers[index].findingIncludes), `${example.id}: worked-example finding`);
    assert.deepEqual([...output.unassignedReceiptIds].sort(), [...e.unassigned].sort(), `${example.id}: unassigned receipts`);
  } else {
    assert.deepEqual(output.decisions.map((d) => d.confirmed), e.confirmed, `${example.id}: independent human consent`);
    for (const [index, d] of output.decisions.entries()) if (d.confirmed) assert.equal(d.usesPriorPolicy, e.usesPriorPolicy[index], `${example.id}: explicit reuse, never implicit inheritance`);
  }
}
