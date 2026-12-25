import XCTest
@testable import MantaUI

/// The decision cards' words (the desktop's `needsCards.ts`) and answering.
final class NeedsCardsTests: XCTestCase {
    private let now = 1_000_000_000_000.0

    private func read(_ json: String) throws -> NeedsYouRead {
        try JSONDecoder().decode(NeedsYouRead.self, from: Data(json.utf8))
    }

    private let sample = """
    {"questions":[{"id":"sq_1","project":"atlas","agentName":"Dev","taskName":"Reels","state":"open","askedAt":999999760000,
        "questions":[{"question":"Turn it on?","options":[{"label":"Turn it on (Recommended)","description":"Goes live."},{"label":"Not yet","description":""}],"multiple":false}]},
       {"id":"sq_2","project":"harbor","agentName":"Dev","state":"answered","askedAt":1,"questions":[{"question":"Old","options":[]}]}],
     "itemWaits":[{"itemId":"itm_1","number":12,"project":"harbor","title":"Listing import","reason":"stuck","text":"","since":999913600000,
        "waitId":"itm_1","holdSeq":4,"question":"","options":["Hand it over","Drop it"],"recommended":"Drop it","next":{"kind":"sorter"}},
       {"itemId":null,"number":null,"project":null,"title":"Choose","reason":"duty-conflict","text":"","since":5}],
     "chatPermissions":[{"id":"p1","sessionId":"ses_1","project":"atlas","chatTitle":"Ship it","permission":"bash","target":"npm test","askedAt":999999999000}],
     "changes":[{"id":"c1","kind":"create","agentName":"Scout","createdAt":3}],"changeProjects":{"c1":"atlas"},
     "reviews":[{"jobId":"j1","name":"Docs pass","project":"atlas","finishedAt":4,"endedBlocked":true},{"jobId":"j2","name":"Done","endedBlocked":false}],
     "count":6}
    """

    func testCardsAreTheDesktopsLongestWaitingFirst() throws {
        let (decisions, others) = NeedsCards.cards(try read(sample), now: now, leadName: "Manta")
        XCTAssertEqual(decisions.map(\.key), ["wait:itm_1:4", "question:sq_1"])
        let wait = decisions[0]
        XCTAssertEqual(wait.title, "Hand it to someone else, change it, or drop it?")
        XCTAssertEqual(wait.about, "#12 Listing import")
        XCTAssertEqual(wait.asked, "Asked 1 day ago by Manta")
        XCTAssertEqual(wait.options.map(\.recommended), [false, true])
        XCTAssertTrue(wait.allowOwn)
        let question = decisions[1]
        XCTAssertEqual(question.asked, "Asked 4 minutes ago by Dev")
        XCTAssertEqual(question.about, "on “Reels”")
        XCTAssertEqual(question.options.first, DecisionOption(label: "Turn it on", value: "Turn it on (Recommended)",
                                                             description: "Goes live.", recommended: true))
        XCTAssertFalse(question.form)

        XCTAssertEqual(others.map(\.title), ["Approve creating Scout?", "Docs pass needs your decision", "Choose",
                                             "Ship it · allow it to run npm test?"])
        XCTAssertNil(others[0].open)
        XCTAssertEqual(others[1].open, .projectChat("atlas"))
        XCTAssertEqual(others[2].open, .projectChat(nil))
    }

    func testAnOlderQuestionComesBeforeANewerWait() throws {
        let newer = sample.replacingOccurrences(of: "999913600000", with: "999999999999")
        let (decisions, _) = NeedsCards.cards(try read(newer), now: now, leadName: "Manta")
        XCTAssertEqual(decisions.map(\.key), ["question:sq_1", "wait:itm_1:4"])
    }

    func testAProjectsPageShowsOnlyItsOwn() throws {
        let mine = try read(sample).ofProject("atlas")
        let (decisions, others) = NeedsCards.cards(mine, now: now, leadName: "Manta")
        XCTAssertEqual(decisions.map(\.key), ["question:sq_1"])
        XCTAssertEqual(others.map(\.key), ["change:c1", "review:j1", "permission:p1"])
    }

    func testSettledRowsSayWhatHappensNext() throws {
        let (decisions, _) = NeedsCards.cards(try read(sample), now: now, leadName: "Manta")
        XCTAssertEqual(NeedsCards.answered(decisions[1], shown: "Not yet"),
                       Settled(lead: "Answer sent · “Not yet”.", rest: "Dev gets your answer and carries on."))
        XCTAssertEqual(NeedsCards.dismissed(decisions[0]),
                       Settled(lead: "Dismissed.", rest: "Manta picks the next step without asking this again."))
        XCTAssertEqual(NeedsCards.settled("It was answered on your phone."),
                       Settled(lead: "Already settled", rest: "· it was answered on your phone."))
    }

    func testWhatIsSentForEachKindOfQuestion() throws {
        let (decisions, _) = NeedsCards.cards(try read(sample), now: now, leadName: "Manta")
        let hold = try XCTUnwrap(DecisionReply.of(decisions[0], value: "Drop it", isChoice: true))
        XCTAssertEqual(hold.channel, "agents:item-wait-answer")
        XCTAssertEqual(hold.payload["choice"] as? String, "Drop it")
        XCTAssertEqual(hold.payload["holdSeq"] as? Int, 4)
        XCTAssertNil(hold.payload["via"])
        var spoken = try XCTUnwrap(DecisionReply.of(decisions[1], value: "Yes do it", isChoice: false))
        spoken.spoken = true
        XCTAssertEqual(spoken.channel, "agents:question-answer")
        XCTAssertEqual(spoken.payload["answers"] as? [[String]], [["Yes do it"]])
        XCTAssertEqual(spoken.payload["via"] as? String, "voice")
        XCTAssertNil(spoken.payload["confirmed"])
    }

    func testTheBoxesReplyIsReadAsItIs() throws {
        let question = DecisionReply(target: .question(id: "sq_1"), answers: [["Yes  please"]], isChoice: true)
        XCTAssertEqual(ReplyOutcome.of(["ok": .bool(false), "code": .string("CONFIRM_REQUIRED")], to: question), .needsConfirm)
        XCTAssertEqual(ReplyOutcome.of(["ok": .bool(false), "code": .string("STALE"), "error": .string("Moved on")], to: question),
                       .settled("Moved on"))
        XCTAssertEqual(ReplyOutcome.of(["ok": .bool(false), "error": .string("No.")], to: question), .refused("No."))
        XCTAssertEqual(ReplyOutcome.of(["state": .string("answered"), "answer": .array([.array([.string("Yes please")])])],
                                       to: question), .accepted)
        XCTAssertEqual(ReplyOutcome.of(["state": .string("answered"), "answer": .array([.array([.string("No")])])],
                                       to: question), .settled("It was already answered"))
        XCTAssertEqual(AnswerWords.sendFailed("Box is busy."), "Couldn’t send: Box is busy. Your choice is kept.")
    }

    func testQueuedAnswersSurviveAndArePerBoxAndQuestion() throws {
        let name = "AnswerQueueTests"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: name))
        defaults.removePersistentDomain(forName: name)
        defer { defaults.removePersistentDomain(forName: name) }
        let reply = DecisionReply(target: .question(id: "sq_1"), answers: [["a"]], isChoice: true)
        AnswerQueue(defaults: defaults).add(QueuedAnswer(boxId: "box1", key: "question:sq_1", shown: "a", reply: reply))
        AnswerQueue(defaults: defaults).add(QueuedAnswer(boxId: "box1", key: "question:sq_1", shown: "b", reply: reply))
        AnswerQueue(defaults: defaults).add(QueuedAnswer(boxId: "box2", key: "question:sq_1", shown: "c", reply: reply))
        XCTAssertEqual(AnswerQueue(defaults: defaults).all.map(\.shown), ["b", "c"])
        AnswerQueue(defaults: defaults).remove(boxId: "box1", key: "question:sq_1")
        XCTAssertEqual(AnswerQueue(defaults: defaults).all.map(\.shown), ["c"])
    }
}
