import Foundation

/// What waits for one host, or was allowed on it, is put aside while another is selected,
/// so nothing reaches the wrong host and nothing is lost on the way back.
enum HostStash {
    /// Events not sent yet, and the answers to hobs' permission questions.
    static let keys = ["pendingDeviceEvents", "bridgePermissions"]

    /// Keeps `old`'s values aside and brings back `new`'s. A nil `old` keeps nothing, for
    /// a host that was signed out of.
    static func swap(from old: URL?, to new: URL, defaults: UserDefaults = .standard) {
        for key in keys {
            if let old { defaults.set(defaults.object(forKey: key), forKey: name(key, old)) }
            defaults.set(defaults.object(forKey: name(key, new)), forKey: key)
            defaults.removeObject(forKey: name(key, new))
        }
    }

    static func name(_ key: String, _ host: URL) -> String {
        "\(key)@\(host.absoluteString)"
    }
}
