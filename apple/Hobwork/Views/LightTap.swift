import SwiftUI

/// The light buzz for a switch that changed and for a question about removing something.
enum LightTap {
    /// A question buzzes when it comes up, not when it goes away.
    static func whenAsked(_ wasShown: Bool, _ isShown: Bool) -> SensoryFeedback? {
        isShown && !wasShown ? .impact(weight: .light) : nil
    }
}

extension View {
    func lightTap<Value: Equatable>(onChangeOf value: Value) -> some View {
        sensoryFeedback(.impact(weight: .light), trigger: value)
    }

    func lightTap(onAsking shown: Bool) -> some View {
        sensoryFeedback(trigger: shown) { LightTap.whenAsked($0, $1) }
    }
}
