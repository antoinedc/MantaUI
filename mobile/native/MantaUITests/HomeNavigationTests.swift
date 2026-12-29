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

// Which side chat a door leads to. Invented data only.
@MainActor
final class LineDoorTests: XCTestCase {
    private actor Asked {
        private(set) var lookups: [AskLookup] = []
        func add(_ lookup: AskLookup) { lookups.append(lookup) }
    }

    private let place = AskPlace(project: "harbor", ask: "a1", title: "Blocking berths")

    private func makeAPI(supported: Bool, asked: Asked, answer: AskPlace?) -> AsksAPI {
        AsksAPI(box: { "box" }, supported: { supported }, list: { _ in .disabled }, seen: { _ in },
                find: { await asked.add($0); return answer })
    }

    /// The alert's landing, with the box answering `places`.
    private func land(_ destination: AlertDestination, places: [AskLookup: AskPlace] = [:], card: Bool = false,
                      asked: Asked = Asked()) async -> AlertLanding {
        await AlertLanding.of(
            destination, now: 10,
            hasDecision: { _ in card },
            artifact: { _ in throw MantaError.server("unused") },
            projectOfItem: { _ in nil },
            lookUp: { lookup in
                await asked.add(lookup)
                return LineDoor.of(places[lookup].map(LineAnswer.line) ?? .noLine)
            })
    }

    private let question = AlertDestination.of(userInfo: [
        "sessionId": "ses_1", "target": ["kind": "decision", "key": "question:sq_1"],
    ])

    func testAQuestionsAlertIsLookedUpByItsBareIdAndOpensTheLine() async {
        let asked = Asked()
        let landing = await land(question, places: [.question("sq_1"): place], card: true, asked: asked)
        XCTAssertEqual(landing, .line(project: "harbor", ask: "a1"))
        let lookups = await asked.lookups
        XCTAssertEqual(lookups, [.question("sq_1")])
    }

    func testAQuestionWithNoLineLandsOnHomeWithItsCardAsBefore() async {
        let landing = await land(question, card: true)
        XCTAssertEqual(landing, .decision("question:sq_1"))
    }

    func testAGoneQuestionWithNoLineLooksItsChatUp() async {
        let landing = await land(question, places: [.session("ses_1"): place])
        XCTAssertEqual(landing, .line(project: "harbor", ask: "a1"))
        let without = await land(question)
        XCTAssertEqual(without, .session("ses_1"))
    }

    func testAChatsAlertIsLookedUpBySession() async {
        let found = await land(.session("ses_2"), places: [.session("ses_2"): place])
        XCTAssertEqual(found, .line(project: "harbor", ask: "a1"))
        let none = await land(.session("ses_2"))
        XCTAssertEqual(none, .session("ses_2"))
    }

    func testSomethingDoneOnTheSpotOpensTheMainConversationAtItsMessage() async {
        var spot = place
        spot.messageId = "msg_1"
        let landing = await land(.session("ses_2"), places: [.session("ses_2"): spot])
        XCTAssertEqual(landing, .mainMessage(project: "harbor", messageId: "msg_1", otherwise: .session("ses_2")))
    }

    func testAMatchAnErrorAndALateAnswer() async {
        let place = self.place
        let match = await LineAnswer.of(.session("s"), find: { _ in place })
        XCTAssertEqual(LineDoor.of(match), .line(project: "harbor", ask: "a1"))
        let none = await LineAnswer.of(.session("s"), find: { _ in nil })
        XCTAssertEqual(LineDoor.of(none), .asBefore)
        let failed = await LineAnswer.of(.session("s"), find: { _ in throw MantaError.transport("down") })
        XCTAssertEqual(failed, .unknown)
        XCTAssertEqual(LineDoor.of(failed), .asBefore)
        let late = await LineAnswer.of(.session("s"), limit: .milliseconds(20), find: { _ in
            try await Task.sleep(for: .seconds(30))
            return place
        })
        XCTAssertEqual(late, .unknown)
    }

    func testAnAnswerDoesNotOverrideWhatWasOpenedSince() {
        var routes = ThreadRoutes()
        let ticket = routes.begin()
        XCTAssertTrue(routes.isCurrent(ticket))
        _ = routes.begin()
        XCTAssertFalse(routes.isCurrent(ticket))
    }

    func testAHitInAnotherProjectStacksTheLineOverThatProjectsPage() {
        let other = LineDoor.of(.line(AskPlace(project: "beacon", ask: "a9")))
        guard case .line(let project, let ask) = other else { return XCTFail("no line") }
        XCTAssertEqual(LineStack.overProject(project, name: "Beacon", ask: ask),
                       [.project(slug: "beacon", name: "Beacon"), .line(project: "beacon", ask: "a9")])
    }

    func testAnOlderBoxIsNeverAsked() async {
        let asked = Asked()
        let api = makeAPI(supported: false, asked: asked, answer: place)
        let answer = await LineAnswer.of(.session("s"), find: { try await api.find($0) })
        XCTAssertEqual(answer, .noLine)
        let lookups = await asked.lookups
        XCTAssertEqual(lookups, [])
    }

    func testAHomeQuestionIsLookedUpOnce() async {
        let asked = Asked()
        let api = makeAPI(supported: true, asked: asked, answer: place)
        let lines = QuestionLines()
        await lines.look("question:sq_1", find: { try await api.find($0) })
        await lines.look("question:sq_1", find: { try await api.find($0) })
        await lines.look("merge:pr_1", find: { try await api.find($0) })
        // A question held on a work item is looked up by the item.
        await lines.look("wait:itm_1:1", find: { try await api.find($0) })
        XCTAssertEqual(lines.found, ["question:sq_1": place, "wait:itm_1:1": place])
        let lookups = await asked.lookups
        XCTAssertEqual(lookups, [.question("sq_1"), .question("itm_1")])
    }

    func testALookupThatFailedIsAskedAgain() async {
        let place = self.place
        let lines = QuestionLines()
        await lines.look("question:sq_1", find: { _ in throw MantaError.transport("down") })
        XCTAssertEqual(lines.found, [:])
        await lines.look("question:sq_1", find: { _ in place })
        XCTAssertEqual(lines.found, ["question:sq_1": place])
    }
}
