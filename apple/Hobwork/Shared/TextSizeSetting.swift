import SwiftUI
#if os(iOS)
    import UIKit
#endif

/// The person's own text size for the Hobwork app and the hob apps, on top of the phone's.
/// Stored in the app group so every app follows it; nil means follow the phone.
struct TextSizeSetting: Equatable {
    static let key = "textSizeStep"

    /// Smallest to largest, the same twelve steps as the phone's Dynamic Type.
    static let steps: [DynamicTypeSize] = [
        .xSmall, .small, .medium, .large, .xLarge, .xxLarge, .xxxLarge,
        .accessibility1, .accessibility2, .accessibility3, .accessibility4, .accessibility5,
    ]
    static let percents = [82, 88, 94, 100, 112, 124, 135, 160, 190, 235, 275, 310]
    static let defaultIndex = 3

    /// Nil follows the phone.
    var index: Int?

    init(index: Int?) {
        self.index = index.map { min(max($0, 0), Self.steps.count - 1) }
    }

    static func stored(in defaults: UserDefaults = AppGroup.defaults) -> TextSizeSetting {
        let value = defaults.object(forKey: key) as? Int
        return TextSizeSetting(index: value)
    }

    func save(in defaults: UserDefaults = AppGroup.defaults) {
        if let index { defaults.set(index, forKey: Self.key) } else { defaults.removeObject(forKey: Self.key) }
    }

    var dynamicTypeSize: DynamicTypeSize? { index.map { Self.steps[$0] } }
    var percent: Int { Self.percents[index ?? Self.defaultIndex] }
    var canShrink: Bool { (index ?? Self.defaultIndex) > 0 }
    var canGrow: Bool { (index ?? Self.defaultIndex) < Self.steps.count - 1 }
    var isDefault: Bool { index == nil }

    /// "Text size 115%" or "Text size: phone's setting".
    var title: String { index == nil ? "Text size: phone's setting" : "Text size \(percent)%" }

    func smaller() -> TextSizeSetting { TextSizeSetting(index: (index ?? Self.defaultIndex) - 1) }
    func bigger() -> TextSizeSetting { TextSizeSetting(index: (index ?? Self.defaultIndex) + 1) }
    func reset() -> TextSizeSetting { TextSizeSetting(index: nil) }

    #if os(iOS)
        /// The category the page's text scale follows: the person's step, else the phone's.
        static func category(phone: UIContentSizeCategory, setting: TextSizeSetting) -> UIContentSizeCategory {
            guard let index = setting.index else { return phone }
            return categories[index]
        }

        static let categories: [UIContentSizeCategory] = [
            .extraSmall, .small, .medium, .large, .extraLarge, .extraExtraLarge, .extraExtraExtraLarge,
            .accessibilityMedium, .accessibilityLarge, .accessibilityExtraLarge,
            .accessibilityExtraExtraLarge, .accessibilityExtraExtraExtraLarge,
        ]
    #endif
}

extension View {
    /// Applies the person's text size when they set one. The view stays the same view either way,
    /// so the first press of A+ does not close an open sheet or screen.
    func appTextSize(_ setting: TextSizeSetting) -> some View {
        transformEnvironment(\.dynamicTypeSize) { size in
            if let chosen = setting.dynamicTypeSize { size = chosen }
        }
    }
}

/// Holds the setting for SwiftUI and tells the web page when it changes.
@MainActor
@Observable
final class TextSizeModel {
    static let shared = TextSizeModel()
    static let changed = Notification.Name("TextSizeModelChanged")

    var setting: TextSizeSetting {
        didSet {
            setting.save()
            NotificationCenter.default.post(name: Self.changed, object: nil)
        }
    }

    init() { setting = .stored() }

    /// Picks up a change another app made in the group.
    func reload() {
        let stored = TextSizeSetting.stored()
        if stored != setting { setting = stored }
    }
}

#if os(iOS)
    /// A-, A+ and Reset with the current size shown. The controls ignore the text size they
    /// change, so they stay the same size and under the finger.
    struct TextSizeControl: View {
        @Bindable var model: TextSizeModel = .shared

        var body: some View {
            VStack(spacing: 12) {
                Text(model.setting.title)
                    .font(.headline)
                    .monospacedDigit()
                    .frame(maxWidth: .infinity, minHeight: 44)
                    .accessibilityAddTraits(.isHeader)
                HStack(spacing: 12) {
                    button("A\u{2212}", label: "Smaller text", enabled: model.setting.canShrink) { $0.smaller() }
                    button("A+", label: "Bigger text", enabled: model.setting.canGrow) { $0.bigger() }
                    button("Reset", label: "Reset text size", enabled: !model.setting.isDefault) { $0.reset() }
                }
            }
            .dynamicTypeSize(.large)
        }

        private func button(
            _ text: String, label: String, enabled: Bool, change: @escaping (TextSizeSetting) -> TextSizeSetting
        ) -> some View {
            Button {
                model.setting = change(model.setting)
                UIImpactFeedbackGenerator(style: .light).impactOccurred()
                AccessibilityNotification.Announcement(model.setting.title).post()
            } label: {
                Text(text)
                    .font(.headline)
                    .frame(maxWidth: .infinity, minHeight: 44)
            }
            .buttonStyle(.bordered)
            .disabled(!enabled)
            .accessibilityLabel(label)
        }
    }
#endif
