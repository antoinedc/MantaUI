import XCTest
@testable import MantaUI

/// The desktop's groups and words, run over the shared fixture `askWords.fixture.test.ts` reads.
final class AskWordsTests: XCTestCase {
    private struct Fixture: Decodable {
        struct StateWord: Decodable { let name: String; let state: String; let dropped: Bool; let words: String; let mark: String }
        struct Fact: Decodable { let id: String; let state: AskState; let dropped: Bool?
            var line: AskLine { AskLine(id: id, state: state, dropped: dropped ?? false) }
        }
        struct Group: Decodable, Equatable {
            let state: AskState; let heading: String; let count: String; let folded: Bool; let ids: [String]
        }
        struct GroupCase: Decodable {
            let name: String; let asks: [Fact]; let shownDone: [String]
            let expectedGroups: [Group]; let expectedEarlier: [String]
        }
        struct Held: Decodable, Equatable { let id: String; let state: AskState }
        struct HoldCase: Decodable { let name: String; let asks: [Fact]; let shownDone: [String]; let expected: [Held] }
        struct LineText: Decodable {
            let name: String; let line: String; let until: Double?; let now: Double; let timeZone: String; let expected: String
        }
        struct Closing: Decodable {
            let name: String; let state: AskState; let dropped: Bool; let line: String; let movedAt: Double
            let until: Double?; let hasQuestion: Bool; let now: Double; let timeZone: String; let expected: String?
        }
        struct Placeholder: Decodable { let name: String; let state: AskState; let hasQuestion: Bool; let expected: String }
        struct Message: Decodable {
            struct Tool: Decodable { let tool: String; let output: String }
            let id: String; let role: String
            let text: String?; let hasFile: Bool?; let background: Bool?; let tools: [Tool]?
        }
        struct Filed: Decodable {
            let name: String; let messages: [Message]; let drawn: [String]; let filed: [AskFiled]
            let expected: [String: [AskFiled]]
        }
        struct Runs: Decodable {
            let name: String; let messages: [Message]; let drawn: [String]; let runs: [String]
            let expectedByRow: [String: [String]]; let expectedAtEnd: [String]
        }
        let locale: String
        let stateWords: [StateWord]
        let groups: [GroupCase]
        let holds: [HoldCase]
        let lineText: [LineText]
        let closingWords: [Closing]
        let placeholders: [Placeholder]
        let filed: [Filed]
        let runs: [Runs]
    }

    private func fixture() throws -> Fixture {
        let url = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent().appendingPathComponent("../../../src/shared/askWords.fixture.json")
            .standardized
        // A device can't read the repository; the simulator and Linux can.
        return try JSONDecoder().decode(Fixture.self, from: Data(contentsOf: url))
    }

    private func messages(_ list: [Fixture.Message]) throws -> [OpencodeMessage] {
        try list.map { m in
            var parts: [OpencodePart] = []
            if let text = m.text, !text.isEmpty {
                parts.append(OpencodePart(type: "text", id: "\(m.id):t", messageID: m.id, text: text))
            }
            if m.hasFile == true { parts.append(OpencodePart(type: "file", id: "\(m.id):f", messageID: m.id)) }
            for (i, call) in (m.tools ?? []).enumerated() {
                parts.append(OpencodePart(type: "tool", id: "\(m.id):\(i)", messageID: m.id, extra: [
                    "tool": .string(call.tool), "state": .object(["output": .string(call.output)]),
                ]))
            }
            var info = try JSONDecoder().decode(OpencodeMessageInfo.self, from: Data(
                #"{"id":"\#(m.id)","sessionID":"ses_1","role":"\#(m.role)"}"#.utf8))
            info.background = m.background
            return OpencodeMessage(info: info, parts: parts)
        }
    }

    private func zone(_ name: String) throws -> TimeZone {
        try XCTUnwrap(TimeZone(identifier: name), name)
    }

    func testStateWordsAndMarks() throws {
        let cases = try fixture().stateWords
        XCTAssertEqual(Set(cases.map(\.state)), Set(AskState.allCases.map(\.rawValue)))
        for c in cases {
            let state = try XCTUnwrap(AskState(rawValue: c.state), c.name)
            XCTAssertEqual(AskWords.stateWords(state, dropped: c.dropped), c.words, c.name)
            XCTAssertEqual(AskWords.mark(state).rawValue, c.mark, c.name)
        }
    }

    func testGroups() throws {
        let cases = try fixture().groups
        XCTAssertFalse(cases.isEmpty)
        for c in cases {
            let got = AskWords.group(AskWords.holdDone(c.asks.map(\.line), shownDone: Set(c.shownDone)))
            XCTAssertEqual(got.groups.map {
                Fixture.Group(state: $0.state, heading: $0.heading, count: $0.count, folded: $0.folded, ids: $0.lines.map(\.id))
            }, c.expectedGroups, c.name)
            XCTAssertEqual(got.earlier.map(\.id), c.expectedEarlier, c.name)
        }
    }

    func testHeldDoneLines() throws {
        let cases = try fixture().holds
        XCTAssertFalse(cases.isEmpty)
        for c in cases {
            let got = AskWords.holdDone(c.asks.map(\.line), shownDone: Set(c.shownDone))
            XCTAssertEqual(got.map { Fixture.Held(id: $0.id, state: $0.state) }, c.expected, c.name)
        }
    }

    func testLineText() throws {
        let f = try fixture()
        XCTAssertFalse(f.lineText.isEmpty)
        for c in f.lineText {
            let line = AskLine(id: "x", state: .waiting, line: c.line, until: c.until)
            XCTAssertEqual(AskWords.lineText(line, now: c.now, locale: Locale(identifier: f.locale),
                                             timeZone: try zone(c.timeZone)), c.expected, c.name)
        }
    }

    func testClosingWords() throws {
        let f = try fixture()
        XCTAssertFalse(f.closingWords.isEmpty)
        for c in f.closingWords {
            let line = AskLine(id: "x", state: c.state, dropped: c.dropped, line: c.line, until: c.until,
                               movedAt: c.movedAt,
                               question: c.hasQuestion ? AskQuestion(id: "tq_1", text: "Which days?") : nil)
            XCTAssertEqual(AskWords.closingWords(line, now: c.now, locale: Locale(identifier: f.locale),
                                                 timeZone: try zone(c.timeZone)), c.expected, c.name)
        }
    }

    func testPlaceholders() throws {
        let cases = try fixture().placeholders
        XCTAssertFalse(cases.isEmpty)
        for c in cases {
            XCTAssertEqual(AskWords.placeholder(c.state, hasQuestion: c.hasQuestion), c.expected, c.name)
        }
    }

    func testFollowingAndAddedTo() throws {
        let cases = try fixture().filed
        XCTAssertFalse(cases.isEmpty)
        for c in cases {
            XCTAssertEqual(AskWords.filedByRow(try messages(c.messages), drawn: Set(c.drawn), filed: c.filed),
                           c.expected, c.name)
        }
    }

    func testSteps() throws {
        let cases = try fixture().runs
        XCTAssertFalse(cases.isEmpty)
        for c in cases {
            let got = AskWords.runsByRow(try messages(c.messages), drawn: Set(c.drawn),
                                         runs: c.runs.map { AskRun(id: $0, line: "", state: "done") })
            XCTAssertEqual(got.byRow.mapValues { $0.map(\.id) }, c.expectedByRow, c.name)
            XCTAssertEqual(got.atEnd.map(\.id), c.expectedAtEnd, c.name)
        }
    }

    /// The words the fixture doesn't cover: the desktop's `AskList` and `LineLink`.
    func testHeadingsAndLinkWords() {
        let got = AskWords.group([AskLine(id: "w", state: .waiting), AskLine(id: "r", state: .running),
                                  AskLine(id: "e", state: .earlier), AskLine(id: "f", state: .earlier)])
        XCTAssertEqual(got.groups.map(\.title), ["Running", "Waiting · 1"])
        XCTAssertEqual(got.earlierTitle, "Done earlier · 2")
        XCTAssertNil(got.openByDefault)
        XCTAssertEqual(AskWords.group([AskLine(id: "n", state: .needs), AskLine(id: "w", state: .waiting),
                                       AskLine(id: "e", state: .earlier)]).openByDefault, .waiting)
        XCTAssertEqual(AskWords.group([AskLine(id: "n", state: .needs), AskLine(id: "e", state: .earlier)]).openByDefault, .earlier)
        XCTAssertEqual(AskWords.filedWord("opened"), "Following")
        XCTAssertEqual(AskWords.filedWord("added"), "Added to")
        XCTAssertNil(AskWords.filedWord("merged"))
    }
}
