import XCTest
@testable import MantaUI

/// The chat header menu: what each kind of conversation offers, and in what order.
final class ChatMenuTests: XCTestCase {

    func testOrdinaryChatHasTheThreeGroupsInOrder() {
        XCTAssertEqual(ChatMenu.groups(ownConversation: false, readOnlyJob: false, canDelete: true, scheduleCount: 0, webhookCount: 0), [
            [.fork, .compact, .clear, .delete],
            [.schedules, .secrets, .webhooks],
            [.trust, .handoffMode],
        ])
    }

    /// The desktop's rule for Manta's and a project's conversation.
    func testOwnConversationOffersSummarizeThenWhatExists() {
        XCTAssertEqual(ChatMenu.groups(ownConversation: true, readOnlyJob: false, canDelete: true, scheduleCount: 0, webhookCount: 0),
                       [[.summarize]])
        XCTAssertEqual(ChatMenu.groups(ownConversation: true, readOnlyJob: false, canDelete: true, scheduleCount: 2, webhookCount: 0),
                       [[.summarize], [.schedules]])
        XCTAssertEqual(ChatMenu.groups(ownConversation: true, readOnlyJob: false, canDelete: true, scheduleCount: 0, webhookCount: 1),
                       [[.summarize], [.webhooks]])
    }

    /// A count the box couldn't give is not "none": the row stays, so nothing that exists is hidden.
    func testOwnConversationKeepsARowItsCountIsUnknownFor() {
        XCTAssertEqual(ChatMenu.groups(ownConversation: true, readOnlyJob: false, canDelete: true, scheduleCount: nil, webhookCount: nil),
                       [[.summarize], [.schedules, .webhooks]])
    }

    func testAChatThatCannotBeDeletedOffersNoDelete() {
        XCTAssertEqual(ChatMenu.groups(ownConversation: false, readOnlyJob: false, canDelete: false, scheduleCount: 0, webhookCount: 0).first,
                       [.fork, .compact, .clear])
    }

    func testReadOnlyJobKeepsItsRows() {
        XCTAssertEqual(ChatMenu.groups(ownConversation: false, readOnlyJob: true, canDelete: true, scheduleCount: 0, webhookCount: 0),
                       [[.schedules, .secrets, .webhooks], [.handoffMode]])
    }

    func testOwnConversationComesFromTheBoxsProjectsPayload() throws {
        let project = try JSONDecoder().decode(MantaProject.self, from: Data(#"""
        { "tmuxSession": "atlas", "defaultCwd": "/w", "windows": [], "attached": false,
          "conversation": { "sessionId": "ses_p", "kind": "project" } }
        """#.utf8))
        XCTAssertEqual(project.conversation?.sessionId, "ses_p")
        XCTAssertEqual(project.conversation?.kind, "project")
    }

    func testPreviousSessionsAreNotListedWhenTheBoxThreadsThem() {
        let lineage: [(sessionId: String, links: HandoffLinks?)] = [("ses_b", HandoffLinks(replaces: "ses_a"))]
        let entries = HandoffPrevious.entries(lineage: lineage)
        XCTAssertFalse(entries.isEmpty)
        XCTAssertEqual(HandoffPrevious.listed(entries, threaded: false), entries)
        XCTAssertTrue(HandoffPrevious.listed(entries, threaded: true).isEmpty)
    }
}
