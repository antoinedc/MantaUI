import Foundation
import Markdown

// ===========================================================================
// Markdown the app draws must not fetch anything by itself. The renderer
// (MarkdownView) runs a raw HTML block in a web view with JavaScript on, imports
// inline HTML in tables and quotes (which loads its images) and downloads remote
// images as they are drawn; it offers no setting for the HTML. So the text is
// changed before it gets there, only where the renderer's own parser finds such
// a thing:
//   - the `<` that opens HTML is escaped, so the HTML reads as text;
//   - `![alt](https://…)` loses its `!` and is a link; inside a link, only its
//     text stays.
// Code blocks and code spans are not HTML to the parser, so they are untouched.
// Foundation and swift-markdown only, unit-tested on Linux.
// ===========================================================================

enum ProseSafety {
    /// `markdown` as it may be drawn. Text with nothing to change comes back as it was.
    static func safe(_ markdown: String) -> String {
        guard mayFetch(markdown) else { return markdown }
        // The parser ends a line at a lone "\r" too; columns are counted per line.
        var text = markdown.utf8.contains(13)
            ? markdown.replacingOccurrences(of: "\r\n", with: "\n").replacingOccurrences(of: "\r", with: "\n")
            : markdown
        // Escaping one opener can leave the lines after it as new HTML, hence the passes.
        for pass in 0..<8 {
            let found = find(in: text)
            if found.lost { break }
            if found.edits.isEmpty { return pass == 0 ? markdown : text }
            text = apply(found.edits, to: text)
        }
        // Something couldn't be placed: show all of it as code rather than draw it.
        return asCode(markdown)
    }

    /// Nothing in `markdown` is HTML or a remote image.
    static func isSafe(_ markdown: String) -> Bool {
        let found = find(in: markdown)
        return found.edits.isEmpty && !found.lost
    }

    @MainActor private static let drawn: NSCache<NSString, NSString> = {
        let cache = NSCache<NSString, NSString>()
        cache.countLimit = 200
        return cache
    }()

    /// `safe` for a view that is drawn again and again.
    @MainActor static func cached(_ markdown: String) -> String {
        guard mayFetch(markdown) else { return markdown }
        if let known = drawn.object(forKey: markdown as NSString) { return known as String }
        let out = safe(markdown)
        drawn.setObject(out as NSString, forKey: markdown as NSString)
        return out
    }

    /// Cheap: only text with `![` or a possible tag is parsed at all.
    private static func mayFetch(_ markdown: String) -> Bool {
        var previous: UInt8 = 0
        for byte in markdown.utf8 {
            if previous == UInt8(ascii: "!"), byte == UInt8(ascii: "[") { return true }
            if previous == UInt8(ascii: "<"), opensTag(byte) { return true }
            previous = byte
        }
        return false
    }

    fileprivate static func opensTag(_ byte: UInt8) -> Bool {
        switch byte {
        case UInt8(ascii: "a")...UInt8(ascii: "z"), UInt8(ascii: "A")...UInt8(ascii: "Z"),
             UInt8(ascii: "/"), UInt8(ascii: "!"), UInt8(ascii: "?"):
            return true
        default:
            return false
        }
    }

    private static func lines(_ text: String) -> [[UInt8]] {
        text.utf8.split(separator: 10, omittingEmptySubsequences: false).map { Array($0) }
    }

    private static func find(in text: String) -> Finder {
        var finder = Finder(lines: lines(text))
        // The same parser, with the same (default) options, as the renderer.
        finder.visit(Document(parsing: text))
        return finder
    }

    private static func apply(_ edits: [Edit], to text: String) -> String {
        var lines = lines(text)
        // From the end of each line, so earlier columns stay where they were.
        for edit in edits.sorted(by: { ($0.line, $0.start) > ($1.line, $1.start) }) {
            lines[edit.line].replaceSubrange(edit.start..<edit.end, with: edit.text.utf8)
        }
        return String(decoding: Array(lines.joined(separator: [10])), as: UTF8.self)
    }

    private static func asCode(_ markdown: String) -> String {
        var longest = 0
        var run = 0
        for character in markdown {
            run = character == "~" ? run + 1 : 0
            longest = max(longest, run)
        }
        let fence = String(repeating: "~", count: max(3, longest + 1))
        return "\(fence)\n\(markdown)\n\(fence)"
    }
}

/// Replaces the bytes `start..<end` of one line.
private struct Edit {
    var line: Int
    var start: Int
    var end: Int
    var text: String
}

private struct Finder: MarkupWalker {
    let lines: [[UInt8]]
    var edits: [Edit] = []
    /// A node was found but not where the parser said it is.
    var lost = false

    init(lines: [[UInt8]]) { self.lines = lines }

    private func position(_ location: SourceLocation?) -> (line: Int, column: Int)? {
        guard let location, lines.indices.contains(location.line - 1),
              location.column >= 1, location.column - 1 <= lines[location.line - 1].count else { return nil }
        return (location.line - 1, location.column - 1)
    }

    private func has(_ text: String, line: Int, at column: Int) -> Bool {
        lines[line].dropFirst(column).starts(with: text.utf8)
    }

    private mutating func escape(line: Int, at column: Int) {
        edits.append(Edit(line: line, start: column, end: column, text: "\\"))
    }

    mutating func visitInlineHTML(_ html: InlineHTML) {
        guard let start = position(html.range?.lowerBound), has("<", line: start.line, at: start.column) else {
            lost = true
            return
        }
        escape(line: start.line, at: start.column)
    }

    mutating func visitHTMLBlock(_ html: HTMLBlock) {
        // The block's end position isn't reliable inside a quote; its own text is.
        var raw = html.rawHTML.utf8.split(separator: 10, omittingEmptySubsequences: false)
        if raw.last?.isEmpty == true { raw.removeLast() }
        guard let first = html.range?.lowerBound.line else {
            lost = true
            return
        }
        let before = edits.count
        for (index, content) in raw.enumerated() {
            let line = first - 1 + index
            guard lines.indices.contains(line), lines[line].count >= content.count,
                  lines[line].suffix(content.count).elementsEqual(content) else {
                lost = true
                return
            }
            var column = lines[line].count - content.count
            while column < lines[line].count, lines[line][column] == 32 || lines[line][column] == 9 { column += 1 }
            if has("<", line: line, at: column), column + 1 < lines[line].count, ProseSafety.opensTag(lines[line][column + 1]) {
                escape(line: line, at: column)
            }
        }
        if edits.count == before { lost = true }
    }

    mutating func visitImage(_ image: Image) {
        let source = image.source ?? ""
        let scheme = source.lowercased()
        guard scheme.hasPrefix("http:") || scheme.hasPrefix("https:") else {
            descendInto(image)
            return
        }
        guard let start = position(image.range?.lowerBound), has("![", line: start.line, at: start.column) else {
            lost = true
            return
        }
        let alt = image.plainText.trimmingCharacters(in: .whitespacesAndNewlines)
        let label = Self.literal(alt.isEmpty ? source : alt)
        if Self.isInLink(image) {
            // A link can't hold a link: its text stays, and a tap goes where the link goes.
            guard let end = position(image.range?.upperBound), end.line == start.line, end.column > start.column else {
                lost = true
                return
            }
            edits.append(Edit(line: start.line, start: start.column, end: end.column, text: label))
            return
        }
        edits.append(Edit(line: start.line, start: start.column, end: start.column + 1, text: ""))
        if alt.isEmpty {
            edits.append(Edit(line: start.line, start: start.column + 2, end: start.column + 2, text: label))
        }
        descendInto(image)
    }

    private static func isInLink(_ markup: any Markup) -> Bool {
        var parent = markup.parent
        while let node = parent {
            if node is Link { return true }
            parent = node.parent
        }
        return false
    }

    /// `text` as Markdown that reads as itself.
    private static func literal(_ text: String) -> String {
        var out = ""
        for character in text {
            if character.isNewline { out += " "; continue }
            if character.isASCII, character.isPunctuation || character.isSymbol { out += "\\" }
            out.append(character)
        }
        return out
    }
}
