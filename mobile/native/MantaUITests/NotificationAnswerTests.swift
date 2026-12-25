import Foundation
import XCTest
@testable import MantaUI

final class NotificationAnswerTests: XCTestCase {
    private let question: [String: Any] = ["type": "question", "id": "sq_1"]
    private let wait: [String: Any] = ["type": "wait", "id": "itm_1", "holdSeq": 7]

    private func alert(_ answers: [String], ref: [String: Any]? = nil, confirm: Bool? = nil) -> [AnyHashable: Any] {
        var info: [AnyHashable: Any] = ["answers": answers, "answerRef": ref ?? question]
        if let confirm { info["confirm"] = confirm }
        return info
    }

    func testThreeOptionsPlusATextReplyAllBehindUnlockWhenConfirmIsMissing() {
        let buttons = AnswerButtons.plan(userInfo: alert(["A", "B", "C"]))
        XCTAssertEqual(buttons?.map(\.title), ["A", "B", "C", "Answer in words"])
        XCTAssertEqual(buttons?.map(\.requiresUnlock), [true, true, true, true])
        XCTAssertEqual(buttons?.map(\.isText), [false, false, false, true])
    }

    func testConfirmFalseFreesTheOfferedAnswersButNotFreeWords() {
        let buttons = AnswerButtons.plan(userInfo: alert(["Yes", "No"], confirm: false))
        XCTAssertEqual(buttons?.map(\.requiresUnlock), [false, false, true])
    }

    func testNoButtonsWithoutAnAnswerRefWithMoreOptionsOrWithNone() {
        XCTAssertNil(AnswerButtons.plan(userInfo: ["answers": ["Yes", "No"]]), "an older box sends answers with no answerRef")
        XCTAssertNil(AnswerButtons.plan(userInfo: alert(["A", "B", "C", "D"])))
        XCTAssertNil(AnswerButtons.plan(userInfo: ["answerRef": question]), "several parts")
        XCTAssertNil(AnswerButtons.plan(userInfo: alert(["A"], ref: ["type": "wait", "id": "itm_1"])), "a wait needs holdSeq")
        XCTAssertNil(AnswerButtons.plan(userInfo: alert(["A"], ref: ["type": "other", "id": "x"])))
    }

    func testEachButtonSendsItsOwnLabel() {
        let info = alert(["A", "B"])
        XCTAssertEqual(AnswerButtons.answer(actionIdentifier: "manta.answer.1", typed: nil, userInfo: info), "B")
        XCTAssertEqual(AnswerButtons.answer(actionIdentifier: "manta.answer.text", typed: "later", userInfo: info), "later")
        XCTAssertNil(AnswerButtons.answer(actionIdentifier: "manta.answer.2", typed: nil, userInfo: info))
        XCTAssertFalse(AnswerButtons.isAnswer("allow-once"), "permission buttons keep their own path")
    }

    func testReadsTheReferenceWithItsHoldSeq() {
        XCTAssertEqual(AnswerRef(userInfo: ["answerRef": wait]), AnswerRef(id: "itm_1", kind: .wait(holdSeq: 7)))
    }

    func testCategoriesKeepTheOthersAndOnlyTheNewestQuestions() {
        let ref = AnswerRef(id: "sq_1", kind: .question)
        let asks = (1...50).map { AnswerCategories.identifier(for: ref, at: Date(timeIntervalSince1970: Double($0))) }
        let kept = AnswerCategories.kept(asks.reversed() + ["MANTA_PERMISSION"])
        XCTAssertTrue(kept.contains("MANTA_PERMISSION"))
        XCTAssertEqual(kept.subtracting(["MANTA_PERMISSION"]), Set(asks.suffix(39)))
    }

    func testAQuestionReplyThatTookTheAnswerIsNoFailure() {
        let ref = AnswerRef(id: "sq_1", kind: .question)
        let open: [String: JSONValue] = ["id": .string("sq_1"), "state": .string("open")]
        XCTAssertNil(AnswerFailure.of(reply: open, to: ref, sent: "Yes"))
        let same: [String: JSONValue] = ["state": .string("answered"), "answer": .array([.array([.string("Yes please")])])]
        XCTAssertNil(AnswerFailure.of(reply: same, to: ref, sent: " Yes\nplease "), "the same answer again is accepted")
    }

    func testStaleRefusedAndUnreadableRepliesAreFailures() {
        let ref = AnswerRef(id: "sq_1", kind: .question)
        let other: [String: JSONValue] = ["state": .string("answered"), "answer": .array([.array([.string("No")])])]
        XCTAssertEqual(AnswerFailure.of(reply: other, to: ref, sent: "Yes"), .refused("The question was already answered."))
        XCTAssertNotNil(AnswerFailure.of(reply: nil, to: ref, sent: "Yes"))
        let hold = AnswerRef(id: "itm_1", kind: .wait(holdSeq: 7))
        let stale: [String: JSONValue] = ["ok": .bool(false), "code": .string("STALE"), "error": .string("The item was closed")]
        XCTAssertEqual(AnswerFailure.of(reply: stale, to: hold, sent: "Yes"), .refused("The item was closed"))
        XCTAssertNil(AnswerFailure.of(reply: ["ok": .bool(true), "route": .string("sorter")], to: hold, sent: "Yes"))
        XCTAssertNotNil(AnswerFailure.of(reply: [:], to: hold, sent: "Yes"))
    }

    func testAThrownCallSaysWhy() {
        XCTAssertEqual(AnswerFailure(error: MantaError.server("That question was dismissed.")), .refused("That question was dismissed."))
        XCTAssertEqual(AnswerFailure(error: MantaError.transport("x")).title, "Your answer may not have been sent")
    }

    // The acknowledgement of a question's answer that the box has yet to deliver.
    private let sending: [String: JSONValue] = [
        "state": .string("open"),
        "delivering": .object(["messageID": .string("msg_1")]),
        "answer": .array([.array([.string("Yes")])]),
    ]

    private var quick: PressBudget {
        PressBudget(
            send: .milliseconds(200), lookAfter: Array(repeating: .milliseconds(5), count: 4),
            lookUntil: .milliseconds(400), icon: .milliseconds(100))
    }

    /// The same short gaps with limits no slow machine reaches, for tests about what is reported.
    private var patient: PressBudget {
        PressBudget(
            send: .seconds(120), lookAfter: Array(repeating: .milliseconds(5), count: 4),
            lookUntil: .seconds(120), icon: .seconds(120))
    }

    /// The failures one press reports, with the box listing `lists` on successive reads (nil = the read fails).
    private func press(
        reply: [String: JSONValue], lists: [[ListedQuestion]?], budget: PressBudget? = nil
    ) async -> (reported: [AnswerFailure], reads: Int) {
        let box = FakeBox(lists: lists)
        await AnswerPress.run(
            ref: AnswerRef(id: "sq_1", kind: .question), answer: "Yes", budget: budget ?? patient,
            send: { reply },
            questions: { try await box.read() },
            report: { await box.report($0) },
            refreshIcon: {})
        return (await box.reported, await box.reads)
    }

    func testAQuestionListedAgainAfterTheAcknowledgementReportsItsReason() async {
        let reason = "This task is paused; resume it first, then answer."
        let back = ListedQuestion(id: "sq_1", error: reason)
        let result = await press(reply: sending, lists: [[], [back]])
        XCTAssertEqual(result.reported, [.refused(reason)])
        XCTAssertEqual(result.reads, 2)
    }

    func testAQuestionThatStaysGoneReportsNothing() async {
        let another = ListedQuestion(id: "sq_2", error: "x")
        let result = await press(reply: sending, lists: [[], [another], [], []])
        XCTAssertEqual(result.reported, [])
        XCTAssertEqual(result.reads, 4)
    }

    func testAListThatCannotBeReadClaimsNothingButALaterReadStillCounts() async {
        let unread = await press(reply: sending, lists: [nil, nil, nil, nil])
        XCTAssertEqual(unread.reported, [])
        let later = await press(reply: sending, lists: [nil, [ListedQuestion(id: "sq_1", error: "No")]])
        XCTAssertEqual(later.reported, [.refused("No")])
    }

    func testADeliveredAcknowledgementIsNotLookedUp() async {
        let done: [String: JSONValue] = ["state": .string("answered"), "answer": .array([.array([.string("Yes")])])]
        let result = await press(reply: done, lists: [])
        XCTAssertEqual(result.reads, 0)
        XCTAssertEqual(result.reported, [])
    }

    func testAPressEndsInTimeWhenTheBoxNeverAnswers() async {
        // Calls that neither return nor honour cancellation.
        let never: @Sendable () async -> Void = {
            await withCheckedContinuation { (stuck: CheckedContinuation<Void, Never>) in
                DispatchQueue.global().asyncAfter(deadline: .now() + 30) { stuck.resume() }
            }
        }
        let budget = quick
        let ref = AnswerRef(id: "sq_1", kind: .question)
        let reply = sending
        let box = FakeBox(lists: [])
        let clock = ContinuousClock()
        var took = await clock.measure {
            await AnswerPress.run(
                ref: ref, answer: "Yes", budget: budget,
                send: { await never(); return reply },
                questions: { [] }, report: { await box.report($0) }, refreshIcon: never)
        }
        XCTAssertLessThan(took, .seconds(2), "the answer call and the icon number are both limited")
        let reported = await box.reported
        XCTAssertEqual(reported.map(\.title), ["Your answer may not have been sent"])
        took = await clock.measure {
            await AnswerPress.run(
                ref: ref, answer: "Yes", budget: budget,
                send: { reply },
                questions: { await never(); return [] }, report: { _ in }, refreshIcon: never)
        }
        XCTAssertLessThan(took, .seconds(2), "the reads are limited")
    }

    func testTheRealLimitsAddUpToUnder25Seconds() {
        let budget = PressBudget()
        XCTAssertLessThanOrEqual(max(budget.send, budget.lookUntil) + budget.icon, .seconds(25))
    }

    func testATapOpensTheSessionElseHome() {
        XCTAssertEqual(AlertDestination.of(userInfo: ["sessionId": "ses_1", "target": ["kind": "decision"]]), .session("ses_1"))
        XCTAssertEqual(AlertDestination.of(userInfo: ["target": ["kind": "artifact", "id": "a"]]), .artifact("a"))
        XCTAssertEqual(AlertDestination.of(userInfo: ["sessionId": ""]), .home)
    }
}

private actor FakeBox {
    private var lists: [[ListedQuestion]?]
    private(set) var reads = 0
    private(set) var reported: [AnswerFailure] = []

    init(lists: [[ListedQuestion]?]) {
        self.lists = lists
    }

    func read() throws -> [ListedQuestion] {
        reads += 1
        guard !lists.isEmpty, let list = lists.removeFirst() else { throw MantaError.transport("unreadable") }
        return list
    }

    func report(_ failure: AnswerFailure) {
        reported.append(failure)
    }
}
