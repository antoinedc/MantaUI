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

    private var paired: URL { url("https://box.example") }

    func testALinkIsAPageOnlyWhenItIsRelativeOrOnThePairedOrigin() {
        func id(_ s: String) -> String? { PageAddress.id(of: url(s), server: paired) }
        XCTAssertEqual(id("https://box.example/artifact-pages/\(pageID)"), pageID)
        XCTAssertEqual(id("https://BOX.example:443/artifact-pages/\(pageID)/"), pageID)
        XCTAssertEqual(id("/artifact-pages/\(pageID)"), pageID)
        XCTAssertEqual(id("manta://page/\(pageID)"), pageID)
        for other in [
            "https://evil.example/artifact-pages/\(pageID)", "https://box.example:8443/artifact-pages/\(pageID)",
            "http://box.example/artifact-pages/\(pageID)", "https://box.example.evil.example/artifact-pages/\(pageID)",
            "https://box.example@evil.example/artifact-pages/\(pageID)", "//evil.example/artifact-pages/\(pageID)",
            "https://box.example/pages/\(pageID)", "https://box.example/x/artifact-pages/\(pageID)",
            "https://box.example/artifact-pages/short", "https://box.example/artifact-pages/\(pageID)/more",
            "https://box.example/go?to=/artifact-pages/\(pageID)", "manta://pair?code=1",
        ] {
            XCTAssertNil(id(other), other)
        }
        XCTAssertNil(PageAddress.id(of: url("https://box.example/artifact-pages/\(pageID)"), server: nil))
        XCTAssertEqual(PageAddress.url(server: url("https://paired.example:8443"), id: pageID)?.absoluteString,
                       "https://paired.example:8443/artifact-pages/\(pageID)")
    }

    func testAPageLinkInChatMarkdownIsReaddressedToTheApp() {
        func md(_ s: String) -> String { TranscriptMarkdownLinks.autolinked(s, server: paired) }
        let address = "https://box.example/artifact-pages/\(pageID)"
        let app = "manta://page/\(pageID)"
        XCTAssertEqual(md("See [the mockup](\(address))."), "See [the mockup](\(app)).")
        XCTAssertEqual(md("[m](\(address) \"Version 3\")"), "[m](\(app) \"Version 3\")")
        XCTAssertEqual(md("[m](<\(address)> 'Version 3')"), "[m](\(app) 'Version 3')")
        XCTAssertEqual(md("[m](/artifact-pages/\(pageID))"), "[m](\(app))")
        XCTAssertEqual(md("[m](/artifact-pages/\(pageID) \"T\")"), "[m](\(app) \"T\")")
        XCTAssertEqual(md("See \(address)"), "See [\(address)](\(app))")
    }

    func testOtherPeoplesLinksStayAsWritten() {
        func md(_ s: String) -> String { TranscriptMarkdownLinks.autolinked(s, server: paired) }
        for line in [
            "[m](https://evil.example/artifact-pages/\(pageID))",
            "[m](https://box.example:8443/artifact-pages/\(pageID) \"T\")",
            "[m](https://box.example/x/artifact-pages/\(pageID))",
            "[m](https://example.com/go?to=https://box.example/artifact-pages/\(pageID))",
            "```\n[x](https://box.example/artifact-pages/\(pageID))\n```",
        ] {
            XCTAssertEqual(md(line), line)
        }
        let foreign = "https://evil.example/artifact-pages/\(pageID)"
        XCTAssertEqual(md(foreign), "<\(foreign)>")
        let query = "https://example.com/?to=https://box.example/artifact-pages/\(pageID)"
        XCTAssertEqual(md(query), "<\(query)>")
    }

    func testAPageMayOnlyAskForHttpsOrAPageOfThePairedServer() {
        func tap(_ s: String, server: String = "https://box.example") -> URL? {
            PageTapLink.url(fromMessage: ["open": s], server: url(server))
        }
        XCTAssertEqual(tap("https://example.com/a"), url("https://example.com/a"))
        XCTAssertNotNil(tap("http://10.0.0.2:8787/artifact-pages/\(pageID)", server: "http://10.0.0.2:8787"))
        for bad in [
            "http://example.com", "http://evil.example/artifact-pages/\(pageID)", "javascript:alert(1)",
            "file:///etc/passwd", "manta://page/\(pageID)", "manta://pair?code=1", "MANTA://page/\(pageID)",
            "manta-page://\(pageID)/", "tel:123", "data:text/html,x", "/artifact-pages/\(pageID)",
        ] {
            XCTAssertNil(tap(bad), bad)
        }
        XCTAssertNil(PageTapLink.url(fromMessage: "https://example.com", server: nil))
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
