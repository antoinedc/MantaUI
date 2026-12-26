import XCTest
@testable import MantaUI

/// Markdown is drawn without fetching anything: the renderer would run raw HTML in a web view and load remote
/// images by itself. What must be true of the text handed to it.
final class ProseSafetyTests: XCTestCase {
    private func safe(_ markdown: String, file: StaticString = #filePath, line: UInt = #line) -> String {
        let out = ProseSafety.safe(markdown)
        XCTAssertTrue(ProseSafety.isSafe(out), "still HTML or a remote image: \(out)", file: file, line: line)
        return out
    }

    func testAScriptBlockIsShownAsText() {
        XCTAssertEqual(safe("<script>\nfetch('https://x.example')\n</script>"),
                       "\\<script>\nfetch('https://x.example')\n\\</script>")
    }

    func testAnImgBlockIsShownAsText() {
        XCTAssertEqual(safe("<p align=\"center\">\n  <img src=\"https://x.example/a.png\">\n</p>\n\nText"),
                       "\\<p align=\"center\">\n  \\<img src=\"https://x.example/a.png\">\n\\</p>\n\nText")
    }

    func testInlineHtmlIsShownAsTextWhereverItIs() {
        XCTAssertEqual(safe("a <img src=x> é <b>y</b>"), "a \\<img src=x> é \\<b>y\\</b>")
        XCTAssertEqual(safe("> quoted <img src=x>"), "> quoted \\<img src=x>")
        XCTAssertEqual(safe("| <img src=x> |\n|---|\n| é <br> |"), "| \\<img src=x> |\n|---|\n| é \\<br> |")
        XCTAssertEqual(safe("- item\n  more <i>z</i>"), "- item\n  more \\<i>z\\</i>")
        XCTAssertEqual(safe("# Title <sup>1</sup>"), "# Title \\<sup>1\\</sup>")
        // A tag to the parser; escaped, it reads the same.
        XCTAssertEqual(safe("Array<Int>"), "Array\\<Int>")
    }

    func testHtmlBlocksInsideQuotesAndListsAreShownAsText() {
        XCTAssertEqual(safe("> <script>\n> a()\n> </script>\n> after"), "> \\<script>\n> a()\n> \\</script>\n> after")
        XCTAssertEqual(safe("- <div>\n  hi\n  </div>"), "- \\<div>\n  hi\n  \\</div>")
    }

    func testARemoteImageBecomesALinkWithItsAltText() {
        XCTAssertEqual(safe("![Build](https://x.example/b.svg)"), "[Build](https://x.example/b.svg)")
        XCTAssertEqual(safe("see ![a](HTTPS://x.example/b.png) here"), "see [a](HTTPS://x.example/b.png) here")
        XCTAssertEqual(safe("!![a](http://x.example/b.png)"), "[a](http://x.example/b.png)")
    }

    func testARemoteImageWithNoAltTextBecomesALinkShowingItsAddress() {
        XCTAssertEqual(safe("![](https://x.example/b.png)"),
                       "[https\\:\\/\\/x\\.example\\/b\\.png](https://x.example/b.png)")
    }

    func testReferenceStyleImagesBecomeLinks() {
        XCTAssertEqual(safe("![Logo][l] ![l]\n\n[l]: https://x.example/l.png"),
                       "[Logo][l] [l]\n\n[l]: https://x.example/l.png")
    }

    func testImagesInTablesAndQuotesBecomeLinks() {
        XCTAssertEqual(safe("| ![a](https://x.example/1) |\n|---|\n> ![b](https://x.example/2)"),
                       "| [a](https://x.example/1) |\n|---|\n> [b](https://x.example/2)")
    }

    func testAnImageInsideALinkLeavesItsTextInTheLink() {
        XCTAssertEqual(safe("[![CI status](https://x.example/b.svg)](https://ci.example) ok"),
                       "[CI status](https://ci.example) ok")
    }

    func testCodeShowingHtmlOrImagesIsUnchanged() {
        for text in ["```html\n<script>a()</script>\n![x](https://x.example/a)\n```", "    <img src=x>",
                     "Use `<img src=x>` and `![x](https://x.example/a)`.", "~~~\n<div>\n~~~"] {
            XCTAssertEqual(safe(text), text)
        }
    }

    func testEverythingElseIsUnchanged() {
        for text in ["Plain **text**", "a < b and c <= d", "<https://x.example> and [l](https://x.example)",
                     "![local](docs/a.png)", "line\r\nwindows", "Already escaped \\<b>"] {
            XCTAssertEqual(ProseSafety.safe(text), text)
        }
    }

    func testALoneCarriageReturnEndsALine() {
        XCTAssertEqual(safe("a\r<img src=x>\r\nb"), "a\n\\<img src=x>\nb")
    }

    func testAwkwardInputNeverComesBackUnsafe() {
        for text in [
            "\t- <div>", "-\t<div>\n\t<img src=x>", "a\r\n<img src=x>\r\n\r\n![a](https://x.example/a)", "a\r<img src=x>",
            "text <span\nclass=\"a\">x</span>", "> a <img\n> src=x>", "<div>\n<div>\n    <img src=x>\n\n    <img>\n</div>",
            "[![multi\nline](https://x.example/a)](https://y.example)", "![![a](https://x.example/1)](https://x.example/2)",
            "\u{0}<img src=x> ![a](https://x.example/a)", "  - > nested\n    > <em>q</em> ![n](https://x.example/n)",
            "<!-- ![a](https://x.example/a) -->", "![a <b>](https://x.example/a)",
        ] {
            _ = safe(text)
        }
    }
}
