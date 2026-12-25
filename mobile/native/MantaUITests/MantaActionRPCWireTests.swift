import XCTest
@testable import MantaUI

// ===========================================================================
// S3 — action-RPC wire-shape guard (BET-595 review).
//
// The server dispatches every /rpc channel as `fn(...args)`, so each of these
// action channels must send its payload as a SINGLE element (`args: [dict]`),
// NOT `args: [[dict]]`. The latter makes `args[0]` an array and the handler
// reads `undefined`. This test drives the actual client methods through a
// captured transport and asserts the wire shape, so a re-wrap cannot regress
// silently the way the double-wrap did.
// ===========================================================================

final class MantaActionRPCWireTests: XCTestCase {

    override func setUp() {
        super.setUp()
        CapturingURLProtocol.cache = []
        CapturingURLProtocol.result = #"{"result": null}"#
        CapturingURLProtocol.statusCode = 200
    }

    private func makeClient() -> MantaAPIClient {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [CapturingURLProtocol.self]
        return MantaAPIClient(
            serverURL: URL(string: "https://box.example")!,
            tokenProvider: { "tok" },
            session: URLSession(configuration: config)
        )
    }

    /// Assert the most recent request has `args` = exactly one payload object.
    private func assertSingleWrapped(_ file: StaticString = #filePath, line: UInt = #line) {
        guard let request = CapturingURLProtocol.cache.last else {
            XCTFail("no request captured", file: file, line: line)
            return
        }
        let json = CapturingURLProtocol.bodyJSON(request)
        let args = json?["args"] as? [Any]
        XCTAssertEqual(args?.count, 1, "args must contain exactly one payload", file: file, line: line)
        // The single payload must be an OBJECT (payload), never a nested array.
        XCTAssertFalse(args?.first is [Any], "args[0] must be the payload object, not an array", file: file, line: line)
        XCTAssertNotNil(args?.first as? [String: Any], "args[0] must be a JSON object", file: file, line: line)
    }

    func testNewSessionSingleWraps() async throws {
        let client = makeClient()
        // These tests only assert the REQUEST shape, so they need a reply the
        // method can return, and it must be the shape the box actually sends —
        // the `{sessionId, windowIndex, projects}` object, not the legacy
        // bare `Project[]`.
        CapturingURLProtocol.result = #"{"result": {"sessionId": null, "windowIndex": 0, "projects": []}}"#
        try await client.newSession(NewSessionInput(name: "p", cwd: "/d", windowName: "w", createDir: true, chatMode: true))
        assertSingleWrapped()
        XCTAssertEqual(CapturingURLProtocol.cache.last?.url?.path, "/rpc/tmux:new-session")
    }

    func testASpokenPromptAndAnswerCarryTheirMarks() async throws {
        let client = makeClient()
        func payload() -> [String: Any]? {
            (CapturingURLProtocol.bodyJSON(CapturingURLProtocol.cache.last!)?["args"] as? [Any])?.first as? [String: Any]
        }
        try await client.sendPrompt(SendPromptInput(sessionId: "s", text: "t",
                                                    spoken: .init(noteId: "n", recordedAt: 5)))
        XCTAssertEqual((payload()?["spoken"] as? [String: Any])?["recordedAt"] as? Int, 5)

        CapturingURLProtocol.result = #"{"result": {"ok": false, "code": "CONFIRM_REQUIRED"}}"#
        let sent = try await client.answerTaskQuestion(id: "q", answers: [["Yes"]], spoken: true, confirmed: false)
        XCTAssertFalse(sent)
        XCTAssertEqual(payload()?["via"] as? String, "voice")
        XCTAssertNil(payload()?["confirmed"])
    }

    func testClearMantaChatUsesMantasChannel() async throws {
        let client = makeClient()
        CapturingURLProtocol.result = #"{"result": {"sessionId": "ses_new", "windowIndex": 0}}"#
        let newId = try await client.clearMantaChat(fromSessionId: "ses_old")
        XCTAssertEqual(newId, "ses_new")
        assertSingleWrapped()
        let request = CapturingURLProtocol.cache.last!
        XCTAssertEqual(request.url?.path, "/rpc/agents:clear-chat")
        let payload = (CapturingURLProtocol.bodyJSON(request)?["args"] as? [Any])?.first as? [String: String]
        XCTAssertEqual(payload, ["slug": "manta", "fromSessionId": "ses_old"])
    }

    func testNewWindowSingleWraps() async throws {
        let client = makeClient()
        CapturingURLProtocol.result = #"{"result": {"sessionId": null, "windowIndex": 0, "projects": []}}"#
        try await client.newWindow(NewWindowInput(sessionName: "p", windowName: "w", cwd: nil, chatMode: true))
        assertSingleWrapped()
        XCTAssertEqual(CapturingURLProtocol.cache.last?.url?.path, "/rpc/tmux:new-window")
    }

    // MARK: - create-channel reply decode (BET-1259)

    /// The box's `tmux:new-session` reply is `{sessionId, windowIndex,
    /// projects}` (since 2026-08-06). `newSession` must decode that object and
    /// return its `projects` array without throwing.
    func testNewSessionDecodesObjectReply() async throws {
        let client = makeClient()
        CapturingURLProtocol.result = #"{"result": {"sessionId": "ses_1", "windowIndex": 2, "projects": []}}"#
        let projects = try await client.newSession(NewSessionInput(name: "p", cwd: "/d", windowName: "w", createDir: true, chatMode: true))
        XCTAssertTrue(projects.isEmpty)
    }

    /// A box that predates 2026-08-06 answers with a bare `Project[]`.
    /// `newSession` must decode that legacy shape and return it without
    /// throwing — this is the regression that used to surface as a
    /// `DecodingError.typeMismatch`.
    func testNewSessionDecodesLegacyArrayReply() async throws {
        let client = makeClient()
        CapturingURLProtocol.result = #"{"result": []}"#
        let projects = try await client.newSession(NewSessionInput(name: "p", cwd: "/d", windowName: "w", createDir: true, chatMode: true))
        XCTAssertTrue(projects.isEmpty)
    }

    // WS11 D6: the close flow is the box's — one object per call, and only the options that apply are sent.
    func testSessionsCloseSingleWraps() async throws {
        let client = makeClient()
        CapturingURLProtocol.result = #"{"result": {"ok": true}}"#
        _ = try await client.sessionsClose(project: "p", windowIndex: 2, dirtyWorktree: "keep", deleteConversation: true)
        assertSingleWrapped()
        XCTAssertEqual(CapturingURLProtocol.cache.last?.url?.path, "/rpc/sessions:close")
    }

    func testRenameWindowSingleWraps() async throws {
        let client = makeClient()
        try await client.renameWindow(session: "p", index: 2, newName: "n")
        assertSingleWrapped()
        XCTAssertEqual(CapturingURLProtocol.cache.last?.url?.path, "/rpc/tmux:rename-window")
    }

    func testSelectWindowSingleWraps() async throws {
        let client = makeClient()
        try await client.selectWindow(session: "p", index: 2)
        assertSingleWrapped()
        XCTAssertEqual(CapturingURLProtocol.cache.last?.url?.path, "/rpc/tmux:select-window")
    }

    func testForkSessionSingleWraps() async throws {
        let client = makeClient()
        try await client.forkSession(sessionId: "s", sessionName: "p", windowName: "w")
        assertSingleWrapped()
        XCTAssertEqual(CapturingURLProtocol.cache.last?.url?.path, "/rpc/opencode:fork-session")
    }

    // MARK: - request-shape (payload keys present)

    func testNewSessionCarriesCreateFields() async throws {
        let client = makeClient()
        CapturingURLProtocol.result = #"{"result": []}"#
        try await client.newSession(NewSessionInput(name: "proj", cwd: "~/x", windowName: "w", createDir: true, chatMode: false))
        let payload = CapturingURLProtocol.lastPayload()
        XCTAssertEqual(payload?["name"] as? String, "proj")
        XCTAssertEqual(payload?["cwd"] as? String, "~/x")
        XCTAssertEqual(payload?["windowName"] as? String, "w")
        XCTAssertNotNil(payload?["createDir"])
        XCTAssertNotNil(payload?["chatMode"])
    }

    // MARK: - background-job approval keeps each rule's action (WS02 review)

    /// The box reads a rule with no `action:"deny"` as an ALLOW, so an edited list that
    /// dropped `action` would turn a deny rule into an allow on approval from the phone.
    func testDelegateApproveSendsEachRulesAction() async throws {
        CapturingURLProtocol.result = #"{"result": {"ok": true}}"#
        let client = makeClient()
        _ = try await client.delegateApprove(id: "a1", tools: [
            ChatCardApprovalTool(permission: "bash", pattern: "rm *", action: "deny"),
            ChatCardApprovalTool(permission: "bash", pattern: "ls"),
        ])
        assertSingleWrapped()
        XCTAssertEqual(CapturingURLProtocol.cache.last?.url?.path, "/rpc/delegate:approve")
        let payload = CapturingURLProtocol.lastPayload()
        XCTAssertEqual(payload?["id"] as? String, "a1")
        let tools = payload?["tools"] as? [[String: Any]]
        XCTAssertEqual(tools?.count, 2)
        XCTAssertEqual(tools?[0]["permission"] as? String, "bash")
        XCTAssertEqual(tools?[0]["pattern"] as? String, "rm *")
        XCTAssertEqual(tools?[0]["action"] as? String, "deny")
        XCTAssertNil(tools?[1]["action"], "a rule without an action stays without one")
    }

    // MARK: - transcript window (mobile session-load perf)

    /// `opencode:messages` is dispatched as `fn(sessionId, opts)`, so the
    /// window options MUST be a SECOND arg — not merged into the first, and not
    /// wrapped in an array. Getting this wrong is silent: the server reads
    /// `opts` as undefined and quietly serves the whole history again.
    func testMessagesSendsWindowOptionsAsASecondArg() async throws {
        CapturingURLProtocol.result = #"{"result": []}"#
        let client = makeClient()
        _ = try await client.messages(sessionId: "ses_1", limit: 30, slim: true)
        let args = CapturingURLProtocol.bodyJSON(CapturingURLProtocol.cache.last!)?["args"] as? [Any]
        XCTAssertEqual(CapturingURLProtocol.cache.last?.url?.path, "/rpc/opencode:messages")
        XCTAssertEqual(args?.count, 2)
        XCTAssertEqual(args?.first as? String, "ses_1")
        let opts = args?.last as? [String: Any]
        XCTAssertEqual(opts?["limit"] as? Int, 30)
        XCTAssertEqual(opts?["slim"] as? Bool, true)
    }

    /// The un-windowed call must stay a ONE-arg request — that is the shape the
    /// server treats as "the whole history, verbatim".
    func testMessagesWithoutOptionsSendsOnlyTheSessionId() async throws {
        CapturingURLProtocol.result = #"{"result": []}"#
        let client = makeClient()
        _ = try await client.messages(sessionId: "ses_1")
        let args = CapturingURLProtocol.bodyJSON(CapturingURLProtocol.cache.last!)?["args"] as? [Any]
        XCTAssertEqual(args?.count, 1)
        XCTAssertEqual(args?.first as? String, "ses_1")
    }
    // MARK: - scheduled tasks & secrets edit (BET-744)

    /// `schedule:delete` is dispatched as `fn(id)` — `args[0]` must be the job
    /// `ScheduledJob.id` as a bare string (not an array/object).
    func testScheduleDeleteSendsTheJobIdAsArg0() async throws {
        let client = makeClient()
        try await client.deleteSchedule(id: "a1b2c3d4")
        XCTAssertEqual(CapturingURLProtocol.cache.last?.url?.path, "/rpc/schedule:delete")
        let args = CapturingURLProtocol.bodyJSON(CapturingURLProtocol.cache.last!)?["args"] as? [Any]
        XCTAssertEqual(args?.count, 1)
        XCTAssertEqual(args?.first as? String, "a1b2c3d4")
    }

    /// `secrets:delete` is dispatched as `fn(id)` — `args[0]` is the
    /// `SecretMeta.id` store id as a bare string.
    func testSecretDeleteSendsTheSecretIdAsArg0() async throws {
        let client = makeClient()
        try await client.deleteSecret(id: "ab12cd34")
        XCTAssertEqual(CapturingURLProtocol.cache.last?.url?.path, "/rpc/secrets:delete")
        let args = CapturingURLProtocol.bodyJSON(CapturingURLProtocol.cache.last!)?["args"] as? [Any]
        XCTAssertEqual(args?.count, 1)
        XCTAssertEqual(args?.first as? String, "ab12cd34")
    }

    /// `secrets:set` serialises `{key, value, scope, sessionID, hint}` into
    /// `args[0]` — the box's `{...i}` merge shape (src/server/rpc.mjs).
    func testSecretSetSerializesKeyValueScopeSessionIDAndHint() async throws {
        let client = makeClient()
        CapturingURLProtocol.result = #"{"result": {"ok": true, "meta": {"id": "x", "key": "GITHUB_PAT", "scope": "session", "sessionID": "ses_1", "project": null, "hint": "access", "hasValue": true}}}"#
        _ = try await client.setSecret(SecretInput(key: "GITHUB_PAT", value: "secret", scope: "session", sessionID: "ses_1", hint: "access"))
        XCTAssertEqual(CapturingURLProtocol.cache.last?.url?.path, "/rpc/secrets:set")
        let payload = CapturingURLProtocol.lastPayload()
        XCTAssertEqual(payload?["key"] as? String, "GITHUB_PAT")
        XCTAssertEqual(payload?["value"] as? String, "secret")
        XCTAssertEqual(payload?["scope"] as? String, "session")
        XCTAssertEqual(payload?["sessionID"] as? String, "ses_1")
        XCTAssertEqual(payload?["hint"] as? String, "access")
    }

    /// `secrets:set` decodes `{ok, error}` — the failure reply, surfacing the
    /// box's error message (e.g. "value is required").
    func testSecretSetDecodesErrorString() async throws {
        let client = makeClient()
        CapturingURLProtocol.result = #"{"result": {"ok": false, "error": "value is required"}}"#
        let result = try await client.setSecret(SecretInput(key: "K", value: ""))
        XCTAssertFalse(result.ok)
        XCTAssertEqual(result.error, "value is required")
        XCTAssertNil(result.meta)
    }

    /// `secrets:set` decodes `{ok, meta}` — the success reply carries the
    /// value-stripped metadata, never a value.
    func testSecretSetDecodesOkAndMeta() async throws {
        let client = makeClient()
        CapturingURLProtocol.result = #"{"result": {"ok": true, "meta": {"id": "x", "key": "K", "scope": "shared", "sessionID": null, "project": null, "hint": "", "hasValue": true, "createdAt": 1750000000000, "updatedAt": 1750000000000}}}"#
        let result = try await client.setSecret(SecretInput(key: "K", value: "v", scope: "shared"))
        XCTAssertTrue(result.ok)
        XCTAssertEqual(result.meta?.key, "K")
        XCTAssertEqual(result.meta?.scope, "shared")
        XCTAssertNil(result.error)
    }

    // MARK: - @-file typeahead (BET-749 gap #10)

    /// `opencode:find-files` is dispatched as `fn({query, directory})` — a
    /// SINGLE payload object carrying both keys — and decodes the box's bare
    /// `[String]` path list.
    func testFindFilesSendsQueryAndDirectoryAndDecodesStrings() async throws {
        let client = makeClient()
        CapturingURLProtocol.result = #"{"result": ["src/foo.swift", "src/bar.swift"]}"#
        let results = try await client.findFiles(query: "foo", directory: "/home/user/project")
        XCTAssertEqual(CapturingURLProtocol.cache.last?.url?.path, "/rpc/opencode:find-files")
        let payload = CapturingURLProtocol.lastPayload()
        XCTAssertEqual(payload?["query"] as? String, "foo")
        XCTAssertEqual(payload?["directory"] as? String, "/home/user/project")
        XCTAssertEqual(results, ["src/foo.swift", "src/bar.swift"])
    }

    /// A nil directory omits the key entirely — the box then returns a
    /// browse-style listing rather than searching a specific cwd.
    func testFindFilesOmitsDirectoryWhenNil() async throws {
        let client = makeClient()
        CapturingURLProtocol.result = #"{"result": []}"#
        let results = try await client.findFiles(query: "foo")
        XCTAssertEqual(CapturingURLProtocol.cache.last?.url?.path, "/rpc/opencode:find-files")
        let payload = CapturingURLProtocol.lastPayload()
        XCTAssertEqual(payload?["query"] as? String, "foo")
        XCTAssertNil(payload?["directory"])
        XCTAssertEqual(results, [])
    }

    /// A `Mention` built from a file name + range serializes onto
    /// `opencode:prompt` args UNCHANGED through the existing send path —
    /// `name` and `source.value/start/end` all land in `args[0].mentions[i]`.
    func testSendPromptSerializesMentionUnchanged() async throws {
        let client = makeClient()
        let mention = SendPromptInput.Mention(
            name: "src/foo.swift",
            source: SendPromptInput.MentionSource(value: "@src/foo.swift", start: 4, end: 18)
        )
        _ = try await client.sendPrompt(SendPromptInput(
            sessionId: "ses_1",
            text: "see @src/foo.swift",
            mentions: [mention]
        ))
        XCTAssertEqual(CapturingURLProtocol.cache.last?.url?.path, "/rpc/opencode:prompt")
        let args = CapturingURLProtocol.bodyJSON(CapturingURLProtocol.cache.last!)?["args"] as? [Any]
        let payload = args?.first as? [String: Any]
        let mentions = payload?["mentions"] as? [[String: Any]]
        let m = mentions?.first
        XCTAssertEqual(m?["name"] as? String, "src/foo.swift")
        let source = m?["source"] as? [String: Any]
        XCTAssertEqual(source?["value"] as? String, "@src/foo.swift")
        XCTAssertEqual(source?["start"] as? Int, 4)
        XCTAssertEqual(source?["end"] as? Int, 18)
    }

    /// A plan-mode prompt carries `agent` onto `opencode:prompt` args (BET-952),
    /// structurally identical to how `model`/`variant` travel — and omits the
    /// key entirely when unset, so a build-mode prompt is byte-identical.
    func testSendPromptCarriesAgentWhenSetAndOmitsWhenNil() async throws {
        let client = makeClient()
        _ = try await client.sendPrompt(SendPromptInput(
            sessionId: "ses_1",
            text: "plan this",
            agent: "plan"
        ))
        XCTAssertEqual(CapturingURLProtocol.cache.last?.url?.path, "/rpc/opencode:prompt")
        var args = CapturingURLProtocol.bodyJSON(CapturingURLProtocol.cache.last!)?["args"] as? [Any]
        var payload = args?.first as? [String: Any]
        XCTAssertEqual(payload?["agent"] as? String, "plan")

        _ = try await client.sendPrompt(SendPromptInput(
            sessionId: "ses_1",
            text: "build this"
        ))
        args = CapturingURLProtocol.bodyJSON(CapturingURLProtocol.cache.last!)?["args"] as? [Any]
        payload = args?.first as? [String: Any]
        XCTAssertNil(payload?["agent"])
    }

    // MARK: - artifacts / agent-file outbox (BET-750)

    /// `outbox:list` is dispatched as `fn(sessionId)` — scoped to the session —
    /// and decodes the box's `[OutboxFile]` rows.
    func testListOutboxSendsSessionIdAndDecodesFiles() async throws {
        let client = makeClient()
        CapturingURLProtocol.result = #"{"result": [{"path": "/home/dev/.manta-outbox/ses_1/report.pdf", "name": "report.pdf", "size": 1234, "sessionID": "ses_1", "mtime": 1750000000000, "expiresAt": 1750604800000}]}"#
        let files = try await client.listOutbox(sessionId: "ses_1")
        XCTAssertEqual(CapturingURLProtocol.cache.last?.url?.path, "/rpc/outbox:list")
        let args = CapturingURLProtocol.bodyJSON(CapturingURLProtocol.cache.last!)?["args"] as? [Any]
        XCTAssertEqual(args?.count, 1)
        XCTAssertEqual(args?.first as? String, "ses_1")
        let file = try XCTUnwrap(files.first)
        XCTAssertEqual(file.path, "/home/dev/.manta-outbox/ses_1/report.pdf")
        XCTAssertEqual(file.name, "report.pdf")
        XCTAssertEqual(file.size, 1234)
        XCTAssertEqual(file.sessionID, "ses_1")
        XCTAssertEqual(file.mtime, 1750000000000)
        XCTAssertEqual(file.expiresAt, 1750604800000)
    }

    /// `outbox:list` with a nil sessionId sends no args — the box then lists
    /// every artifact across sessions.
    func testListOutboxOmitsSessionIdWhenNil() async throws {
        let client = makeClient()
        CapturingURLProtocol.result = #"{"result": []}"#
        let files = try await client.listOutbox()
        XCTAssertEqual(CapturingURLProtocol.cache.last?.url?.path, "/rpc/outbox:list")
        let args = CapturingURLProtocol.bodyJSON(CapturingURLProtocol.cache.last!)?["args"] as? [Any]
        XCTAssertEqual(args?.count, 0)
        XCTAssertTrue(files.isEmpty)
    }

    /// `downloadOutboxFile` GETs `/api/download?path=<abs>` with a bearer token
    /// and returns the file bytes on 200.
    func testDownloadOutboxFileReturnsBytesOn200() async throws {
        let client = makeClient()
        CapturingURLProtocol.result = #"PDFBYTES"#
        let data = try await client.downloadOutboxFile(path: "/home/dev/.manta-outbox/ses_1/report.pdf")
        XCTAssertEqual(CapturingURLProtocol.cache.last?.url?.path, "/api/download")
        // Assert the `path` query item carries the absolute box path, decoding
        // the percent-encoding rather than pinning a specific escape form.
        let components = try XCTUnwrap(URLComponents(url: try XCTUnwrap(CapturingURLProtocol.cache.last?.url), resolvingAgainstBaseURL: false))
        let pathValue = components.queryItems?.first { $0.name == "path" }?.value
        XCTAssertEqual(pathValue, "/home/dev/.manta-outbox/ses_1/report.pdf")
        XCTAssertEqual(CapturingURLProtocol.cache.last?.value(forHTTPHeaderField: "Authorization"), "Bearer tok")
        XCTAssertEqual(data, Data("PDFBYTES".utf8))
    }

    /// A `403 "path outside outbox"` must throw — never surface as empty bytes.
    func testDownloadOutboxFileThrowsOn403() async throws {
        let client = makeClient()
        CapturingURLProtocol.statusCode = 403
        CapturingURLProtocol.result = #"{"error": "path outside outbox"}"#
        do {
            _ = try await client.downloadOutboxFile(path: "/etc/passwd")
            XCTFail("expected a throw for a path outside the outbox")
        } catch let error as MantaError {
            guard case .server(let message) = error else {
                return XCTFail("expected MantaError.server, got \(error)")
            }
            XCTAssertEqual(message, "path outside outbox")
        }
    }

    /// A `404` for a missing file must throw rather than return empty `Data`.
    func testDownloadOutboxFileThrowsOn404() async throws {
        let client = makeClient()
        CapturingURLProtocol.statusCode = 404
        CapturingURLProtocol.result = #"{"error": "not found"}"#
        do {
            _ = try await client.downloadOutboxFile(path: "/home/dev/.manta-outbox/ses_1/gone.txt")
            XCTFail("expected a throw for a missing file")
        } catch let error as MantaError {
            guard case .server(let message) = error else {
                return XCTFail("expected MantaError.server, got \(error)")
            }
            XCTAssertEqual(message, "not found")
        }
    }

    // MARK: - model prefs (BET-1282)

    /// `model-prefs:set` upsert: `args` is a SINGLE payload object carrying
    /// `sessionId` + the `{providerID, modelID, variant}` selection — never
    /// `args: [[dict]]`.
    func testModelPrefsSetSingleWrapsAndCarriesSelection() async throws {
        let client = makeClient()
        CapturingURLProtocol.result = #"{"result": null}"#
        let sel = ModelPrefsSelection(providerID: "anthropic", modelID: "claude-sonnet-4-6", variant: "high")
        try await client.modelPrefsSet(sessionId: "ses_1", selection: sel, recents: nil)
        XCTAssertEqual(CapturingURLProtocol.cache.last?.url?.path, "/rpc/model-prefs:set")
        assertSingleWrapped()
        let payload = CapturingURLProtocol.lastPayload()
        XCTAssertEqual(payload?["sessionId"] as? String, "ses_1")
        let selection = payload?["selection"] as? [String: Any]
        XCTAssertEqual(selection?["providerID"] as? String, "anthropic")
        XCTAssertEqual(selection?["modelID"] as? String, "claude-sonnet-4-6")
        XCTAssertEqual(selection?["variant"] as? String, "high")
    }

    /// Clearing a session's selection must send an EXPLICIT JSON `null`, not
    /// omit the key — the box's `{...i}` merge skips an absent `selection`, so
    /// omitting it would turn a delete into a recents-only no-op.
    func testModelPrefsSetSendsNullSelectionToDelete() async throws {
        let client = makeClient()
        CapturingURLProtocol.result = #"{"result": null}"#
        try await client.modelPrefsSet(sessionId: "ses_1", selection: nil, recents: nil)
        XCTAssertEqual(CapturingURLProtocol.cache.last?.url?.path, "/rpc/model-prefs:set")
        let payload = CapturingURLProtocol.lastPayload()
        XCTAssertTrue(payload?["selection"] is NSNull, "selection must be JSON null to delete the session")
        XCTAssertEqual(payload?["sessionId"] as? String, "ses_1")
    }

    /// `model-prefs:set` recents: a `recents` array arrives as `{providerID,
    /// modelID, variant?, fast}` — the `ModelChoice` wire shape, which the
    /// box stores verbatim (BET-1279). A recents-only call omits `sessionId`.
    func testModelPrefsSetCarriesRecents() async throws {
        let client = makeClient()
        CapturingURLProtocol.result = #"{"result": null}"#
        let choice = ModelChoice(providerID: "anthropic", modelID: "opus", variant: "high", fast: false)
        try await client.modelPrefsSet(sessionId: nil, selection: nil, recents: [choice])
        XCTAssertEqual(CapturingURLProtocol.cache.last?.url?.path, "/rpc/model-prefs:set")
        let payload = CapturingURLProtocol.lastPayload()
        XCTAssertNil(payload?["sessionId"])
        XCTAssertNil(payload?["selection"])
        let recents = payload?["recents"] as? [[String: Any]]
        let first = recents?.first
        XCTAssertEqual(first?["providerID"] as? String, "anthropic")
        XCTAssertEqual(first?["modelID"] as? String, "opus")
        XCTAssertEqual(first?["variant"] as? String, "high")
        XCTAssertEqual(first?["fast"] as? Bool, false)
    }

    /// `model-prefs:seed` — the one-shot migration write, `args` a single
    /// object carrying `sessions` (keyed by session id) + `recents`.
    func testModelPrefsSeedSendsSessionsAndRecents() async throws {
        let client = makeClient()
        CapturingURLProtocol.result = #"{"result": null}"#
        let sel = ModelPrefsSelection(providerID: "anthropic", modelID: "opus", variant: nil)
        let choice = ModelChoice(providerID: "anthropic", modelID: "opus", variant: nil, fast: false)
        try await client.modelPrefsSeed(sessions: ["ses_1": sel], recents: [choice])
        XCTAssertEqual(CapturingURLProtocol.cache.last?.url?.path, "/rpc/model-prefs:seed")
        assertSingleWrapped()
        let payload = CapturingURLProtocol.lastPayload()
        let sessions = payload?["sessions"] as? [String: Any]
        let session1 = sessions?["ses_1"] as? [String: Any]
        XCTAssertEqual(session1?["providerID"] as? String, "anthropic")
        XCTAssertEqual(session1?["modelID"] as? String, "opus")
        XCTAssertNil(session1?["variant"])
        XCTAssertNotNil(payload?["recents"])
    }

    /// `model-prefs:get` decodes the box's `{ sessions, recents }` reply — a
    /// session record carries `updatedAt` (ignored here) and a recent carries
    /// `fast`. The presence of unknown keys must not fail the decode.
    func testModelPrefsGetDecodesState() async throws {
        let client = makeClient()
        CapturingURLProtocol.result = #"{"result": {"sessions": {"ses_1": {"providerID": "anthropic", "modelID": "opus", "variant": "high", "updatedAt": 1750000000000}}, "recents": [{"providerID": "anthropic", "modelID": "sonnet", "variant": null, "fast": false}]}}"#
        let state = try await client.modelPrefsGet()
        XCTAssertEqual(state?.sessions["ses_1"]?.providerID, "anthropic")
        XCTAssertEqual(state?.sessions["ses_1"]?.modelID, "opus")
        XCTAssertEqual(state?.sessions["ses_1"]?.variant, "high")
        XCTAssertEqual(state?.recents.count, 1)
        XCTAssertEqual(state?.recents.first?.modelID, "sonnet")
        XCTAssertEqual(state?.recents.first?.fast, false)
    }

    // MARK: - Accounts / seats (multi-account phase 3)

    private let providerReply = #"{"result": {"provider":"claude","mode":"auto","activeSeatId":"s1","routingActive":true,"accounts":[{"id":"a","label":"Work","seats":[{"id":"s1","label":"Seat 1"}]}]}}"#

    /// `accounts:list` takes the contract's `{}` as its single argument and
    /// decodes `{ providers }`.
    func testAccountsListSendsAnEmptyObjectAndDecodes() async throws {
        let client = makeClient()
        CapturingURLProtocol.result = #"{"result": {"providers": [{"provider":"claude","mode":"manual","accounts":[]}]}}"#
        let providers = try await client.accountsList()
        XCTAssertEqual(CapturingURLProtocol.cache.last?.url?.path, "/rpc/accounts:list")
        assertSingleWrapped()
        XCTAssertEqual(providers.map(\.provider), ["claude"])
    }

    func testAccountsListAbsentResultIsNoProviders() async throws {
        let client = makeClient()
        CapturingURLProtocol.result = #"{"result": null}"#
        let providers = try await client.accountsList()
        XCTAssertEqual(providers, [])
    }

    func testAccountsSessionSeatSingleWrapsAndNullMeansNoAssignment() async throws {
        let client = makeClient()
        CapturingURLProtocol.result = #"{"result": null}"#
        let none = try await client.accountsSessionSeat(sessionId: "ses_1")
        XCTAssertNil(none)
        XCTAssertEqual(CapturingURLProtocol.cache.last?.url?.path, "/rpc/accounts:session-seat")
        assertSingleWrapped()
        XCTAssertEqual(CapturingURLProtocol.lastPayload()?["sessionId"] as? String, "ses_1")

        CapturingURLProtocol.result = #"{"result": {"provider":"claude","seatId":"s1","seatLabel":"Seat 1","accountLabel":"Work"}}"#
        let seat = try await client.accountsSessionSeat(sessionId: "ses_1")
        XCTAssertEqual(seat?.seatId, "s1")
        XCTAssertEqual(seat?.accountLabel, "Work")
    }

    func testAccountsSetModeCarriesProviderAndModeAndReturnsTheProvider() async throws {
        let client = makeClient()
        CapturingURLProtocol.result = providerReply
        let updated = try await client.accountsSetMode(provider: "claude", mode: .auto)
        XCTAssertEqual(CapturingURLProtocol.cache.last?.url?.path, "/rpc/accounts:set-mode")
        assertSingleWrapped()
        let payload = CapturingURLProtocol.lastPayload()
        XCTAssertEqual(payload?["provider"] as? String, "claude")
        XCTAssertEqual(payload?["mode"] as? String, "auto")
        XCTAssertEqual(updated.mode, .auto)
        XCTAssertEqual(updated.accounts.first?.seats.first?.id, "s1")
    }

    func testAccountsSetActiveRenameRemoveCarryTheirFields() async throws {
        let client = makeClient()
        CapturingURLProtocol.result = providerReply

        _ = try await client.accountsSetActive(provider: "claude", seatId: "s2")
        XCTAssertEqual(CapturingURLProtocol.cache.last?.url?.path, "/rpc/accounts:set-active")
        assertSingleWrapped()
        XCTAssertEqual(CapturingURLProtocol.lastPayload()?["seatId"] as? String, "s2")

        _ = try await client.accountsRename(provider: "claude", kind: "seat", id: "s2", label: "Home")
        XCTAssertEqual(CapturingURLProtocol.cache.last?.url?.path, "/rpc/accounts:rename")
        assertSingleWrapped()
        let rename = CapturingURLProtocol.lastPayload()
        XCTAssertEqual(rename?["kind"] as? String, "seat")
        XCTAssertEqual(rename?["id"] as? String, "s2")
        XCTAssertEqual(rename?["label"] as? String, "Home")

        _ = try await client.accountsRemoveSeat(provider: "claude", seatId: "s2")
        XCTAssertEqual(CapturingURLProtocol.cache.last?.url?.path, "/rpc/accounts:remove-seat")
        assertSingleWrapped()
        XCTAssertEqual(CapturingURLProtocol.lastPayload()?["seatId"] as? String, "s2")
    }

    /// The contract's `{error: "last-seat"}` refusal must THROW, whichever way
    /// it reaches the client — as the rpc envelope's `error`, or as the result
    /// body. A refusal read as a success would tell the user the seat was gone.
    func testAccountsRefusalThrowsFromEitherEnvelopeShape() async {
        let client = makeClient()
        for reply in [#"{"error": "last-seat"}"#, #"{"result": {"error": "last-seat"}}"#] {
            CapturingURLProtocol.result = reply
            do {
                _ = try await client.accountsRemoveSeat(provider: "claude", seatId: "s1")
                XCTFail("expected a throw for \(reply)")
            } catch {
                XCTAssertEqual(Self.refusalCode(error), "last-seat", reply)
            }
        }
    }

    func testAccountsAddSeatStatusConfirmCancel() async throws {
        let client = makeClient()
        CapturingURLProtocol.result = #"{"result": {"seatId": "seat-9", "connect": {"shape": "claude-login", "sessionKey": "k"}}}"#
        let added = try await client.accountsAddSeat(provider: "claude", accountId: "a", label: "New")
        XCTAssertEqual(CapturingURLProtocol.cache.last?.url?.path, "/rpc/accounts:add-seat")
        assertSingleWrapped()
        XCTAssertEqual(added.seatId, "seat-9")
        XCTAssertNotNil(added.connect)
        XCTAssertEqual(CapturingURLProtocol.lastPayload()?["accountId"] as? String, "a")
        XCTAssertEqual(CapturingURLProtocol.lastPayload()?["label"] as? String, "New")

        CapturingURLProtocol.result = #"{"result": {"state": "failed", "error": "different-org", "orgName": "Acme"}}"#
        let status = try await client.accountsSeatStatus(seatId: "seat-9")
        XCTAssertEqual(CapturingURLProtocol.cache.last?.url?.path, "/rpc/accounts:seat-status")
        assertSingleWrapped()
        XCTAssertEqual(status.state, .failed)
        XCTAssertEqual(status.error, "different-org")

        CapturingURLProtocol.result = providerReply
        _ = try await client.accountsAddSeatConfirm(seatId: "seat-9", newAccount: true)
        XCTAssertEqual(CapturingURLProtocol.cache.last?.url?.path, "/rpc/accounts:add-seat-confirm")
        assertSingleWrapped()
        XCTAssertEqual(CapturingURLProtocol.lastPayload()?["newAccount"] as? Bool, true)

        CapturingURLProtocol.result = #"{"result": {"ok": true}}"#
        try await client.accountsCancelSeat(seatId: "seat-9")
        XCTAssertEqual(CapturingURLProtocol.cache.last?.url?.path, "/rpc/accounts:cancel-seat")
        assertSingleWrapped()
    }

    func testAccountsAddSeatRefusalThrows() async {
        let client = makeClient()
        CapturingURLProtocol.result = #"{"result": {"error": "unknown-provider"}}"#
        do {
            _ = try await client.accountsAddSeat(provider: "nope")
            XCTFail("expected a throw")
        } catch {
            XCTAssertEqual(Self.refusalCode(error), "unknown-provider")
        }
    }

    /// An accounts refusal reaches the caller as `AccountsRefusal` (code + the
    /// box's sentence, WS11 D4) when it rides in the result body, or as the
    /// transport's `MantaError.server` when it rides in the rpc envelope.
    private static func refusalCode(_ error: Error) -> String? {
        if let refusal = error as? AccountsRefusal { return refusal.code }
        if case .server(let code)? = error as? MantaError { return code }
        return nil
    }
}

// MARK: - Capturing URLProtocol

private final class CapturingURLProtocol: URLProtocol {
    nonisolated(unsafe) static var cache: [URLRequest] = []
    nonisolated(unsafe) static var result: String = #"{"result": null}"#
    nonisolated(unsafe) static var statusCode: Int = 200

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        Self.cache.append(request)
        let data = Data(Self.result.utf8)
        let response = HTTPURLResponse(url: request.url!, statusCode: Self.statusCode, httpVersion: nil, headerFields: nil)!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: data)
        client?.urlProtocolDidFinishLoading(self)
    }

    override func stopLoading() {}

    /// The request's JSON body (handles URLSession's httpBody → stream split).
    static func bodyJSON(_ request: URLRequest) -> [String: Any]? {
        let body: Data
        if let httpBody = request.httpBody {
            body = httpBody
        } else if let stream = request.httpBodyStream {
            stream.open()
            defer { stream.close() }
            var data = Data()
            let bufferSize = 4096
            let buffer = UnsafeMutablePointer<UInt8>.allocate(capacity: bufferSize)
            defer { buffer.deallocate() }
            while stream.hasBytesAvailable {
                let read = stream.read(buffer, maxLength: bufferSize)
                if read <= 0 { break }
                data.append(buffer, count: read)
            }
            body = data
        } else {
            return nil
        }
        return try? JSONSerialization.jsonObject(with: body) as? [String: Any]
    }

    static func lastPayload() -> [String: Any]? {
        guard let request = cache.last,
              let args = bodyJSON(request)?["args"] as? [Any],
              let first = args.first as? [String: Any] else {
            return nil
        }
        return first
    }
}
