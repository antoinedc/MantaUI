// ===========================================================================
// Settings the schema still lists for phones that have left the phone: they are
// set on the desktop. Foundation-only, unit-tested on Linux.
// ===========================================================================

enum SettingsOnPhone {
    /// Backup and restore, plugins, skill sources and references.
    private static let left: Set<String> = ["backupMobile", "pluginsListMobile", "skillRegistriesMobile", "referencesMobile"]

    static func shows(_ id: String) -> Bool { !left.contains(id) }
}
