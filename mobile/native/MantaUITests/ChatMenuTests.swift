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

    // MARK: the project's conversation

    func testTheProjectsConversationIsTheSessionTheBoxNamedWithTheShortMenu() async throws {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [ProjectChatStub.self]
        let api = MantaAPIClient(serverURL: URL(string: "https://box.example")!, tokenProvider: { "tok" },
                                 session: URLSession(configuration: config))

        let found = try await TalkConversations.open(TalkTarget(slug: "atlas"), api: api)
        // The window shows another, busier session: the box's answer wins.
        XCTAssertEqual(found, TalkConversation(tmuxSession: "w", windowIndex: 1, sessionId: "ses_thread"))

        let projects = try await api.projects()
        let project = try XCTUnwrap(projects.first)
        XCTAssertTrue(ChatMenu.isOwnConversation(sessionId: found.sessionId, project: project, window: project.windows[0],
                                                 openedAsProjectConversation: true))
    }
}

private final class ProjectChatStub: URLProtocol {
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        let body = request.url?.absoluteString.contains("open-project-chat") == true
            ? #"{"result":{"sessionId":"ses_thread","tmuxSession":"w","windowIndex":1}}"#
            : #"{"result":[{"tmuxSession":"w","defaultCwd":"/atlas","attached":false,"windows":[{"index":1,"name":"c","active":false,"paneCurrentPath":"/atlas","opencodeSessionId":"ses_busy"}]}]}"#
        let response = HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data(body.utf8))
        client?.urlProtocolDidFinishLoading(self)
    }

    override func stopLoading() {}
}
