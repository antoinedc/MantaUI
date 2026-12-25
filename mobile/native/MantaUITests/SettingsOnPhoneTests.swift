import XCTest
@testable import MantaUI

final class SettingsOnPhoneTests: XCTestCase {
    func testWhatLeftThePhoneIsNotListedAndTheRestStays() {
        for id in ["backupMobile", "pluginsListMobile", "skillRegistriesMobile", "referencesMobile"] {
            XCTAssertFalse(SettingsOnPhone.shows(id), id)
        }
        for id in ["forgeMobile", "updatesMobile", "accountsList", "alwaysShowUsage", "chatAutoAllow"] {
            XCTAssertTrue(SettingsOnPhone.shows(id), id)
        }
    }
}
