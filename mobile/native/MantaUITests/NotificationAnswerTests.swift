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

    func testATapOpensTheSessionElseHome() {
        XCTAssertEqual(AlertDestination.of(userInfo: ["sessionId": "ses_1", "target": ["kind": "decision"]]), .session("ses_1"))
        XCTAssertEqual(AlertDestination.of(userInfo: ["target": ["kind": "artifact", "id": "a"]]), .home)
        XCTAssertEqual(AlertDestination.of(userInfo: ["sessionId": ""]), .home)
    }
}
