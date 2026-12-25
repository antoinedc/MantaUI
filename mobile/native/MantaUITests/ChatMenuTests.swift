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

    // MARK: the project's conversation

    private func window(_ index: Int, _ session: String, folder: String) -> MantaWindow {
        MantaWindow(index: index, name: "c", active: false, paneCurrentPath: folder, opencodeSessionId: session, worktreePath: nil)
    }

    /// Opens the project's conversation the way the button does and says whether its menu is the short one.
    private func openProject(_ projects: [MantaProject], boxChat: ChatWindowRef) async throws -> (ChatWindowRef, Bool) {
        let ref = try await ProjectConversation.window(
            slug: "atlas", projects: projects, projectOf: { $0 == "/atlas" ? "atlas" : nil }, boxChat: { boxChat })
        let project = try XCTUnwrap(projects.first { $0.tmuxSession == ref.tmuxSession })
        let opened = try XCTUnwrap(project.windows.first { $0.index == ref.windowIndex })
        let session = try XCTUnwrap(opened.opencodeSessionId)
        let short = ChatMenu.isOwnConversation(sessionId: session, project: project, window: opened,
                                               openedAsProjectConversation: true)
        return (ref, short)
    }

    func testTheDesignatedThreadOpensEvenWhenAnotherChatIsMoreActive() async throws {
        var project = MantaProject(tmuxSession: "w", defaultCwd: "/atlas", windows: [
            window(0, "ses_thread", folder: "/atlas"), window(1, "ses_busy", folder: "/atlas"),
        ], attached: false)
        project.conversation = MantaWorkspaceConversation(sessionId: "ses_thread", kind: "project")
        let (ref, short) = try await openProject([project], boxChat: ChatWindowRef(tmuxSession: "w", windowIndex: 1))
        XCTAssertEqual(ref, ChatWindowRef(tmuxSession: "w", windowIndex: 0))
        XCTAssertTrue(short)
        // Reached from anywhere else, the thread is still recognised.
        XCTAssertTrue(ChatMenu.isOwnConversation(sessionId: "ses_thread", project: project, window: project.windows[0]))
    }

    func testWithNoDesignatedThreadTheBoxsChatOpensWithTheShortMenu() async throws {
        var project = MantaProject(tmuxSession: "w", defaultCwd: "/atlas", windows: [
            window(0, "ses_newest", folder: "/atlas"), window(1, "ses_led", folder: "/atlas"),
        ], attached: false)
        project.conversation = MantaWorkspaceConversation(sessionId: "ses_newest", kind: "workspace")
        let (ref, short) = try await openProject([project], boxChat: ChatWindowRef(tmuxSession: "w", windowIndex: 1))
        XCTAssertEqual(ref, ChatWindowRef(tmuxSession: "w", windowIndex: 1))
        XCTAssertTrue(short)
    }
}
