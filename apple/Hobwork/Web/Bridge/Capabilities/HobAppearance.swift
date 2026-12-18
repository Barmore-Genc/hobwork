import Foundation
import Observation

/// A hob app's appearance, from `app.appearance` and `app.setAppearance`.
enum HobAppearance: String, CaseIterable, Sendable {
    /// Follow the phone.
    case system
    case light
    case dark
}

/// A hob app's stored appearance: `hobAppearance` in `UserDefaults`, `system`, `light` or
/// `dark`. Dark when unset, since the hobs are designed dark.
@MainActor
@Observable
final class HobAppearanceSetting {
    static let key = "hobAppearance"

    var mode: HobAppearance {
        didSet { defaults.set(mode.rawValue, forKey: Self.key) }
    }

    @ObservationIgnored private let defaults: UserDefaults

    init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
        mode = defaults.string(forKey: Self.key).flatMap(HobAppearance.init(rawValue:)) ?? .dark
    }
}
