import Foundation

/// What a widget last loaded, so it can keep showing it while the host can't be reached.
struct Cached<Value: Codable & Sendable>: Codable, Sendable {
    /// The host it came from: another pairing's content is never shown.
    var host: URL
    var at: Date
    var value: Value

    /// "Updated 3:14 PM", with the date when that was not today.
    static func updatedText(at: Date, now: Date, calendar: Calendar = .current) -> String {
        let today = calendar.isDate(at, inSameDayAs: now)
        return "Updated " + at.formatted(date: today ? .omitted : .abbreviated, time: .shortened)
    }
}

enum WidgetCache {
    private static let prefix = "widget-cache-"

    static func file<Value: Codable & Sendable>(_ name: String, in directory: URL = AppGroup.containerURL) -> SharedFile<Cached<Value>?> {
        SharedFile(url: directory.appending(path: "\(prefix)\(name).json"), empty: nil)
    }

    static func save<Value: Codable & Sendable>(_ value: Value, as name: String, host: URL, now: Date = .now, in directory: URL = AppGroup.containerURL) {
        let file: SharedFile<Cached<Value>?> = file(name, in: directory)
        file.update { $0 = Cached(host: host, at: now, value: value) }
    }

    static func load<Value: Codable & Sendable>(_ name: String, host: URL, in directory: URL = AppGroup.containerURL) -> Cached<Value>? {
        let file: SharedFile<Cached<Value>?> = file(name, in: directory)
        guard let cached = file.read(), cached.host == host else { return nil }
        return cached
    }

    /// For signing out.
    static func clear(in directory: URL = AppGroup.containerURL) {
        let names = (try? FileManager.default.contentsOfDirectory(atPath: directory.path)) ?? []
        for name in names where name.hasPrefix(prefix) {
            try? FileManager.default.removeItem(at: directory.appending(path: name))
        }
    }
}

extension WidgetContent {
    /// Old content says when it is from.
    func stale(since: Date, now: Date) -> WidgetContent {
        var content = self
        let updated = Cached<String>.updatedText(at: since, now: now)
        content.subtitle = [subtitle, updated].compactMap(\.self).joined(separator: " · ")
        content.refreshAt = nil
        return content
    }
}
