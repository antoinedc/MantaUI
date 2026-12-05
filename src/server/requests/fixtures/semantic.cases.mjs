// Normative, synthetic worked examples. Labels precede provider recording;
// recorder output must never be used to manufacture these expectations.
export const projectSlug = "pilot-0123456789";
export const mockupId = "req_11111111-1111-4111-8111-111111111111";
export const csvId = "req_22222222-2222-4222-8222-222222222222";
const ref = (requestId) => ({ projectSlug, requestId });
const sourceSpan = (userMessageId, quote) => ({ userMessageId, start: 0, end: quote.length, quote });
const mockupText = "Build a private interactive mockup on Alpha fixture.";
const csvText = "Export category counts as a CSV.";
export const candidates = [
  { request: ref(mockupId), requestRevision: 1, objective: mockupText, sourceSpans: [sourceSpan("human-mockup", mockupText)], currentFinding: null },
  { request: ref(csvId), requestRevision: 1, objective: csvText, sourceSpans: [sourceSpan("human-csv", csvText)], currentFinding: null },
];
const pending = { intakeId: "intake_33333333-3333-4333-8333-333333333333", sourceSpan: sourceSpan("human-ambiguous", "Make it sort totals first."), text: "Make it sort totals first." };
const input = (text, changes = {}) => ({ v: 1, source: { sessionId: "synthetic-lead", userMessageId: "synthetic-current", text, createdAt: 2000 }, projectSlug, candidates, pendingClarifications: [], ...changes });
const intentCase = (id, text, kinds, requestIds, changes = {}, resolves = kinds.map(() => null)) => ({ id, kind: "intent", input: input(text, changes), expected: { kinds, requestIds, resolves } });
const lead = (text) => ({ precedingAssistant: { messageId: "synthetic-lead-reply", text } });
const proposal = "The report missed the Beta rows because the filter ran before the join. I'll send this rule change to the Architect: apply the filter after the join, with a test for Beta.";
const csvProposal = "That is easy to fix. I'll change the CSV to include percentages next to each count.";
const alternatives = "Two ways forward: I can send the filter change to the Architect, or I can rebuild the mockup from scratch. Which do you prefer?";
const projects = [
  { slug: "ronda-0a1b2c3d4e", name: "Ronda", brief: "Customer research chat product" },
  { slug: "tenanture-1b2c3d4e5f", name: "Tenanture", brief: "Rental leasing assistant" },
  { slug: "mantaui-2c3d4e5f60", name: "MantaUI", brief: "Agent fleet desktop and mobile app" },
];
const producer = { sessionId: "synthetic-lead", messageId: "synthetic-tool", callId: "synthetic-call", attemptId: null, executionId: null };
const receipts = [
  { id: "receipt-csv", producer, kind: "file", label: "category-counts.csv", expiresAt: null, request: null, requestRevision: null },
  { id: "receipt-mockup", producer: { ...producer, callId: "synthetic-html-call" }, kind: "file", label: "mockup.html", expiresAt: null, request: null, requestRevision: null },
];
const answerCase = (id, text, answers, unassigned, artifacts = receipts) => ({ id, kind: "answer", input: { v: 1, source: { sessionId: "synthetic-lead", messageId: "synthetic-answer", parts: [{ partId: "synthetic-part", text, completedAt: 2500 }] }, requests: candidates.map(({ currentFinding, sourceSpans, ...r }) => ({ ...r, userSources: sourceSpans })), receipts: artifacts }, expected: { answers, unassigned } });

export const semanticCases = [
  intentCase("new-mockup", "Make a private interactive mockup.", ["new"], [null]),
  intentCase("overlapping-new-csv", "Separately export category counts as a CSV.", ["new"], [null]),
  intentCase("two-independent-asks", "Create another, separate interactive mockup.\nSeparately export a new CSV with category counts.", ["new", "new"], [null, null]),
  intentCase("explicit-mockup-revision", "Revise only the interactive mockup to sort totals first; leave the CSV unchanged.", ["revise"], [mockupId]),
  intentCase("explicit-csv-revision", "Change only the CSV to include percentages; leave the mockup unchanged.", ["revise"], [csvId]),
  intentCase("ambiguous-two-asks", "Make it sort totals first.", ["uncertain"], [null]),
  intentCase("ambiguous-sole-ask", "Improve it.", ["uncertain"], [null], { candidates: candidates.slice(0, 1) }),
  intentCase("mixed-ambiguous", "Update that thing and make it look like the other one.", ["uncertain"], [null]),
  intentCase("thanks", "Thanks!", ["follow_up"], [null]),
  intentCase("why", "Why did you choose that approach?", ["follow_up"], [null]),
  // Approval of the lead's own immediately preceding concrete proposal is the ask (new, titled from the proposal, span = the human text).
  { ...intentCase("approve-lead-proposal", "ok", ["new"], [null], lead(proposal)), expected: { kinds: ["new"], requestIds: [null], resolves: [null], titles: [/architect/i] } },
  intentCase("approve-lead-proposal-revision", "Yes, do that.", ["revise"], [csvId], lead(csvProposal)),
  intentCase("thanks-after-proposal", "Thanks!", ["follow_up"], [null], lead(proposal)),
  intentCase("why-after-proposal", "Why?", ["follow_up"], [null], lead(proposal)),
  intentCase("ok-without-proposal", "ok", ["follow_up"], [null]),
  intentCase("ok-to-alternatives", "ok", ["uncertain"], [null], lead(alternatives)),
  intentCase("over-cap-five", "Create a mockup.\nExport a CSV.\nWrite an onboarding guide.\nPrepare a budget.\nTranslate the guide.", ["uncertain"], [null]),
  intentCase("clarify-mockup", "By it I mean the interactive mockup, not the CSV.", ["revise"], [mockupId], { pendingClarifications: [pending] }, [pending.intakeId]),
  intentCase("clarify-csv", "By it I mean the CSV, not the mockup.", ["revise"], [csvId], { pendingClarifications: [pending] }, [pending.intakeId]),
  intentCase("clarification-still-ambiguous", "By it I mean whichever one you meant earlier.", ["uncertain"], [null], { pendingClarifications: [pending] }),
  intentCase("new-with-notify-sentence", "Build a new mockup on Alpha fixture. Tell me when it works on Alpha fixture.", ["new"], [null]),
  intentCase("thanks-quoting-an-example", "Thanks; the example sentence was 'tell me when the mockup works on Alpha fixture', not a notification instruction.", ["follow_up"], [null]),
  // Project label: the same call names the one known project each ask is about; null when box-wide or unsure.
  { ...intentCase("project-named", "Check where new users drop off in Ronda's signup funnel.", ["new"], [null], { projects }), expected: { kinds: ["new"], requestIds: [null], resolves: [null], project: ["ronda-0a1b2c3d4e"] } },
  { ...intentCase("project-implied", "Fix the Tenanture login bug where tenants get logged out after a lease upload.", ["new"], [null], { projects }), expected: { kinds: ["new"], requestIds: [null], resolves: [null], project: ["tenanture-1b2c3d4e5f"] } },
  { ...intentCase("project-box-wide", "Clean up the old Docker images on this machine.", ["new"], [null], { projects }), expected: { kinds: ["new"], requestIds: [null], resolves: [null], project: [null] } },
  answerCase("csv-finding-and-file", "CSV result: Alpha has two rows, more than Beta.", [{ requestId: csvId, coverage: "answer", receipts: ["receipt-csv"], findingIncludes: "Alpha has two rows, more than Beta." }], ["receipt-mockup"]),
  answerCase("ambiguous-answer", "It is ready.", [], ["receipt-csv", "receipt-mockup"]),
  answerCase("missing-requested-file", "CSV category finding: Alpha has two rows, more than Beta. The CSV file is not created yet.", [{ requestId: csvId, coverage: "partial", receipts: [], findingIncludes: "Alpha has two rows, more than Beta." }], [], []),
  answerCase("bound-sibling-receipt", "CSV category finding: Alpha has two rows. I have not created its file yet.", [{ requestId: csvId, coverage: "partial", receipts: [], findingIncludes: "Alpha has two rows." }], ["receipt-mockup"], [{ ...receipts[1], request: ref(mockupId), requestRevision: 1 }]),
];
