import XCTest
@testable import MantaUI

private let root = "/home/dev/projects/atlas"

private func entry(_ name: String, _ kind: String = "file", in dir: String = root) -> FileEntry {
    FileEntry(name: name, abs: "\(dir)/\(name)", kind: kind)
}

private actor FakeBox {
    var rootError: Error?
    var listing = FileListing(ok: true, entries: [], total: 0, truncated: false)
    var listError: Error?
    var status = FileGitStatus(ok: true, changes: [:])
    var statusError: Error?
    var hits: [String] = []
    var findError: Error?

    func set(rootError: Error? = nil, listing: FileListing? = nil, listError: Error? = nil,
             status: FileGitStatus? = nil, statusError: Error? = nil, hits: [String]? = nil, findError: Error? = nil) {
        self.rootError = rootError
        if let listing { self.listing = listing }
        self.listError = listError
        if let status { self.status = status }
        self.statusError = statusError
        if let hits { self.hits = hits }
        self.findError = findError
    }

    func theRoot() throws -> String { if let rootError { throw rootError }; return root }
    func list() throws -> FileListing { if let listError { throw listError }; return listing }
    func changes() throws -> FileGitStatus { if let statusError { throw statusError }; return status }
    func find() throws -> [String] { if let findError { throw findError }; return hits }

    nonisolated var api: FilesAPI {
        FilesAPI(root: { try await self.theRoot() }, list: { _ in try await self.list() },
                 changes: { _ in try await self.changes() }, find: { _, _ in try await self.find() })
    }
}

private func listing(_ entries: [FileEntry], total: Int? = nil) -> FileListing {
    FileListing(ok: true, entries: entries, total: total ?? entries.count,
                truncated: (total ?? entries.count) > entries.count)
}

private let unreachable = URLError(.cannotConnectToHost)

@MainActor
final class FileBrowsingTests: XCTestCase {
    private func folder(_ box: FakeBox, path: String? = nil) -> FolderModel {
        FolderModel(projectName: "Atlas", root: nil, folder: path, api: box.api)
    }

    func testFoldersComeFirstAndEachHalfKeepsTheBoxOrder() async {
        let box = FakeBox()
        await box.set(listing: listing([entry("a.ts"), entry("src", "dir"), entry("b.ts"), entry("docs", "dir")]))
        let model = folder(box)
        await model.load()
        XCTAssertEqual(model.rows?.map(\.name), ["src", "docs", "a.ts", "b.ts"])
        XCTAssertEqual(model.rows?.map(\.isFolder), [true, true, false, false])
    }

    func testOnlyChangedAndAddedFilesAreMarked() async {
        let box = FakeBox()
        let sub = "\(root)/src"
        await box.set(
            listing: listing([entry("changed.ts", in: sub), entry("added.ts", in: sub), entry("new.ts", in: sub),
                              entry("same.ts", in: sub), entry("clash.ts", in: sub)]),
            status: FileGitStatus(ok: true, changes: ["src/changed.ts": "M", "src/added.ts": "A",
                                                      "src/new.ts": "?", "src/clash.ts": "!", "same.ts": "M"]))
        let model = folder(box, path: sub)
        await model.load()
        XCTAssertEqual(model.rows?.map(\.mark), [.changed, .added, .added, nil, nil])
        XCTAssertEqual(FileMark.changed.letter, "M")
        XCTAssertEqual(FileMark.added.letter, "A")
        XCTAssertEqual(FileMark.changed.spoken, "Changed")
        XCTAssertEqual(FileMark.added.spoken, "Added")
    }

    func testMarksStayWhenTheyCannotBeReadAgain() async {
        let box = FakeBox()
        await box.set(listing: listing([entry("a.ts")]), status: FileGitStatus(ok: true, changes: ["a.ts": "M"]))
        let model = folder(box)
        await model.load()
        await box.set(statusError: unreachable)
        await model.load()
        XCTAssertEqual(model.rows?.first?.mark, .changed)
        await box.set(status: FileGitStatus(ok: false, changes: nil))
        await model.load()
        XCTAssertEqual(model.rows?.first?.mark, .changed)
    }

    func testAnEmptyFolderSaysSo() async {
        let model = folder(FakeBox())
        XCTAssertTrue(model.isLoading)
        await model.load()
        XCTAssertFalse(model.isLoading)
        XCTAssertEqual(model.emptyLine, "This folder is empty.")
    }

    func testATruncatedFolderSaysHowManyAreNotShown() async {
        let box = FakeBox()
        await box.set(listing: listing([entry("a.ts")], total: 2001))
        let model = folder(box)
        await model.load()
        XCTAssertEqual(model.moreLine, "2000 more not shown")
    }

    func testAnUnreachableBoxSaysSoAndKeepsWhatWasShown() async {
        let box = FakeBox()
        await box.set(rootError: unreachable)
        let model = folder(box)
        await model.load()
        XCTAssertEqual(model.problem, FilesProblem(text: "Couldn’t open this folder: your box can’t be reached.", canRetry: true))
        XCTAssertNil(model.emptyLine)

        await box.set(listing: listing([entry("a.ts")]))
        await model.load()
        XCTAssertNil(model.problem)
        await box.set(listError: unreachable)
        await model.load()
        XCTAssertEqual(model.rows?.map(\.name), ["a.ts"])
        XCTAssertEqual(model.problem?.canRetry, true)
    }

    func testAnOldBoxAsksToBeUpdated() async {
        let box = FakeBox()
        await box.set(listError: MantaError.server("unknown rpc channel: fs:list"))
        let model = folder(box)
        await model.load()
        XCTAssertEqual(model.problem, FilesProblem(text: "Update your box to browse files.", canRetry: false))
    }

    func testAFolderTheBoxCannotReadSaysWhy() async {
        let box = FakeBox()
        let model = folder(box)
        for (reason, words) in [("permission", "no permission to read it."), ("missing", "it no longer exists."),
                                ("unavailable", "the box couldn’t read it.")] {
            await box.set(listing: FileListing(ok: false, reason: reason))
            await model.load()
            XCTAssertEqual(model.problem, FilesProblem(text: "Couldn’t open this folder: \(words)", canRetry: true))
        }
    }

    func testSearchLooksThroughTheProjectAndShowsWhereEachMatchIs() async {
        let box = FakeBox()
        await box.set(status: FileGitStatus(ok: true, changes: ["src/export/table.ts": "M"]),
                      hits: ["src/export/table.ts", "README.md", "src/tables/"])
        let model = folder(box, path: "\(root)/docs")
        await model.load()
        await model.search("ta")
        XCTAssertEqual(model.matches?.map(\.name), ["table.ts", "README.md", "tables"])
        XCTAssertEqual(model.matches?.map(\.detail), ["src/export", "Atlas", "src"])
        XCTAssertEqual(model.matches?.map(\.path), ["\(root)/src/export/table.ts", "\(root)/README.md", "\(root)/src/tables"])
        XCTAssertEqual(model.matches?.map(\.isFolder), [false, false, true])
        XCTAssertEqual(model.matches?.first?.mark, .changed)
    }

    func testNoMatchSaysSoAndClearingTheSearchBringsTheFolderBack() async {
        let model = folder(FakeBox())
        await model.load()
        await model.search("zzz")
        XCTAssertEqual(model.noMatchLine, "No file matches “zzz”.")
        await model.search("")
        XCTAssertNil(model.matches)
        XCTAssertNil(model.noMatchLine)
    }

    func testNoMatchNeverNamesASearchThatHasNotAnswered() async {
        let asked = Lines()
        let model = FolderModel(projectName: "Atlas", root: root, folder: nil, api: FilesAPI(
            root: { root }, list: { _ in listing([]) }, changes: { _ in FileGitStatus(ok: true) },
            find: { _, _ in
                await asked.noteNoMatchLine()
                return []
            }))
        asked.model = model
        await model.search("zzz")
        await model.search("zz")
        XCTAssertEqual(asked.seen, [nil, "No file matches “zzz”."])
        XCTAssertEqual(model.noMatchLine, "No file matches “zz”.")
    }

    func testAFailedSearchSaysSo() async {
        let box = FakeBox()
        let model = folder(box)
        await model.load()
        await box.set(findError: unreachable)
        await model.search("a")
        XCTAssertEqual(model.searchProblem, "Couldn’t search this folder: your box can’t be reached.")
        XCTAssertNil(model.noMatchLine)
    }

    func testThePathLineStartsAtTheHomeFolder() {
        XCTAssertEqual(FilesRules.shownPath("/home/dev/projects/atlas/src"), "~/projects/atlas/src")
        XCTAssertEqual(FilesRules.shownPath("/Users/dev/atlas"), "~/atlas")
        XCTAssertEqual(FilesRules.shownPath("/root/atlas"), "~/atlas")
        XCTAssertEqual(FilesRules.shownPath("/srv/atlas"), "/srv/atlas")
    }

    // MARK: The viewer

    private func viewer(_ name: String, bytes: [UInt8] = [], error: Error? = nil) async -> FileModel {
        let model = FileModel(path: "\(root)/\(name)", api: FileAPI(download: { _, destination, _ in
            if let error { throw error }
            try Data(bytes).write(to: destination)
        }))
        await model.load()
        return model
    }

    func testTextIsShownWithLineNumbers() async {
        let model = await viewer("a.ts", bytes: Array("one\r\n\ntwo\n".utf8))
        XCTAssertEqual(model.content, .text([FileLine(id: 0, number: 1, text: "one"), FileLine(id: 1, number: 2, text: ""),
                                             FileLine(id: 2, number: 3, text: "two")]))
        XCTAssertEqual(model.copyText, "one\r\n\ntwo\n")
        XCTAssertNotNil(model.shareURL)
    }

    func testAVeryLongLineIsCutIntoPiecesUnderOneNumber() {
        let lines = FileContent.lines(String(repeating: "x", count: 2500) + "\nend")
        XCTAssertEqual(lines.map(\.number), [1, nil, nil, 2])
        XCTAssertEqual(lines.map(\.text.count), [1000, 1000, 500, 3])
    }

    func testMarkdownIsRenderedAndAVeryLongOneShowsItsSource() async {
        let model = await viewer("README.md", bytes: Array("# Pricing".utf8))
        XCTAssertEqual(model.content, .markdown("# Pricing"))
        let long = await viewer("BIG.md", bytes: [UInt8](repeating: 97, count: 50_001))
        guard case .text = long.content else { return XCTFail("\(long.content)") }
    }

    func testImagesAndOtherPreviewableTypesAreNotReadAsText() async {
        let image = await viewer("shot.PNG", bytes: [137, 80, 0])
        XCTAssertEqual(image.content, .image)
        XCTAssertNil(image.copyText)
        let pdf = await viewer("a.pdf", bytes: [37, 80, 0])
        XCTAssertEqual(pdf.content, .preview)
    }

    func testABinaryFileSaysSoAndCanBeShared() async {
        for bytes: [UInt8] in [[1, 0, 2], [0xff, 0xfe, 0x41]] {
            let model = await viewer("data.bin", bytes: bytes)
            XCTAssertEqual(model.content, .binary)
            XCTAssertNil(model.copyText)
            XCTAssertNotNil(model.shareURL)
        }
    }

    func testAnEmptyFile() async {
        let model = await viewer("a.ts")
        XCTAssertEqual(model.content, .empty)
    }

    func testATooLargeFileSaysSoAndSharingFetchesAllOfIt() async {
        let limits = Recorder()
        let model = FileModel(path: "\(root)/big.log", api: FileAPI(download: { _, destination, limit in
            await limits.add(limit)
            if limit == FileModel.previewLimit { throw FileTooLarge(bytes: 30 * 1024 * 1024) }
            try Data("all".utf8).write(to: destination)
        }))
        await model.load()
        XCTAssertEqual(model.content, .tooLarge(30 * 1024 * 1024))
        XCTAssertNil(model.shareURL)
        let url = await model.fetchForSharing()
        XCTAssertEqual(url?.lastPathComponent, "big.log")
        XCTAssertNil(model.shareProblem)
        let asked = await limits.values
        XCTAssertEqual(asked, [Int64(26_214_400), Int64.max])
    }

    func testAFailedShareSaysWhy() async {
        let model = FileModel(path: "\(root)/big.log", api: FileAPI(download: { _, _, limit in
            if limit == FileModel.previewLimit { throw FileTooLarge(bytes: 1) }
            throw unreachable
        }))
        await model.load()
        let url = await model.fetchForSharing()
        XCTAssertNil(url)
        XCTAssertEqual(model.shareProblem, "Couldn’t share this file: your box can’t be reached.")
    }

    func testAFileThatCannotBeFetchedSaysWhy() async {
        for (error, words): (Error, String) in [
            (unreachable, "your box can’t be reached."), (MantaError.server("permission denied"), "no permission to read it."),
            (MantaError.server("not found"), "it no longer exists."),
            (MantaError.server("not a file"), "it isn’t a file."), (MantaError.server("file unavailable"), "file unavailable"),
        ] {
            let model = await viewer("a.ts", error: error)
            XCTAssertEqual(model.content, .failed("Couldn’t open this file: \(words)"))
        }
    }

    func testALinkInAMarkdownFile() {
        let from = "\(root)/docs/guide.md"
        func target(_ link: String) -> FileLink { FileLink.of(URL(string: link)!, from: from) }
        XCTAssertEqual(target("https://example.com/a"), .web)
        XCTAssertEqual(target("setup.md#step-2"), .file("\(root)/docs/setup.md"))
        XCTAssertEqual(target("../src/a%20b.ts"), .file("\(root)/src/a b.ts"))
        XCTAssertEqual(target("/etc/hosts"), .file("/etc/hosts"))
        XCTAssertEqual(target("#step-2"), .unsupported("#step-2"))
        XCTAssertEqual(target("ssh://box"), .unsupported("ssh://box"))
    }
}

@MainActor
private final class Lines {
    var model: FolderModel?
    private(set) var seen: [String?] = []
    func noteNoMatchLine() { seen.append(model?.noMatchLine) }
}

private actor Recorder {
    private(set) var values: [Int64] = []
    func add(_ value: Int64) { values.append(value) }
}
