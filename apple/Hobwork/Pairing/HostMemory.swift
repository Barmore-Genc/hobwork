import Foundation

/// The host a hob app last showed, kept across launches, so signing out or switching hosts
/// while the app was closed still clears what the old host left on widgets and cards.
struct HostMemory {
    struct Departure: Equatable {
        /// Nil for an app that never stored its host.
        var old: URL?
    }

    var defaults: UserDefaults = .standard
    private static let key = "lastPairedHost"

    /// Stores the current host, nil when signed out, and says whether one was left behind.
    func update(_ host: URL?) -> Departure? {
        let last = defaults.string(forKey: Self.key)
        let current = host?.absoluteString ?? ""
        defaults.set(current, forKey: Self.key)
        // A version before this one stored nothing: signed out may mean it left content.
        guard let last else { return host == nil ? Departure(old: nil) : nil }
        guard !last.isEmpty, last != current else { return nil }
        return Departure(old: URL(string: last))
    }
}
