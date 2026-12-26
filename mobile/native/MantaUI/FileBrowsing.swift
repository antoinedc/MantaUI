import Foundation
#if canImport(Combine)
import Combine
#endif

// ===========================================================================
// A project's Files, read-only: one folder per screen, search, and a viewer.
// Nothing here writes on the box. Foundation-only, unit-tested on Linux.
// ===========================================================================

/// One entry of `fs:list`.
struct FileEntry: Decodable, Equatable, Sendable {
    var name: String
    var abs: String
    /// `file` or `dir`.
    var kind: String
}

/// The `fs:list` reply: the entries, or `ok: false` with the box's reason.
struct FileListing: Decodable, Equatable, Sendable {
    var ok: Bool
    var reason: String?
    var entries: [FileEntry]?
    var total: Int?
    var truncated: Bool?
}

/// The `fs:git-status` reply: badges by path relative to the asked folder.
struct FileGitStatus: Decodable, Equatable, Sendable {
    var ok: Bool
    var changes: [String: String]?
}

enum FileMark: Equatable, Sendable {
    case changed, added

    /// `?` is a file git doesn't track yet, so a new one. `!` (conflict) has no mark on the phone.
    init?(badge: String?) {
        switch badge {
        case "M": self = .changed
        case "A", "?": self = .added
        default: return nil
        }
    }

    var letter: String { self == .changed ? "M" : "A" }
    var spoken: String { self == .changed ? "Changed" : "Added" }
}

/// A row of a folder or of the search results.
struct FileRow: Equatable, Sendable, Identifiable {
    var name: String
    var path: String
    var isFolder: Bool
    var mark: FileMark?
    /// A search match: the folder it is in.
    var detail: String?
    var id: String { path }
}

struct FilesProblem: Equatable, Sendable {
    var text: String
    var canRetry: Bool
}

enum FilesRules {
    static func isOldBox(_ error: Error) -> Bool {
        if case MantaError.server(let message) = error { return message.contains("unknown rpc channel") }
        return false
    }

    static func words(_ error: Error) -> String {
        HomeErrors.isUnreachable(error) ? "your box can’t be reached." : HomeErrors.words(error)
    }

    static func folderReason(_ reason: String?) -> String {
        switch reason {
        case "permission": return "no permission to read it."
        case "missing", "not-file": return "it no longer exists."
        default: return "the box couldn’t read it."
        }
    }

    /// `/api/peek` answers with these literals.
    static func fileWords(_ error: Error) -> String {
        switch error as? MantaError {
        case .server("permission denied"): return "no permission to read it."
        case .server("not found"): return "it no longer exists."
        // A link to a folder lands here.
        case .server("not a file"): return "it isn’t a file."
        default: return words(error)
        }
    }

    static func relative(_ path: String, to root: String) -> String {
        path.hasPrefix(root + "/") ? String(path.dropFirst(root.count + 1)) : path
    }

    static func shownPath(_ path: String) -> String {
        path.replacingOccurrences(of: "^(/home/[^/]+|/Users/[^/]+|/root)(?=/|$)", with: "~", options: .regularExpression)
    }

    private static func mark(_ path: String, root: String, changes: [String: String]) -> FileMark? {
        FileMark(badge: changes[relative(path, to: root)])
    }

    /// Folders first; the box's order is kept within each half.
    static func rows(_ entries: [FileEntry], root: String, changes: [String: String]) -> [FileRow] {
        let rows = entries.map { entry in
            let isFolder = entry.kind == "dir"
            return FileRow(name: entry.name, path: entry.abs, isFolder: isFolder,
                           mark: isFolder ? nil : mark(entry.abs, root: root, changes: changes))
        }
        return rows.filter(\.isFolder) + rows.filter { !$0.isFolder }
    }

    /// `opencode:find-files` answers paths under the folder searched; a folder ends with `/`.
    static func matches(_ found: [String], root: String, projectName: String, changes: [String: String]) -> [FileRow] {
        found.map { hit in
            var trimmed = hit
            while trimmed.hasSuffix("/") { trimmed.removeLast() }
            let path = trimmed.hasPrefix("/") ? trimmed : "\(root)/\(trimmed)"
            let inside = relative(path, to: root)
            let parent = (inside as NSString).deletingLastPathComponent
            return FileRow(name: (path as NSString).lastPathComponent, path: path, isFolder: hit.hasSuffix("/"),
                           mark: mark(path, root: root, changes: changes),
                           detail: parent.isEmpty ? projectName : parent)
        }
    }
}

struct FilesAPI: Sendable {
    /// The project's folder on the box.
    var root: @Sendable () async throws -> String
    var list: @Sendable (_ folder: String) async throws -> FileListing
    var changes: @Sendable (_ root: String) async throws -> FileGitStatus
    var find: @Sendable (_ query: String, _ root: String) async throws -> [String]
}

/// One folder screen.
@MainActor
final class FolderModel {
    let projectName: String
    /// The project's folder; nil until the box has said.
    #if canImport(Combine)
    @Published private(set) var root: String?
    @Published private(set) var rows: [FileRow]?
    @Published private(set) var moreLine: String?
    @Published private(set) var problem: FilesProblem?
    /// nil: not searching, or no answer yet.
    @Published private(set) var matches: [FileRow]?
    @Published private(set) var searchProblem: String?
    #else
    private(set) var root: String?
    private(set) var rows: [FileRow]?
    private(set) var moreLine: String?
    private(set) var problem: FilesProblem?
    private(set) var matches: [FileRow]?
    private(set) var searchProblem: String?
    #endif

    /// nil: the project's own folder.
    private let folder: String?
    private let api: FilesAPI
    private var changes: [String: String] = [:]
    private var query = ""
    /// The search `matches` answers.
    private var answered = ""

    init(projectName: String, root: String?, folder: String?, api: FilesAPI) {
        self.projectName = projectName
        self.root = root
        self.folder = folder
        self.api = api
    }

    var path: String? { folder ?? root }
    var isLoading: Bool { rows == nil && problem == nil }
    var emptyLine: String? { rows?.isEmpty == true ? "This folder is empty." : nil }
    var noMatchLine: String? { matches?.isEmpty == true ? "No file matches “\(answered)”." : nil }

    /// What was shown stays until the new content is in hand.
    func load() async {
        do {
            let root: String
            if let known = self.root {
                root = known
            } else {
                root = try await api.root()
                self.root = root
            }
            let listing = try await api.list(folder ?? root)
            if Task.isCancelled { return }
            guard listing.ok, let entries = listing.entries else {
                problem = FilesProblem(text: "Couldn’t open this folder: \(FilesRules.folderReason(listing.reason))", canRetry: true)
                return
            }
            await readChanges(root)
            rows = FilesRules.rows(entries, root: root, changes: changes)
            let hidden = (listing.total ?? entries.count) - entries.count
            moreLine = listing.truncated == true && hidden > 0 ? "\(hidden) more not shown" : nil
            problem = nil
        } catch {
            if Task.isCancelled { return }
            problem = FilesRules.isOldBox(error)
                ? FilesProblem(text: "Update your box to browse files.", canRetry: false)
                : FilesProblem(text: "Couldn’t open this folder: \(FilesRules.words(error))", canRetry: true)
        }
    }

    /// Marks are extra: a folder outside git has none, and one that can't be read again keeps the last ones.
    private func readChanges(_ root: String) async {
        do {
            let status = try await api.changes(root)
            if status.ok { changes = status.changes ?? [:] }
        } catch {
            print("[files] change marks weren't read: \(error)")
        }
    }

    /// Looks through the whole project.
    func search(_ text: String) async {
        let text = text.trimmingCharacters(in: .whitespacesAndNewlines)
        if text != query { searchProblem = nil }
        query = text
        guard !text.isEmpty, let root else {
            matches = nil
            return
        }
        do {
            let found = try await api.find(text, root)
            if Task.isCancelled || query != text { return }
            answered = text
            matches = FilesRules.matches(found, root: root, projectName: projectName, changes: changes)
            searchProblem = nil
        } catch {
            if Task.isCancelled || query != text { return }
            matches = nil
            searchProblem = "Couldn’t search this folder: \(FilesRules.words(error))"
        }
    }
}

// MARK: - The viewer

/// One row of a text file: a line, or a further piece of a very long one.
struct FileLine: Equatable, Sendable, Identifiable {
    var id: Int
    var number: Int?
    var text: String
}

enum FileContent: Equatable, Sendable {
    case loading
    case text([FileLine])
    case markdown(String)
    case image
    /// A type the iPhone's own preview shows.
    case preview
    case binary
    case empty
    case tooLarge(Int64)
    case failed(String)

    private static let images: Set<String> = ["png", "jpg", "jpeg", "gif", "webp", "heic", "heif", "bmp", "tiff", "ico", "avif"]
    private static let previews: Set<String> = [
        "pdf", "mp4", "mov", "m4v", "mp3", "m4a", "wav", "doc", "docx", "xls", "xlsx", "ppt", "pptx",
        "pages", "numbers", "key", "rtf", "usdz",
    ]
    /// The desktop's rule: a longer Markdown file is shown as source.
    static let largeMarkdown = 50_000
    static let pieceLength = 1_000

    static func lines(_ text: String) -> [FileLine] {
        var parts = text.split(separator: "\n", omittingEmptySubsequences: false)
        // "\r\n" is one Character in Swift, so it doesn't split on "\n".
        if text.utf8.contains(13) { parts = text.replacingOccurrences(of: "\r\n", with: "\n").split(separator: "\n", omittingEmptySubsequences: false) }
        if parts.count > 1, parts.last?.isEmpty == true { parts.removeLast() }
        var out: [FileLine] = []
        out.reserveCapacity(parts.count)
        for (index, part) in parts.enumerated() {
            var rest = part
            var number: Int? = index + 1
            repeat {
                let piece = rest.prefix(pieceLength)
                out.append(FileLine(id: out.count, number: number, text: String(piece)))
                rest = rest[piece.endIndex...]
                number = nil
            } while !rest.isEmpty
        }
        return out
    }

    /// What a downloaded file is shown as, and the text Copy takes.
    static func read(_ url: URL) async throws -> (FileContent, String?) {
        let kind = url.pathExtension.lowercased()
        let size = try FileManager.default.attributesOfItem(atPath: url.path)[.size] as? Int
        if size == 0 { return (.empty, nil) }
        if images.contains(kind) { return (.image, nil) }
        if previews.contains(kind) { return (.preview, nil) }
        let data = try Data(contentsOf: url)
        guard !data.prefix(8 * 1024).contains(0), let text = String(data: data, encoding: .utf8) else { return (.binary, nil) }
        if (kind == "md" || kind == "markdown"), text.utf16.count <= largeMarkdown { return (.markdown(text), text) }
        return (.text(lines(text)), text)
    }
}

/// Where a link inside a Markdown file leads.
enum FileLink: Equatable, Sendable {
    case web
    case file(String)
    case unsupported(String)

    static func of(_ url: URL, from path: String) -> FileLink {
        let link = url.relativeString
        if let scheme = url.scheme?.lowercased() {
            return ["http", "https", "mailto"].contains(scheme) ? .web : .unsupported(link)
        }
        let bare = String(link.prefix { $0 != "#" && $0 != "?" })
        guard !bare.isEmpty else { return .unsupported(link) }
        let target = bare.removingPercentEncoding ?? bare
        let full = target.hasPrefix("/") ? target : (path as NSString).deletingLastPathComponent + "/" + target
        var parts: [Substring] = []
        for part in full.split(separator: "/") {
            if part == ".." { _ = parts.popLast() } else if part != "." { parts.append(part) }
        }
        return .file("/" + parts.joined(separator: "/"))
    }
}

struct FileTooLarge: Error, Equatable {
    var bytes: Int64
}

struct FileAPI: Sendable {
    /// Streams the file to `destination`; throws `FileTooLarge` past `limit`.
    var download: @Sendable (_ path: String, _ destination: URL, _ limit: Int64) async throws -> Void
}

/// The viewer of one file. Its local copy goes when the screen is let go.
@MainActor
final class FileModel {
    nonisolated static var previewLimit: Int64 { TranscriptMediaGeometry.maxPreviewBytes }

    let path: String
    #if canImport(Combine)
    @Published private(set) var content: FileContent = .loading
    @Published private(set) var shareURL: URL?
    @Published private(set) var sharing = false
    @Published private(set) var shareProblem: String?
    #else
    private(set) var content: FileContent = .loading
    private(set) var shareURL: URL?
    private(set) var sharing = false
    private(set) var shareProblem: String?
    #endif
    private(set) var copyText: String?

    private let api: FileAPI
    private let directory = FileManager.default.temporaryDirectory
        .appendingPathComponent("project-files", isDirectory: true)
        .appendingPathComponent(UUID().uuidString, isDirectory: true)

    init(path: String, api: FileAPI) {
        self.path = path
        self.api = api
    }

    deinit {
        // Best-effort: the system clears the temporary folder too.
        try? FileManager.default.removeItem(at: directory)
    }

    var name: String { (path as NSString).lastPathComponent }

    func load() async {
        // Coming back to the screen keeps what is there; a failure is read again.
        switch content {
        case .loading, .failed: break
        default: return
        }
        content = .loading
        do {
            let url = try await fetch(limit: Self.previewLimit)
            let (read, text) = try await FileContent.read(url)
            copyText = text
            shareURL = url
            content = read
        } catch let error as FileTooLarge {
            content = .tooLarge(error.bytes)
        } catch {
            if Task.isCancelled { return }
            content = .failed("Couldn’t open this file: \(FilesRules.fileWords(error))")
        }
    }

    /// Share for a file too large to show: all of it is fetched first. nil: `shareProblem` says why.
    func fetchForSharing() async -> URL? {
        if let shareURL { return shareURL }
        sharing = true
        shareProblem = nil
        defer { sharing = false }
        do {
            let url = try await fetch(limit: .max)
            shareURL = url
            return url
        } catch {
            if !Task.isCancelled { shareProblem = "Couldn’t share this file: \(FilesRules.fileWords(error))" }
            return nil
        }
    }

    private func fetch(limit: Int64) async throws -> URL {
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let url = directory.appendingPathComponent(name)
        try await api.download(path, url, limit)
        return url
    }
}

#if canImport(Combine)
extension FolderModel: ObservableObject {}
extension FileModel: ObservableObject {}
#endif
