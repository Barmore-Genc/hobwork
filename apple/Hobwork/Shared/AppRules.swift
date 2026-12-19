import Foundation

/// Small decisions the app makes, kept apart so tests reach them.
enum AppRules {
    /// Whether the app should load again: the network came back while a page shows an error.
    static func shouldRetry(wasOffline: Bool, isOnline: Bool, hasError: Bool) -> Bool {
        wasOffline && isOnline && hasError
    }

    /// The app lock covers the app after a minute away.
    static func needsLock(enabled: Bool, secondsAway: TimeInterval) -> Bool {
        enabled && secondsAway >= 60
    }
}
