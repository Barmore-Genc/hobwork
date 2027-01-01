import SwiftUI

/// The family look for the iPhone apps (hob-family-design.md, section 5): sizes and the three shared pieces.
enum Family {
    static let cardRadius: CGFloat = 22
    static let buttonRadius: CGFloat = 12
    static let pagePadding: CGFloat = 16
    static let cardPadding: CGFloat = 16
    static let gap: CGFloat = 8
    static let minTap: CGFloat = 44
}

/// The one big button on a screen: 50 high, radius 12, the accent behind `OnAccent` text.
struct FamilyPrimaryButton: ButtonStyle {
    @Environment(\.isEnabled) private var isEnabled

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.headline)
            .foregroundStyle(Color("OnAccent"))
            // Where the button is only as wide as its words, they keep clear of its edges.
            .padding(.horizontal, 16)
            .frame(maxWidth: .infinity, minHeight: 50)
            .background(Color.accentColor, in: RoundedRectangle(cornerRadius: Family.buttonRadius, style: .continuous))
            .opacity(isEnabled ? (configuration.isPressed ? 0.8 : 1) : 0.4)
            .contentShape(.rect)
    }
}

/// Other full width buttons: 44 high, radius 12, a raised surface with accent text.
struct FamilySecondaryButton: ButtonStyle {
    @Environment(\.isEnabled) private var isEnabled

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.body.weight(.semibold))
            .foregroundStyle(Color.accentColor)
            .frame(maxWidth: .infinity, minHeight: Family.minTap)
            .background(Color.accentColor.opacity(0.16), in: RoundedRectangle(cornerRadius: Family.buttonRadius, style: .continuous))
            .opacity(isEnabled ? (configuration.isPressed ? 0.7 : 1) : 0.4)
            .contentShape(.rect)
    }
}

/// A tappable tile: dims and shrinks a little on touch down, springs back on release. Reduce Motion keeps the dim and drops the shrink.
struct FamilyTileButton: ButtonStyle {
    static let pressedScale: CGFloat = 0.98
    static let pressedOpacity: Double = 0.75

    static func scale(pressed: Bool, reduceMotion: Bool) -> CGFloat {
        pressed && !reduceMotion ? pressedScale : 1
    }

    static func opacity(pressed: Bool) -> Double { pressed ? pressedOpacity : 1 }

    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .scaleEffect(Self.scale(pressed: configuration.isPressed, reduceMotion: reduceMotion))
            .opacity(Self.opacity(pressed: configuration.isPressed))
            .animation(reduceMotion ? nil : .spring(duration: 0.25, bounce: 0.3), value: configuration.isPressed)
    }
}

#if canImport(UIKit)
extension View {
    /// A card or tile that is not a `List` row: the neon outline and a soft glow, dropped with Reduce Transparency or Increase Contrast.
    func familyCard() -> some View { modifier(FamilyCard()) }
}

private struct FamilyCard: ViewModifier {
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency
    @Environment(\.colorSchemeContrast) private var contrast

    func body(content: Content) -> some View {
        let quiet = reduceTransparency || contrast == .increased
        content
            .padding(Family.cardPadding)
            .background(Color(.secondarySystemGroupedBackground), in: RoundedRectangle(cornerRadius: Family.cardRadius, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: Family.cardRadius, style: .continuous).stroke(Color.accentColor.opacity(0.72), lineWidth: 1))
            .shadow(color: quiet ? .clear : Color.accentColor.opacity(0.3), radius: 8)
    }
}
#endif
