import Foundation

/// A key as `GET /api/devices/secrets` lists it. Hosts before key tests leave the test fields out.
struct HostKey: Codable, Equatable, Identifiable, Sendable {
    struct Assignment: Codable, Equatable, Sendable {
        var project: String
    }

    struct AllHobs: Codable, Equatable, Sendable {
        var envName: String
    }

    var id: Int
    var name: String
    var assignments: [Assignment]?
    var allHobs: AllHobs?
    var testUrl: String?
    /// ISO 8601.
    var lastTestedAt: String?
    /// `ok` or `failed`.
    var lastTestResult: String?
    var lastTestMessage: String?

    var apps: [String] { Array(Set((assignments ?? []).map(\.project))).sorted() }
    var usedByEveryApp: Bool { allHobs != nil }
    var testedAt: Date? { lastTestedAt.flatMap(ISODate.parse) }
    var testOK: Bool? { lastTestResult.map { $0 == "ok" } }
}

/// The words on the Keys screen.
enum KeyText {
    static func usedBy(_ apps: [String], allApps: Bool) -> String {
        if allApps { return "Used by every app" }
        if apps.isEmpty { return "Not used by any app" }
        return "Used by \(apps.joined(separator: ", "))"
    }

    static func tested(_ date: Date?, ok: Bool?, now: Date) -> String {
        guard let date else { return "Never tested" }
        let formatter = RelativeDateTimeFormatter()
        formatter.unitsStyle = .full
        let when = formatter.localizedString(for: date, relativeTo: now)
        switch ok {
        case true: return "Tested \(when), works"
        case false: return "Tested \(when), failed"
        case nil: return "Tested \(when)"
        }
    }

    static func removeMessage(appCount: Int, everyApp: Bool = false) -> String {
        if everyApp { return "Every app uses it and will stop working." }
        return appCount == 0 ? "No app uses it." : "\(appCount) \(appCount == 1 ? "app uses" : "apps use") it and will stop working."
    }
}
