import XCTest
@testable import MantaUI

private let pageID = String(repeating: "a1", count: 32)
private let otherID = String(repeating: "b2", count: 32)

private actor PageBox {
    var availability = "available"
    var documentError: Error?
    var seenError: Error?
    private(set) var asked: [String] = []
    private(set) var seen: [String] = []

    func set(availability: String = "available", documentError: Error? = nil, seenError: Error? = nil) {
        self.availability = availability
        self.documentError = documentError
        self.seenError = seenError
    }

    func content(_ id: String) -> (row: ReadyArtifact, content: ArtifactContent) {
        let row = ReadyArtifact(id: id, project: "atlas", projectName: "Atlas", kind: "page", title: "Pricing",
                                action: "open", createdAt: 1, ready: true)
        let versions = [ArtifactContent.Version(id: "art_2", version: 2, createdAt: 2),
                        ArtifactContent.Version(id: "art_1", version: 1, createdAt: 1)]
        // The box writes its published host, which is not the one this phone uses.
        let page = ArtifactContent.Page(url: "https://published.example/artifact-pages/\(id == "art_1" ? otherID : pageID)",
                                        versions: versions)
        return (row, ArtifactContent(body: nil, availability: availability, file: nil, page: page))
    }

    func document(_ id: String) throws -> PageDocument {
        asked.append(id)
        if let documentError { throw documentError }
        return PageDocument(id: id, html: Data("<title>A &amp; B</title>".utf8), csp: "sandbox allow-scripts")
    }

    func markSeen(_ id: String) throws {
        if let seenError { throw seenError }
        seen.append(id)
    }
}

@MainActor
final class PageModelsTests: XCTestCase {
    private func url(_ s: String) -> URL { URL(string: s)! }

    func testOnlyABoxPageAddressNamesAPage() {
        XCTAssertEqual(PageAddress.id(of: url("https://box.example/artifact-pages/\(pageID)")), pageID)
        XCTAssertEqual(PageAddress.id(of: url("http://10.0.0.2:8787/artifact-pages/\(pageID)/")), pageID)
        XCTAssertEqual(PageAddress.id(of: url("manta://page/\(pageID)")), pageID)
        XCTAssertNil(PageAddress.id(of: url("https://box.example/pages/\(pageID)")))
        XCTAssertNil(PageAddress.id(of: url("https://box.example/artifact-pages/short")))
        XCTAssertNil(PageAddress.id(of: url("https://box.example/artifact-pages/\(pageID)/more")))
        XCTAssertNil(PageAddress.id(of: url("manta://pair?code=1")))
        XCTAssertEqual(PageAddress.url(server: url("https://paired.example:8443"), id: pageID)?.absoluteString,
                       "https://paired.example:8443/artifact-pages/\(pageID)")
    }

    func testAPageLinkInChatMarkdownIsReaddressedToTheApp() {
        let address = "https://box.example/artifact-pages/\(pageID)"
        XCTAssertEqual(TranscriptMarkdownLinks.autolinked("See [the mockup](\(address))."),
                       "See [the mockup](manta://page/\(pageID)).")
        XCTAssertEqual(TranscriptMarkdownLinks.autolinked("See \(address)"), "See [\(address)](manta://page/\(pageID))")
        let code = "```\n[x](\(address))\n```"
        XCTAssertEqual(TranscriptMarkdownLinks.autolinked(code), code)
        XCTAssertEqual(PageMarkdown.rewrite("[x](https://example.com/a)"), "[x](https://example.com/a)")
    }

    func testAPageMayOnlyAskForHttpsOrAnotherBoxPage() {
        XCTAssertEqual(PageTapLink.url(fromMessage: ["open": "https://example.com/a"]), url("https://example.com/a"))
        XCTAssertNotNil(PageTapLink.url(fromMessage: ["open": "http://box.example/artifact-pages/\(pageID)"]))
        for bad in ["http://example.com", "javascript:alert(1)", "file:///etc/passwd", "manta://pair?code=1", "tel:123", "data:text/html,x"] {
            XCTAssertNil(PageTapLink.url(fromMessage: ["open": bad]), bad)
        }
        XCTAssertNil(PageTapLink.url(fromMessage: "https://example.com"))
    }

    func testTheViewerStaysOnItsOwnTwoDocuments() {
        func allows(_ s: String, main: Bool, tap: Bool = false) -> Bool {
            PageWebRoute.allows(url(s), id: pageID, isMainFrame: main, isTap: tap)
        }
        XCTAssertTrue(allows("manta-page://\(pageID)/view", main: true))
        XCTAssertTrue(allows("manta-page://\(pageID)/", main: false))
        XCTAssertTrue(allows("manta-page://\(pageID)/#prices", main: false, tap: true))
        XCTAssertFalse(allows("manta-page://\(pageID)/", main: false, tap: true))
        XCTAssertFalse(allows("manta-page://\(pageID)/", main: true))
        XCTAssertFalse(allows("manta-page://\(otherID)/", main: false))
        XCTAssertFalse(allows("https://example.com/?leak=1", main: false))
        XCTAssertFalse(allows("https://example.com/", main: true, tap: true))
    }

    private func model(_ box: PageBox, _ target: PageTarget) -> PageViewerModel {
        PageViewerModel(target: target, api: PageAPI(
            content: { await box.content($0) },
            document: { try await box.document($0) },
            seen: { try await box.markSeen($0) }))
    }

    func testAnArtifactOpensMarksSeenAndSwitchesVersion() async {
        let box = PageBox()
        let viewer = model(box, .artifact(id: "art_2", title: "Pricing"))
        await viewer.load()
        XCTAssertEqual(viewer.shownVersion?.version, 2)
        await viewer.choose("art_1")
        XCTAssertEqual(viewer.shownVersion?.version, 1)
        let asked = await box.asked
        let seen = await box.seen
        XCTAssertEqual(asked, [pageID, otherID])
        XCTAssertEqual(seen, ["art_2", "art_1"])
    }

    func testALinkOpensWithThePagesOwnTitleAndNoVersions() async {
        let box = PageBox()
        let viewer = model(box, .link(pageID: pageID))
        await viewer.load()
        XCTAssertEqual(viewer.title, "A & B")
        XCTAssertTrue(viewer.versions.isEmpty)
        let seen = await box.seen
        XCTAssertEqual(seen, [])
    }

    func testEachFailureHasItsState() async {
        let box = PageBox()
        await box.set(availability: "expired")
        let expired = model(box, .artifact(id: "art_2", title: "T"))
        await expired.load()
        XCTAssertEqual(expired.state, .expired)

        await box.set(documentError: PageGone())
        let gone = model(box, .link(pageID: pageID))
        await gone.load()
        XCTAssertEqual(gone.state, .expired)

        await box.set(documentError: URLError(.notConnectedToInternet))
        let offline = model(box, .artifact(id: "art_2", title: "T"))
        await offline.load()
        XCTAssertEqual(offline.state, .unreachable)
        let seen = await box.seen
        XCTAssertEqual(seen, [], "a page that never showed stays Ready")

        await box.set()
        await offline.load()
        guard case .shown = offline.state else { return XCTFail("Try again shows it") }
    }

    func testAPageThatCantBeClearedFromReadySaysSo() async {
        let box = PageBox()
        await box.set(seenError: MantaError.server("Your box didn’t take it"))
        let viewer = model(box, .artifact(id: "art_2", title: "T"))
        await viewer.load()
        XCTAssertEqual(viewer.notice, "It worked, but it couldn’t be cleared from Ready: Your box didn’t take it")
    }

    func testVersionAgesReadAsOnTheDesktop() {
        let now = Date(timeIntervalSince1970: 1_800_000_000)
        var utc = Calendar(identifier: .gregorian)
        utc.timeZone = TimeZone(identifier: "UTC")!
        func ago(_ seconds: Double) -> String {
            PageWords.ago((now.timeIntervalSince1970 - seconds) * 1000, now: now, calendar: utc)
        }
        XCTAssertEqual(ago(10), "just now")
        XCTAssertEqual(ago(25 * 60), "25 min ago")
        XCTAssertEqual(ago(2 * 3600), "2 h ago")
        XCTAssertEqual(ago(25 * 3600), "yesterday")
    }
}
