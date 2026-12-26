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
// A bare `<br>` is left: it loads nothing, and tables use it to break a line.
// Code blocks and code spans are not HTML to the parser, so they are untouched.
// Foundation and swift-markdown only, unit-tested on Linux.
// ===========================================================================

enum ProseSafety {
    /// `markdown` as it may be drawn: the very text that was checked, with "\n" line endings.
    static func safe(_ markdown: String) -> String {
        let checked = endingLinesAlike(markdown)
        guard mayFetch(checked) else { return checked }
        var text = checked
        // Escaping one opener can leave the lines after it as new HTML, hence the passes.
        for _ in 0..<8 {
            let found = find(in: text)
            if found.lost { break }
            if found.edits.isEmpty { return text }
            text = apply(found.edits, to: text)
        }
        // Something couldn't be placed: show all of it as code rather than draw it.
        return asCode(checked)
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
        guard markdown.utf8.contains(13) || mayFetch(markdown) else { return markdown }
        if let known = drawn.object(forKey: markdown as NSString) { return known as String }
        let out = safe(markdown)
        drawn.setObject(out as NSString, forKey: markdown as NSString)
        return out
    }

    /// "\r\n" and a lone "\r" become "\n". On bytes: as Characters, a line ending followed by a combining mark
    /// is not found, and the parser reads it all the same.
    private static func endingLinesAlike(_ text: String) -> String {
        guard text.utf8.contains(13) else { return text }
        var out: [UInt8] = []
        out.reserveCapacity(text.utf8.count)
        var afterReturn = false
        for byte in text.utf8 {
            if byte == 10, afterReturn {
                afterReturn = false
                continue
            }
            afterReturn = byte == 13
            out.append(afterReturn ? 10 : byte)
        }
        // swiftlint:disable:next optional_data_string_conversion
        return String(decoding: out, as: UTF8.self)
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
        // swiftlint:disable:next optional_data_string_conversion
        return String(decoding: Array(lines.joined(separator: [10])), as: UTF8.self)
    }

    private static func asCode(_ markdown: String) -> String {
        var longest = 0
        var run = 0
        for byte in markdown.utf8 {
            run = byte == UInt8(ascii: "~") ? run + 1 : 0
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

    /// Where `needle` is for a node the parser puts at `markup`'s start. On a line that continues a block,
    /// the parser counts the column as if the line began where the block's first line did, so the line's own
    /// indentation is put back; the nearest `needle` to that place is the node.
    private func place(of needle: some Collection<UInt8>, for markup: any Markup) -> (line: Int, column: Int)? {
        guard let location = markup.range?.lowerBound, lines.indices.contains(location.line - 1),
              !needle.isEmpty else { return nil }
        let line = location.line - 1
        let bytes = lines[line]
        var expected = location.column - 1
        if let block = Self.block(around: markup)?.range?.lowerBound, location.line > block.line {
            let start = bytes.firstIndex { $0 != 32 && $0 != 9 && $0 != UInt8(ascii: ">") } ?? 0
            expected += start - (block.column - 1)
        }
        // Outwards from there, so a long line full of tags isn't read from end to end for each of them.
        expected = min(max(expected, 0), bytes.count)
        for distance in 0...bytes.count {
            for column in [expected + distance, expected - distance]
            where bytes.indices.contains(column) && bytes[column...].starts(with: needle) && !isEscaped(column, in: bytes) {
                return (line, column)
            }
        }
        return nil
    }

    private func isEscaped(_ column: Int, in bytes: [UInt8]) -> Bool {
        bytes[..<column].reversed().prefix { $0 == UInt8(ascii: "\\") }.count % 2 == 1
    }

    private static func block(around markup: any Markup) -> (any Markup)? {
        var parent = markup.parent
        while let node = parent {
            if node is Paragraph || node is Heading || node is Table.Cell { return node }
            parent = node.parent
        }
        return nil
    }

    private mutating func escape(line: Int, at column: Int) {
        edits.append(Edit(line: line, start: column, end: column, text: "\\"))
    }

    mutating func visitInlineHTML(_ html: InlineHTML) {
        let raw = html.rawHTML.utf8
        // Loads nothing, and in a table cell the renderer makes it the line break it asks for.
        if ["<br>", "<br/>", "<br />"].contains(html.rawHTML.lowercased()) { return }
        guard let start = place(of: raw.prefix { $0 != 10 }, for: html) else {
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
        for (index, rawLine) in raw.enumerated() {
            // Only a line that opens with a tag: the rest becomes text with the first one.
            let content = rawLine.drop { $0 == 32 || $0 == 9 }
            let opener = content.prefix(2)
            guard opener.first == UInt8(ascii: "<"), opener.count == 2, let second = opener.last,
                  ProseSafety.opensTag(second) else { continue }
            let line = first - 1 + index
            guard lines.indices.contains(line), lines[line].count >= content.count,
                  lines[line].suffix(content.count).elementsEqual(content) else {
                lost = true
                return
            }
            escape(line: line, at: lines[line].count - content.count)
        }
        if edits.count == before { lost = true }
    }

    mutating func visitImage(_ image: Image) {
        let source = image.source ?? ""
        // On bytes: a combining mark after the colon would hide it from String's `hasPrefix`.
        // swiftlint:disable:next optional_data_string_conversion
        let scheme = String(decoding: source.utf8.prefix(6), as: UTF8.self).lowercased().utf8
        guard scheme.starts(with: "http:".utf8) || scheme.starts(with: "https:".utf8) else {
            descendInto(image)
            return
        }
        guard let start = place(of: "![".utf8, for: image) else {
            lost = true
            return
        }
        let alt = image.plainText.trimmingCharacters(in: .whitespacesAndNewlines)
        let label = Self.literal(alt.isEmpty ? source : alt)
        if Self.isInLink(image) {
            // A link can't hold a link: its text stays, and a tap goes where the link goes.
            // Its end is as far from its start as the parser says, wherever the start turned out to be.
            guard let range = image.range, range.lowerBound.line == range.upperBound.line else {
                lost = true
                return
            }
            let end = start.column + range.upperBound.column - range.lowerBound.column
            guard end > start.column, end <= lines[start.line].count,
                  [UInt8(ascii: ")"), UInt8(ascii: "]")].contains(lines[start.line][end - 1]) else {
                lost = true
                return
            }
            edits.append(Edit(line: start.line, start: start.column, end: end, text: label))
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
