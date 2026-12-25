import XCTest
@testable import MantaUI

final class HomeNavigationTests: XCTestCase {
    func testAnAlertGoesWhereItsTargetPoints() {
        func of(_ target: [String: Any]?, session: String? = nil) -> AlertDestination {
            var info: [AnyHashable: Any] = [:]
            if let target { info["target"] = target }
            if let session { info["sessionId"] = session }
            return AlertDestination.of(userInfo: info)
        }
        XCTAssertEqual(of(["kind": "decision", "key": "question:sq_1"], session: "ses_1"), .decision("question:sq_1", sessionId: "ses_1"))
        XCTAssertEqual(of(["kind": "artifact", "id": "art_1"]), .artifact("art_1"))
        XCTAssertEqual(of(["kind": "failure", "itemId": "itm_1", "number": 4, "runId": "r1"]), .failure("itm_1"))
        // An unknown kind or a null key: the session, else Home.
        XCTAssertEqual(of(["kind": "decision", "key": NSNull()], session: "ses_1"), .session("ses_1"))
        XCTAssertEqual(of(["kind": "something-new"], session: "ses_1"), .session("ses_1"))
        XCTAssertEqual(of(["kind": "something-new"]), .home)
        XCTAssertEqual(of(nil, session: "ses_2"), .session("ses_2"))
        XCTAssertEqual(of(nil), .home)
    }

    func testABoxWithoutWorkReadsKeepsTheSessionList() {
        let old = BoxCapabilities(ids: [])
        let new = BoxCapabilities(ids: ["work-reads-1"])
        XCTAssertEqual(FirstScreen.of(.loaded(old), remembered: true), .sessionList)
        XCTAssertEqual(FirstScreen.of(.loaded(new), remembered: nil), .home)
        XCTAssertEqual(FirstScreen.of(.loading, remembered: nil), .unknown)
        XCTAssertEqual(FirstScreen.of(.loading, remembered: true), .home)
        XCTAssertEqual(FirstScreen.of(.failed(lastLoaded: nil), remembered: true), .home)
        XCTAssertEqual(FirstScreen.of(.failed(lastLoaded: nil), remembered: nil), .sessionList)
        XCTAssertEqual(FirstScreen.of(.failed(lastLoaded: old), remembered: true), .sessionList)
    }

    private func message(_ id: String, _ role: OpencodeRole, _ text: String, finish: String? = nil) -> OpencodeMessage {
        OpencodeMessage(
            info: OpencodeMessageInfo(id: id, sessionID: "s", role: role, time: nil, finish: finish),
            parts: [OpencodePart(type: "text", id: "p\(id)", messageID: id, text: text)])
    }

    func testTheReplyIsWhatTheAssistantSaidAfterTheMessage() {
        let messages = [
            message("m0", .assistant, "Old", finish: "stop"), message("m1", .user, "How is it going?"),
            message("m2", .assistant, "Looking.", finish: "tool-calls"), message("m3", .assistant, "All fine.", finish: "stop"),
            message("m4", .user, "Next"), message("m5", .assistant, "Later", finish: "stop"),
        ]
        let reply = TalkReply.of(messages, after: "m1")
        XCTAssertEqual(reply.text, "Looking.\n\nAll fine.")
        XCTAssertTrue(reply.done)
        XCTAssertFalse(TalkReply.of(Array(messages.prefix(3)), after: "m1").done)
        XCTAssertEqual(TalkReply.of(messages, after: "not-there").text, "")
    }
}
