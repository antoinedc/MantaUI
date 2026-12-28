import XCTest

// A handed-off chat stays one thread, against the capture-fixture box (FIXTURE_HANDOFF=1): a chat of three parts
// (the oldest deleted, the middle one longer than a first read, the live one) handed off with a draft in the text
// box, and once more while the app is in the background.
//
// One test, in one order: each step needs what the one before left. Needs a fresh install and a fresh fixture box.
// Skipped without a code and server (MantaPairFixture, filled in by the driver plugin).
final class MantaHandoffThreadUITests: XCTestCase {
    private var app: XCUIApplication { XCUIApplication() }
    private let draft = "Please check the release notes next"
    /// The numbered prompts of the two earlier parts ("Question 01" to "Question 27").
    private let questions = 27

    override func setUpWithError() throws {
        continueAfterFailure = false
    }

    override func tearDownWithError() throws {
        if (testRun?.totalFailureCount ?? 0) > 0 { snapPicture("handoff-failed") }
    }

    @MainActor
    func testHandoffKeepsTheChatOneThread() throws {
        guard !MantaPairFixture.code.isEmpty, !MantaPairFixture.server.isEmpty else {
            throw XCTSkip("no fixture box")
        }
        pairFixtureBox(app)

        // 1. The chat.
        let row = app.descendants(matching: .any).matching(NSPredicate(format: "label BEGINSWITH 'Chat,'")).firstMatch
        XCTAssertTrue(row.waitForExistence(timeout: 25), "the chat isn't listed")
        row.tap()
        XCTAssertTrue(text("Question 27").waitForExistence(timeout: 25), "the chat didn't open")
        snapPicture("handoff-1-open")

        // 2. A handoff while a draft is being typed.
        let composer = app.textViews["composer-input"]
        XCTAssertTrue(composer.waitForExistence(timeout: 10))
        composer.tap()
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 10), "the keyboard didn't come up")
        composer.typeText(draft)
        XCTAssertEqual(composer.value as? String, draft)
        _ = fixtureControl("handoff")
        XCTAssertTrue(text("Answer 28").waitForExistence(timeout: 30), "the chat didn't move to the new session")
        sleep(2)
        XCTAssertEqual(composer.value as? String, draft, "the draft is gone")
        XCTAssertTrue(app.keyboards.firstMatch.exists, "the keyboard went down")
        XCTAssertTrue(text("Question 27").isHittable, "the earlier messages left the screen")
        XCTAssertTrue(app.buttons.matching(identifier: "handoff-row").firstMatch.exists, "no Handoff row")
        snapPicture("handoff-2-handed-off")

        // 3. The draft goes to the new session, once.
        let send = app.buttons["send-button"]
        XCTAssertEqual(send.label, "Send")
        send.tap()
        XCTAssertTrue(text(draft).waitForExistence(timeout: 15), "the sent message isn't shown")
        sleep(5)
        XCTAssertEqual(prompts(), ["session-handoff-next-1: \(draft)"])
        XCTAssertEqual(composer.value as? String, "", "the text box isn't empty")
        snapPicture("handoff-3-sent")

        // 4. The handoff text, behind its row. The newest row is the lowest one.
        let rows = app.buttons.matching(identifier: "handoff-row").allElementsBoundByIndex.filter { $0.isHittable }
        guard let newest = rows.max(by: { $0.frame.minY < $1.frame.minY }) else {
            return XCTFail("no Handoff row to open")
        }
        newest.tap()
        XCTAssertTrue(text("Handoff text number 1").waitForExistence(timeout: 10), "the sheet lacks the handoff text")
        snapPicture("handoff-4-message")
        app.buttons["Close"].firstMatch.tap()
        XCTAssertTrue(text("Handoff text number 1").waitForNonExistence(timeout: 10), "the sheet didn't close")

        // 5. Back to the deleted part. Coming near the top is what loads earlier messages.
        scrollToDeletedPart()
        snapPicture("handoff-5-deleted-part")
        assertNothingDoubled()

        // 6. Another handoff while the app is away. It closes its stream 5 s after leaving the foreground.
        XCUIDevice.shared.press(.home)
        sleep(8)
        _ = fixtureControl("handoff")
        sleep(4)
        XCTAssertEqual(fixtureControl("handoff-state")["liveSessionId"] as? String, "session-handoff-next-2")
        app.activate()
        XCTAssertTrue(app.wait(for: .runningForeground, timeout: 10))
        XCTAssertTrue(text("Answer 29").waitForExistence(timeout: 40), "the newest session isn't shown")
        sleep(2)
        snapPicture("handoff-6-reopened")
        scrollToDeletedPart()
        assertNothingDoubled()
        XCTAssertEqual(prompts().count, 1, "something was sent again")
    }

    /// A text in the transcript or a sheet. Replies are text views, which carry their words as the value.
    private func text(_ part: String) -> XCUIElement {
        app.descendants(matching: .any).matching(NSPredicate(
            format: "(elementType == %d AND label CONTAINS %@) OR (elementType == %d AND value CONTAINS %@ AND identifier != 'composer-input')",
            XCUIElement.ElementType.staticText.rawValue, part, XCUIElement.ElementType.textView.rawValue, part
        )).firstMatch
    }

    private func prompts() -> [String] {
        let sent = fixtureControl("handoff-state")["prompts"] as? [[String: Any]] ?? []
        return sent.map { "\($0["sessionId"] ?? "?"): \($0["text"] ?? "?")" }
    }

    /// Scroll the transcript, staying between the header and the key row over the keyboard, and clear of the jump
    /// button in the middle. Positive reads further down.
    private func scroll(_ distance: CGFloat) {
        let from = app.coordinate(withNormalizedOffset: CGVector(dx: 0.7, dy: distance > 0 ? 0.37 : 0.2))
        let to = from.withOffset(CGVector(dx: 0, dy: -distance))
        from.press(forDuration: 0.05, thenDragTo: to, withVelocity: .slow, thenHoldForDuration: 0.3)
    }

    private func scrollToDeletedPart() {
        let deleted = app.staticTexts["This session was deleted."]
        for attempt in 1...60 {
            if deleted.exists, deleted.isHittable { return }
            scroll(-150)
            // Earlier messages load on arriving near the top: leave it and come back for the next ones.
            if attempt % 6 == 0 { scroll(150) }
        }
        XCTFail("never reached \"This session was deleted.\"")
    }

    /// The texts on screen, top to bottom.
    @MainActor
    private func visibleTexts() -> [String] {
        guard let root = try? app.snapshot() else {
            XCTFail("couldn't read the screen")
            return []
        }
        var found: [(label: String, y: CGFloat)] = []
        var queue: [any XCUIElementSnapshot] = [root]
        while let element = queue.popLast() {
            queue.append(contentsOf: element.children)
            let label: String
            switch element.elementType {
            case .staticText: label = element.label
            case .textView where element.identifier != "composer-input": label = element.value as? String ?? ""
            default: continue
            }
            guard element.frame.height > 0, root.frame.intersects(element.frame) else { continue }
            let y = element.frame.minY.rounded()
            // The same words at the same place are one text, however many elements carry it.
            if !found.contains(where: { $0.label == label && $0.y == y }) { found.append((label, y)) }
        }
        return found.sorted { $0.y < $1.y }.map(\.label)
    }

    /// Read the thread from the deleted part to its end: every prompt once and in order, the later texts once.
    @MainActor
    private func assertNothingDoubled() {
        var seen: Set<Int> = []
        var lowestSoFar = 0
        var previous: [String] = []
        for _ in 1...60 {
            let screen = visibleTexts()
            let numbers = screen.compactMap { label -> Int? in
                label.hasPrefix("Question ") ? Int(label.dropFirst("Question ".count)) : nil
            }
            if let first = numbers.first {
                XCTAssertEqual(numbers, Array(first..<(first + numbers.count)), "messages doubled or out of order")
                XCTAssertGreaterThanOrEqual(first, lowestSoFar, "earlier messages show again further down")
                lowestSoFar = first
            }
            seen.formUnion(numbers)
            for once in [draft, "Answer 28", "Answer 29", "This session was deleted."] {
                XCTAssertLessThanOrEqual(screen.filter { $0.contains(once) }.count, 1, "\(once) is doubled")
            }
            if screen == previous {
                XCTAssertEqual(seen.sorted(), Array(1...questions), "messages are missing")
                XCTAssertTrue(screen.contains { $0.contains(draft) }, "the sent message is gone")
                return
            }
            previous = screen
            scroll(150)
        }
        XCTFail("never reached the end of the thread")
    }
}

// Pictures of each state of the row and the paused composer, to set beside docs/screens/handoff/proposal.html.
// Against the capture-fixture box with FIXTURE_HANDOFF=1 FIXTURE_HANDOFF_RUN=1, on a fresh install; skipped otherwise.
final class MantaHandoffRowUITests: XCTestCase {
    @MainActor
    func testPicturesOfEachRowState() throws {
        guard !MantaPairFixture.code.isEmpty, !MantaPairFixture.server.isEmpty,
              fixtureControl("handoff-state")["run"] as? Bool == true else {
            throw XCTSkip("no fixture box with handoff-run-1")
        }
        let app = XCUIApplication()
        pairFixtureBox(app)
        let chat = app.descendants(matching: .any).matching(NSPredicate(format: "label BEGINSWITH 'Chat,'")).firstMatch
        XCTAssertTrue(chat.waitForExistence(timeout: 25), "the chat isn't listed")
        chat.tap()
        let composer = app.textViews["composer-input"]
        XCTAssertTrue(composer.waitForExistence(timeout: 25))
        composer.tap()
        composer.typeText("Good. And the email?")

        for state in ["suggested", "waiting", "running", "failed"] {
            _ = fixtureControl("handoff-row-\(state)")
            let row = app.descendants(matching: .any)["handoff-state-\(state)"]
            XCTAssertTrue(row.waitForExistence(timeout: 15), "no \(state) row")
            XCTAssertTrue(app.keyboards.firstMatch.exists, "the keyboard went down")
            snapPicture("handoff-row-\(state)")
            if state == "running" {
                XCTAssertTrue(app.staticTexts["composer-paused-why"].exists)
                XCTAssertFalse(app.buttons["send-button"].exists)
            }
        }
    }
}
