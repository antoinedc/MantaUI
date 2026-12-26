import XCTest
@testable import MantaUI

final class MantaTransportTests: XCTestCase {

    override func tearDown() {
        try? KeychainCredentialStore().delete()
        super.tearDown()
    }

    private func json(_ text: String) throws -> Data {
        try Data(text.utf8)
    }

    func testDecodesRealCapturedSessionListPayload() throws {
        let payload = """
        {"result": [{
          "id": "ses_a12b",
          "directory": "/home/dev/projects/better-ui",
          "title": "better-ui",
          "parentID": "ses_p99",
          "cost": 0.00421,
          "tokens": { "input": 12345, "output": 987 },
          "model": { "id": "claude-sonnet-4-6", "providerID": "anthropic", "variant": "extended" },
          "time": { "created": 1750000000, "updated": 1750000123 }
        }]}
        """
        let sessions = try MantaAPIClient.decode(json(payload), as: [OpencodeSessionListItem].self)
        XCTAssertEqual(sessions?.count, 1)
        let session = try XCTUnwrap(sessions?.first)
        XCTAssertEqual(session.id, "ses_a12b")
        XCTAssertEqual(session.directory, "/home/dev/projects/better-ui")
        XCTAssertEqual(session.parentID, "ses_p99")
        XCTAssertEqual(session.cost, 0.00421)
        XCTAssertEqual(session.tokens?.input, 12345)
        XCTAssertEqual(session.tokens?.output, 987)
        XCTAssertEqual(session.model?.id, "claude-sonnet-4-6")
        XCTAssertEqual(session.model?.providerID, "anthropic")
        XCTAssertEqual(session.model?.variant, "extended")
        XCTAssertEqual(session.time?.created, 1750000000)
    }

    func testDecodesRealCapturedMessagesPayloadIncludingToolExtras() throws {
        let payload = """
        {"result": [
          {
            "info": { "id": "msg_1", "sessionID": "ses_a12b", "role": "user",
                      "time": { "created": 1750000000 } },
            "parts": [ { "type": "text", "id": "part_1", "messageID": "msg_1", "text": "hello" } ]
          },
          {
            "info": { "id": "msg_2", "sessionID": "ses_a12b", "role": "assistant",
                      "time": { "created": 1750000001, "completed": 1750000020 },
                      "modelID": "claude-sonnet-4-6", "providerID": "anthropic" },
            "parts": [
              { "type": "reasoning", "id": "part_2", "messageID": "msg_2", "text": "thinking..." },
              { "type": "text", "id": "part_3", "messageID": "msg_2", "text": "hello back" },
              { "type": "tool", "id": "part_4", "messageID": "msg_2", "tool": "Bash",
                "state": { "status": "completed",
                           "input": { "command": "ls" },
                           "metadata": { "output": "file1" } } }
            ]
          }
        ]}
        """
        let messages = try MantaAPIClient.decode(json(payload), as: [OpencodeMessage].self)
        XCTAssertEqual(messages?.count, 2)
        let first = try XCTUnwrap(messages?[0])
        XCTAssertEqual(first.info.role, .user)
        XCTAssertEqual(first.parts.first?.type, "text")
        XCTAssertEqual(first.parts.first?.text, "hello")

        let assistant = try XCTUnwrap(messages?[1])
        XCTAssertEqual(assistant.info.role, .assistant)
        XCTAssertEqual(assistant.info.modelID, "claude-sonnet-4-6")
        XCTAssertEqual(assistant.info.providerID, "anthropic")
        XCTAssertEqual(assistant.info.time?.completed, 1750000020)
        XCTAssertEqual(assistant.parts[1].text, "hello back")

        let toolPart = assistant.parts[2]
        XCTAssertEqual(toolPart.type, "tool")
        XCTAssertEqual(toolPart.extra["tool"], .string("Bash"))
        if case .object(let state) = toolPart.extra["state"] {
            XCTAssertEqual(state["status"], .string("completed"))
        } else {
            XCTFail("tool state extra not decoded as object")
        }
    }

    // N4 (opencode-v2-next): a background child's result reaches the transcript
    // as an assistant message flagged `info.background` holding one
    // `background-result` part. The app must keep decoding the whole transcript,
    // keep the part's fields as extras, and draw one task pill for it while the
    // messages around it render as before.
    func testDecodesTranscriptWithBackgroundResultMessageAndDrawsOnePillForIt() throws {
        let payload = """
        {"result": [
          { "info": { "id": "msg_1", "sessionID": "ses_p", "role": "user", "time": { "created": 1750000000 } },
            "parts": [ { "type": "text", "id": "p1", "messageID": "msg_1", "text": "run it in the background" } ] },
          { "info": { "id": "msg_2", "sessionID": "ses_p", "role": "assistant",
                      "time": { "created": 1750000001, "completed": 1750000002 } },
            "parts": [ { "type": "text", "id": "p2", "messageID": "msg_2", "text": "started" } ] },
          { "info": { "id": "msg_3", "sessionID": "ses_p", "role": "assistant", "background": true,
                      "time": { "created": 1750000030, "completed": 1750000030 } },
            "parts": [ { "id": "msg_3:bg", "messageID": "msg_3", "sessionID": "ses_p",
                         "type": "background-result", "childSessionId": "ses_child",
                         "jobId": "job1", "state": "completed", "name": "/review HEAD~1",
                         "agent": "build", "text": "all good" } ] },
          { "info": { "id": "msg_4", "sessionID": "ses_p", "role": "assistant",
                      "time": { "created": 1750000031, "completed": 1750000040 } },
            "parts": [ { "type": "text", "id": "p4", "messageID": "msg_4", "text": "the review passed" } ] }
        ]}
        """
        let messages = try XCTUnwrap(try MantaAPIClient.decode(json(payload), as: [OpencodeMessage].self))
        XCTAssertEqual(messages.count, 4)
        let result = messages[2].parts[0]
        XCTAssertEqual(result.type, "background-result")
        XCTAssertEqual(result.text, "all good")
        XCTAssertEqual(result.extra["childSessionId"], .string("ses_child"))
        XCTAssertEqual(result.extra["jobId"], .string("job1"))
        XCTAssertEqual(result.extra["state"], .string("completed"))
        XCTAssertEqual(result.extra["name"], .string("/review HEAD~1"))

        let blocks = ChatTranscriptMapper.blocks(from: BoxViewFixture.stamp(messages))
        XCTAssertEqual(blocks.count, 6, "user + two prose blocks, each followed by its turn footer; the result message is one pill between them")
        guard case .user(let first, _) = blocks[0],
              case .prose(let second, _, _) = blocks[1],
              case .turnFooter(let firstFooter) = blocks[2],
              case .taskPill(let pill) = blocks[3],
              case .prose(let third, _, _) = blocks[4],
              case .turnFooter(let secondFooter) = blocks[5] else {
            return XCTFail("unexpected blocks: \(blocks)")
        }
        XCTAssertEqual(firstFooter.messageID, "msg_2", "the background result starts a new turn, so the first turn's footer stays on msg_2")
        XCTAssertEqual(secondFooter.messageID, "msg_4")
        XCTAssertEqual(first, "run it in the background")
        XCTAssertEqual(second, "started")
        XCTAssertEqual(pill.sentence, "/review HEAD~1 · done")
        XCTAssertEqual(pill.childSessionId, "ses_child")
        XCTAssertEqual(third, "the review passed")
    }

    func testDecodesRealCapturedPermissionsPayload() throws {
        let payload = """
        {"result": [{
          "id": "per_a1",
          "sessionID": "ses_a12b",
          "permission": "Bash",
          "patterns": ["/tmp/*"],
          "always": ["./src/*"],
          "tool": { "messageID": "msg_2", "callID": "toolu_9" }
        }]}
        """
        let permissions = try MantaAPIClient.decode(json(payload), as: [PermissionRequest].self)
        let permission = try XCTUnwrap(permissions?.first)
        XCTAssertEqual(permission.id, "per_a1")
        XCTAssertEqual(permission.sessionID, "ses_a12b")
        XCTAssertEqual(permission.permission, "Bash")
        XCTAssertEqual(permission.patterns, ["/tmp/*"])
        XCTAssertEqual(permission.always, ["./src/*"])
        XCTAssertEqual(permission.tool?.messageID, "msg_2")
        XCTAssertEqual(permission.tool?.callID, "toolu_9")
    }

    func testDecodesRealCapturedQuestionsPayload() throws {
        let payload = """
        {"result": [{
          "id": "q_1",
          "sessionID": "ses_a12b",
          "requestId": "que_42",
          "questions": [
            {
              "question": "Which database should we use?",
              "header": "Pick a DB",
              "options": [
                { "label": "Postgres", "description": "default, reliable" },
                { "label": "SQLite", "description": "embedded" }
              ],
              "multiple": true,
              "custom": true
            }
          ],
          "tool": { "messageID": "msg_3", "callID": "toolu_10" }
        }]}
        """
        let questions = try MantaAPIClient.decode(json(payload), as: [QuestionRequest].self)
        let question = try XCTUnwrap(questions?.first)
        XCTAssertEqual(question.id, "q_1")
        XCTAssertEqual(question.requestId, "que_42")
        XCTAssertEqual(question.questions.count, 1)
        XCTAssertEqual(question.questions[0].header, "Pick a DB")
        XCTAssertEqual(question.questions[0].options[0].label, "Postgres")
        XCTAssertEqual(question.questions[0].multiple, true)
        XCTAssertEqual(question.questions[0].custom, true)
        XCTAssertEqual(question.tool?.callID, "toolu_10")
    }

    func testDecodesTopLevelStringResultForVcsBranch() throws {
        // `opencode:vcs-branch` returns a bare git branch name as a top-level
        // String inside the envelope. Regression: decode must round-trip it
        // instead of throwing (a top-level String is a JSON fragment).
        let payload = #"{"result": "main"}"#
        let branch = try MantaAPIClient.decode(json(payload), as: String?.self)
        XCTAssertEqual(branch, "main")
    }

    func testDecodesVoidResultPayloadsForWriteMethods() throws {
        let payload = #"{"result":null}"#
        let data = try json(payload)

        XCTAssertNoThrow(try MantaAPIClient.decode(data, as: SendPromptResult.self))
        XCTAssertNoThrow(try MantaAPIClient.decode(data, as: SendPromptResult.self))
        XCTAssertNoThrow(try MantaAPIClient.decode(data, as: SendPromptResult.self))
        XCTAssertNoThrow(try MantaAPIClient.decode(data, as: SendPromptResult.self))
        XCTAssertNoThrow(try MantaAPIClient.decode(data, as: SendPromptResult.self))
        XCTAssertNoThrow(try MantaAPIClient.decode(data, as: SendPromptResult.self))
    }

    /// `callRequired` turns this nil into a throw. The distinction is the whole
    /// bug: a null result folded into `[]` made an unanswered `tmux:list` look
    /// like a box with no sessions.
    func testNullResultDecodesToNilRatherThanAnEmptyList() throws {
        let decoded = try MantaAPIClient.decode(json(#"{"result": null}"#), as: [MantaProject].self)
        XCTAssertNil(decoded)
    }

    func testEmptyArrayResultDecodesToAnEmptyList() throws {
        let decoded = try MantaAPIClient.decode(json(#"{"result": []}"#), as: [MantaProject].self)
        XCTAssertEqual(decoded?.count, 0)
    }

    func testDecodesServerErrorEnvelope() throws {
        let payload = #"{"error":"opencode sendPrompt 500: oops"}"#
        XCTAssertThrowsError(try MantaAPIClient.decode(json(payload), as: [OpencodeMessage].self)) { error in
            guard case MantaError.server(let message) = error else {
                return XCTFail("expected server error, got \\(error)")
            }
            XCTAssertTrue(message.contains("oops"))
        }
    }

    func testSendPromptRequestCarriesBearerHeaderAndArgs() throws {
        let url = try XCTUnwrap(URL(string: "https://0123abcd.boxes.mantaui.com"))
        let input = SendPromptInput(
            sessionId: "ses_1",
            text: "run it",
            model: SendPromptInput.Model(providerID: "anthropic", modelID: "claude-sonnet-4-6"),
            attachments: [SendPromptInput.Attachment(remotePath: "/tmp/a.txt", mime: "text/plain", filename: "a.txt")]
        )
        let argsDict: [String: Any] = [
            "sessionId": "ses_1",
            "text": "run it",
            "model": ["providerID": "anthropic", "modelID": "claude-sonnet-4-6"],
            "attachments": [["remotePath": "/tmp/a.txt", "mime": "text/plain", "filename": "a.txt"]],
        ]
        let request = try MantaAPIClient.makeRequest(serverURL: url, channel: "opencode:prompt", args: [argsDict], token: "tok_abc")
        XCTAssertEqual(request.httpMethod, "POST")
        XCTAssertEqual(request.value(forHTTPHeaderField: "Authorization"), "Bearer tok_abc")
        XCTAssertEqual(request.value(forHTTPHeaderField: "Content-Type"), "application/json")
        XCTAssertEqual(request.url?.path, "/rpc/opencode:prompt")

        let body = try XCTUnwrap(request.httpBody)
        let object = try XCTUnwrap(JSONSerialization.jsonObject(with: body) as? [String: Any])
        let args = try XCTUnwrap(object["args"] as? [[String: Any]])
        XCTAssertEqual(args.count, 1)
        XCTAssertEqual(args[0]["sessionId"] as? String, "ses_1")
        XCTAssertEqual(args[0]["text"] as? String, "run it")
    }

    func testSendPromptRequestOmitsOptionalModelWhenNil() throws {
        let url = try XCTUnwrap(URL(string: "https://0123abcd.boxes.mantaui.com"))
        let argsDict: [String: Any] = ["sessionId": "ses_1", "text": "hi"]
        let request = try MantaAPIClient.makeRequest(serverURL: url, channel: "opencode:prompt", args: [argsDict], token: nil)
        XCTAssertNil(request.value(forHTTPHeaderField: "Authorization"))

        let body = try XCTUnwrap(request.httpBody)
        let object = try XCTUnwrap(JSONSerialization.jsonObject(with: body) as? [String: Any])
        let args = try XCTUnwrap(object["args"] as? [[String: Any]])
        XCTAssertNil(args[0]["model"])
        XCTAssertNil(args[0]["attachments"])
        XCTAssertNil(args[0]["mentions"])
    }

    func testTokenRoundTripsThroughKeychainAndIsAbsentFromUserDefaults() throws {
        let store = KeychainCredentialStore()
        try store.delete()
        XCTAssertNil(try store.load())

        let credentials = MantaCredentials(
            serverUrl: "https://0123abcd.boxes.mantaui.com",
            boxId: "0123abcd0123abcd0123abcd0123abcd",
            boxToken: "feedfacefeedfacefeedfacefeedface"
        )
        try store.save(credentials)

        let loaded = try store.load()
        XCTAssertEqual(loaded, credentials)
        XCTAssertEqual(store.boxToken, "feedfacefeedfacefeedfacefeedface")
        XCTAssertEqual(store.serverURL?.absoluteString, "https://0123abcd.boxes.mantaui.com")

        let defaultsStore = UserDefaults.standard.dictionaryRepresentation()
        let serialized = defaultsStore.values.map { String(describing: $0) }.joined(separator: "\n")
        XCTAssertFalse(serialized.contains("feedfacefeedfacefeedfacefeedface"), "boxToken leaked into UserDefaults")
        XCTAssertFalse(serialized.contains("0123abcd0123abcd0123abcd0123abcd"), "boxId leaked into UserDefaults")

        try store.delete()
        XCTAssertNil(try store.load())
    }
}

private struct SendPromptResult: Decodable {}
