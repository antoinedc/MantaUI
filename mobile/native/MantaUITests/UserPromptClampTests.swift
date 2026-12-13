import XCTest
@testable import MantaUI

// A long user prompt is clamped to four lines with a Show more / Show less toggle.
// The decisions are pure (UserPromptClamp). Where "expanded" lives (a store keyed by the
// row's stable id, so a recycled cell does not forget it) is in TranscriptViewHelperTests.

final class UserPromptClampTests: XCTestCase {

    func testTheClampIsFourLines() {
        XCTAssertEqual(UserPromptClamp.lineLimit, 4)
    }

    func testEveryCollapsedPromptIsMeasuredWhateverItsLengthOrLineBreaks() {
        // The clamp cuts at four laid-out lines. A short prompt can run past them — Unicode line separators, or an
        // accessibility text size — so only an expanded prompt (nothing hidden) skips the measuring.
        XCTAssertTrue(UserPromptClamp.measuresFullHeight(expanded: false))
        XCTAssertFalse(UserPromptClamp.measuresFullHeight(expanded: true))
    }

    func testAShortPromptMeasuredPastFourLinesOffersTheToggle() {
        // "a\u{2028}b\u{2028}c\u{2028}d\u{2028}e" is nine characters on five lines; at 15pt with a 22.5pt line
        // that is 112.5pt against the four-line clamp's 90.
        XCTAssertTrue(UserPromptClamp.overflows(fullHeight: 112.5, visibleHeight: 90))
        // An accessibility size wraps 20 characters onto five 60pt lines against a clamp of four.
        XCTAssertTrue(UserPromptClamp.overflows(fullHeight: 300, visibleHeight: 240))
        XCTAssertTrue(UserPromptClamp.showsToggle(expanded: false, overflows: true))
    }

    func testOverflowIsTheWholeTextBeingTallerThanWhatIsShown() {
        XCTAssertTrue(UserPromptClamp.overflows(fullHeight: 160, visibleHeight: 90))
        // Four lines or fewer: the two measure the same, within a point of rounding.
        XCTAssertFalse(UserPromptClamp.overflows(fullHeight: 90, visibleHeight: 90))
        XCTAssertFalse(UserPromptClamp.overflows(fullHeight: 90.8, visibleHeight: 90))
        // Nothing is measured yet: no toggle rather than a flash of one.
        XCTAssertFalse(UserPromptClamp.overflows(fullHeight: 160, visibleHeight: 0))
        XCTAssertFalse(UserPromptClamp.overflows(fullHeight: 0, visibleHeight: 0))
    }

    func testShortPromptsShowNoToggleAndAnExpandedOneAlwaysDoes() {
        XCTAssertFalse(UserPromptClamp.showsToggle(expanded: false, overflows: false))
        XCTAssertTrue(UserPromptClamp.showsToggle(expanded: false, overflows: true))
        XCTAssertTrue(UserPromptClamp.showsToggle(expanded: true, overflows: false))
        XCTAssertTrue(UserPromptClamp.showsToggle(expanded: true, overflows: true))
    }

    func testToggleLabels() {
        XCTAssertEqual(UserPromptClamp.toggleLabel(expanded: false), "Show more")
        XCTAssertEqual(UserPromptClamp.toggleLabel(expanded: true), "Show less")
    }
}
