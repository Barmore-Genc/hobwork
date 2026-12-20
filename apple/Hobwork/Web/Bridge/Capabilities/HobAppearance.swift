import Foundation
import Observation
import SwiftUI

/// A hob app's appearance, from `app.appearance` and `app.setAppearance`.
enum HobAppearance: String, CaseIterable, Sendable {
    /// Follow the phone.
    case system
    case light
    case dark

    /// The choices in the order the person sees them.
    static let choices: [HobAppearance] = [.dark, .light, .system]

    var title: String {
        switch self {
        case .dark: "Dark"
        case .light: "Light"
        case .system: "Match phone"
        }
    }

    /// Nil follows the phone.
    var colorScheme: ColorScheme? {
        switch self {
        case .system: nil
        case .light: .light
        case .dark: .dark
        }
    }
}

/// A hob app's stored appearance: `hobAppearance` in `UserDefaults`, `system`, `light` or
/// `dark`. Dark when unset, since the hobs are designed dark.
@MainActor
@Observable
final class HobAppearanceSetting {
    static let key = "hobAppearance"
    /// The Hobwork app's own setting. Its hobs follow it through `prefers-color-scheme`.
    static let shared = HobAppearanceSetting()

    var mode: HobAppearance {
        didSet { defaults.set(mode.rawValue, forKey: Self.key) }
    }

    @ObservationIgnored private let defaults: UserDefaults

    init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
        mode = defaults.string(forKey: Self.key).flatMap(HobAppearance.init(rawValue:)) ?? .dark
    }
}
