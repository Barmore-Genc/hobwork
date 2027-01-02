import Foundation

/// The rows of the Settings screen in their one order, with the words each answers to in
/// the search field.
enum SettingsItem: CaseIterable {
    case appearance, textSize
    case notifications
    case alarms, focus, nfc, health, faceID, hobPermissions, permissions
    case connection, keys, siri
    case support, privacy, whatsNew, licenses, exportData, version
    case signOut

    enum Group: Int, CaseIterable {
        case appearance, notifications, app, connections, help, dangerZone
    }

    /// Everything a system permission governs: one row on the Settings page, one page behind it.
    static let permissionPage: [SettingsItem] = [.notifications, .alarms, .focus, .nfc, .health, .permissions]

    /// The rows of the About section.
    static let about: [SettingsItem] = [.whatsNew, .licenses, .exportData, .version]

    var group: Group {
        switch self {
        case .appearance, .textSize: .appearance
        case .notifications: .notifications
        case .alarms, .focus, .nfc, .health, .faceID, .hobPermissions, .permissions: .app
        case .connection, .keys, .siri: .connections
        case .support, .privacy, .whatsNew, .licenses, .exportData, .version: .help
        case .signOut: .dangerZone
        }
    }

    var title: String {
        switch self {
        case .appearance: "Appearance"
        case .textSize: "Text size"
        case .notifications: "Notifications"
        case .alarms: "Alarms and timers"
        case .focus: "Focus"
        case .nfc: "NFC"
        case .health: "Health"
        case .faceID: "Require Face ID"
        case .hobPermissions: "Hob Permissions"
        case .permissions: "Permissions"
        case .connection: "Connection"
        case .keys: "Keys"
        case .siri: "Siri Shortcuts"
        case .support: "Support"
        case .privacy: "Privacy policy"
        case .whatsNew: "What's New"
        case .licenses: "Licenses"
        case .exportData: "Export My Data"
        case .version: "Version"
        case .signOut: "Sign Out"
        }
    }

    var keywords: [String] {
        switch self {
        case .appearance: ["theme", "dark", "light", "match phone", "mode", "night", "color"]
        case .textSize: ["font", "bigger", "smaller", "appearance", "reset"]
        case .notifications: ["alerts", "push", "banners"]
        case .alarms: ["alarm", "timer", "clock", "silent"]
        case .focus: ["do not disturb", "label", "filter"]
        case .nfc: ["tag", "scan"]
        case .health: ["steps", "sleep", "heart"]
        case .faceID: ["face", "lock", "biometric", "passcode", "privacy"]
        case .hobPermissions: ["camera", "clipboard", "allow", "ask", "permission"]
        case .permissions: ["camera", "photos", "microphone", "location", "face id", "live activities", "background", "allow", "settings"]
        case .connection: ["host", "address", "device name", "reconnect", "server", "add host", "switch"]
        case .keys: ["key", "token", "secret", "api"]
        case .siri: ["shortcuts", "voice", "open a hob"]
        case .support: ["help", "contact", "email"]
        case .privacy: ["policy", "data", "help"]
        case .whatsNew: ["release notes", "changes", "update", "about"]
        case .licenses: ["open source", "legal", "about"]
        case .exportData: ["download", "save", "backup", "file", "about"]
        case .version: ["build", "about", "copy", "number"]
        case .signOut: ["log out", "logout", "remove device", "disconnect"]
        }
    }

    func matches(_ query: String) -> Bool {
        let needle = query.trimmingCharacters(in: .whitespacesAndNewlines)
        if needle.isEmpty { return true }
        return ([title] + keywords).contains { $0.localizedStandardContains(needle) }
    }

    /// The rows to show: those this build has, and those that need a connected host only with one.
    static func visible(query: String, paired: Bool) -> [SettingsItem] {
        allCases.filter { item in
            guard item.matches(query) else { return false }
            switch item {
            case .connection, .siri, .signOut: return paired && item.isOnThisPlatform
            default: return item.isOnThisPlatform
            }
        }
    }

    var isOnThisPlatform: Bool {
        #if os(iOS)
            true
        #else
            switch self {
            case .textSize, .alarms, .nfc, .health, .faceID, .keys, .siri: false
            default: true
            }
        #endif
    }
}
