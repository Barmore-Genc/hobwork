import ActivityKit
import AppIntents
import SwiftUI
import WidgetKit

/// A hob's Live Activity, on the Lock Screen and in the Dynamic Island.
struct HobLiveActivity: Widget {
    var body: some WidgetConfiguration {
        ActivityConfiguration(for: HobworkActivityAttributes.self) { context in
            HobActivityView(attributes: context.attributes, state: context.state)
                .padding()
                .widgetURL(HobLink(hob: context.attributes.hob, path: context.state.open)?.url)
        } dynamicIsland: { context in
            let state = context.state
            let tint = Color(hex: state.tint) ?? .accentColor
            return DynamicIsland {
                // The island is 160 points high. The subtitle sits beside the icon so the
                // buttons below are never pushed past the bottom edge.
                DynamicIslandExpandedRegion(.leading) {
                    HStack(spacing: 6) {
                        HobActivityBadge(state: state, pictureSize: 28)
                        HobActivitySubtitle(state: state)
                            .font(.caption)
                            .foregroundStyle(.secondary)
                            .lineLimit(2)
                            .minimumScaleFactor(0.8)
                    }
                    .padding(.leading, 6)
                    .dynamicTypeSize(...ActivityFit.largestInIsland)
                }
                DynamicIslandExpandedRegion(.trailing) {
                    HobActivityFigure(state: state)
                        .font(.title3.monospacedDigit())
                        .frame(maxWidth: 110, alignment: .trailing)
                        .padding(.trailing, 6)
                        .dynamicTypeSize(...ActivityFit.largestInIsland)
                }
                DynamicIslandExpandedRegion(.bottom) {
                    VStack(alignment: .leading, spacing: 4) {
                        // The whole width, so a long title is not cut beside empty space.
                        Text(state.title)
                            .font(.headline)
                            .lineLimit(2)
                            .minimumScaleFactor(0.7)
                            .frame(maxWidth: .infinity, alignment: .leading)
                        HobActivityProgress(state: state, tint: tint)
                        HobActivityButton(attributes: context.attributes, state: state, tint: tint)
                    }
                    .dynamicTypeSize(...ActivityFit.largestInIsland)
                }
            } compactLeading: {
                HobActivityBadge(state: state)
            } compactTrailing: {
                HobActivityCompactTrailing(state: state, tint: tint)
            } minimal: {
                HobActivityMinimal(state: state, tint: tint)
            }
            .keylineTint(tint)
            .widgetURL(HobLink(hob: context.attributes.hob, path: state.open)?.url)
        }
    }
}

/// The figure, or where the island is narrow (landscape) a short value or a ring that fits a
/// 28 pt circle. With neither, nothing: the icon on the leading side says which activity.
struct HobActivityCompactTrailing: View {
    let state: HobworkActivityAttributes.ContentState
    let tint: Color

    var body: some View {
        if #available(iOS 27.0, *) {
            LimitedWidthReader { limited in
                if limited { narrow } else { wide }
            }
        } else {
            wide
        }
    }

    private var wide: some View {
        HobActivityFigure(state: state, compact: true)
            .monospacedDigit()
            .frame(maxWidth: 64)
    }

    @ViewBuilder private var narrow: some View {
        switch HobIslandShape(state: state) {
        case .short(let value):
            // One line, smaller when it must be ("100%"): a fixed size neither wraps nor cuts.
            ViewThatFits(in: .horizontal) {
                Text(value).font(.caption2.monospacedDigit()).fixedSize()
                Text(value).font(.caption2.monospacedDigit()).textScale(.secondary).fixedSize()
            }
            .frame(maxWidth: 28)
        case .ring: HobActivityRing(state: state, tint: tint) { EmptyView() }
        case .icon: EmptyView()
        }
    }
}

@available(iOS 27.0, *)
private struct LimitedWidthReader<Content: View>: View {
    @Environment(\.isDynamicIslandLimitedInWidth) private var limited
    @ViewBuilder let content: (Bool) -> Content

    var body: some View { content(limited) }
}

/// The smallest view: the icon, with a ring around it when there is progress to show.
struct HobActivityMinimal: View {
    let state: HobworkActivityAttributes.ContentState
    let tint: Color

    var body: some View {
        if HobIslandShape.hasProgress(state) {
            HobActivityRing(state: state, tint: tint) { icon.font(.caption2) }
        } else {
            icon
        }
    }

    private var icon: some View {
        Image(hobIcon: state.icon ?? "circle.fill")
            .foregroundStyle(tint)
    }
}

struct HobActivityRing<Center: View>: View {
    let state: HobworkActivityAttributes.ContentState
    let tint: Color
    @ViewBuilder let center: () -> Center

    var body: some View {
        Group {
            if let progress = state.progress {
                ProgressView(value: min(max(progress, 0), 1)) {
                    EmptyView()
                } currentValueLabel: {
                    center()
                }
            } else if let start = state.startDate, let end = state.endDate, start < end {
                ProgressView(timerInterval: start ... end, countsDown: false) {
                    EmptyView()
                } currentValueLabel: {
                    center()
                }
            }
        }
        .progressViewStyle(.circular)
        .tint(tint)
        .frame(width: 24, height: 24)
    }
}

extension HobIslandShape {
    init(state: HobworkActivityAttributes.ContentState) {
        self.init(
            value: state.value, progress: state.progress, start: state.startDate, end: state.endDate,
            stillRunning: state.stillRunning)
    }

    static func hasProgress(_ state: HobworkActivityAttributes.ContentState) -> Bool {
        hasProgress(
            progress: state.progress, start: state.startDate, end: state.endDate, stillRunning: state.stillRunning)
    }
}

struct HobActivityView: View {
    let attributes: HobworkActivityAttributes
    let state: HobworkActivityAttributes.ContentState

    var body: some View {
        FittingActivity { fit in
            layout(title: fit.titleLines, subtitle: fit.subtitleLines)
        }
    }

    private func layout(title titleLines: Int, subtitle subtitleLines: Int) -> some View {
        let tint = Color(hex: state.tint) ?? .accentColor
        return VStack(alignment: .leading, spacing: 8) {
            // The title has the whole width; the figure shares the line below with the subtitle.
            HStack(spacing: 10) {
                HobActivityBadge(state: state, pictureSize: 28)
                    .font(.title3)
                Text(state.title)
                    .font(.headline)
                    .lineLimit(titleLines)
                    .minimumScaleFactor(0.8)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                HobActivitySubtitle(state: state)
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
                    .lineLimit(subtitleLines)
                Spacer(minLength: 8)
                HobActivityFigureLabel(state: state)
                    .font(.caption)
                    .foregroundStyle(.secondary)
                HobActivityFigure(state: state)
                    .font(.title2.monospacedDigit().weight(.semibold))
                    // A timer takes all the width it is offered, which left the subtitle none.
                    .frame(maxWidth: 130, alignment: .trailing)
            }
            HobActivityProgress(state: state, tint: tint)
            HobActivityButton(attributes: attributes, state: state, tint: tint)
        }
    }
}

/// The picture where there is room for it, else the icon, or the swatches as dots.
struct HobActivityBadge: View {
    let state: HobworkActivityAttributes.ContentState
    var pictureSize: CGFloat?

    var body: some View {
        if let pictureSize, let picture = state.picture {
            Image(uiImage: picture)
                .resizable()
                .scaledToFit()
                .frame(width: pictureSize, height: pictureSize)
                .clipShape(RoundedRectangle(cornerRadius: pictureSize / 6))
        } else if let icon = state.icon {
            Image(hobIcon: icon)
                .foregroundStyle(Color(hex: state.tint) ?? .accentColor)
        } else if let swatches = state.swatches, !swatches.isEmpty {
            SwatchDots(colors: swatches, size: 10)
        }
    }
}

extension HobworkActivityAttributes.ContentState {
    var picture: UIImage? {
        image.flatMap { Data(base64Encoded: $0) }.flatMap { UIImage(data: $0) }
    }
}

extension Image {
    /// A hob's icon: one of the symbols in the widget's asset catalog, else an SF Symbol.
    init(hobIcon name: String) {
        if Self.hobSymbols.contains(name) {
            self.init(name)
        } else {
            self.init(systemName: name)
        }
    }

    private static let hobSymbols: Set<String> = ["printer3d"]
}

struct HobActivitySubtitle: View {
    let state: HobworkActivityAttributes.ContentState

    var body: some View {
        if state.stillRunning == true, let end = state.endDate {
            Text("Still running, ends \(end, style: .time)")
        } else if let subtitle = state.subtitle {
            // A number and its unit stay on one line.
            Text(subtitle.replacingOccurrences(of: " °", with: "\u{00a0}°"))
        }
    }
}

/// The big text: the hob's value, or a countdown to `endsAt`. Past the time iOS keeps an
/// activity updating, a countdown would be wrong, so it shows the end time instead.
struct HobActivityFigure: View {
    let state: HobworkActivityAttributes.ContentState
    var compact = false

    var body: some View {
        if let value = state.value {
            Text(value)
                .lineLimit(2)
                .minimumScaleFactor(0.8)
                .multilineTextAlignment(.trailing)
        } else if state.countsUp == true, let start = state.startDate {
            Text(start, style: .timer)
                .multilineTextAlignment(.trailing)
        } else if let end = state.endDate {
            if state.stillRunning == true {
                Text(end, style: .time)
            } else {
                Text(timerInterval: min(Date.now, end) ... end, countsDown: true)
                    .multilineTextAlignment(.trailing)
            }
        } else if compact, let icon = state.icon {
            Image(hobIcon: icon)
        }
    }
}

struct HobActivityFigureLabel: View {
    let state: HobworkActivityAttributes.ContentState

    var body: some View {
        if state.value != nil, let label = state.valueLabel {
            Text(label)
        } else if state.value == nil, state.countsUp == true, state.startDate != nil {
            // Only the hob's own word; counting up can mean anything.
            if let label = state.valueLabel { Text(label) }
        } else if state.value == nil, let end = state.endDate {
            if state.stillRunning == true {
                Text("ends")
            } else {
                Text("ends \(end, style: .time)")
            }
        }
    }
}

struct HobActivityProgress: View {
    let state: HobworkActivityAttributes.ContentState
    let tint: Color

    var body: some View {
        if let progress = state.progress {
            ProgressView(value: min(max(progress, 0), 1))
                .tint(tint)
        } else if state.stillRunning != true, let start = state.startDate, let end = state.endDate, start < end {
            ProgressView(timerInterval: start ... end, countsDown: false) {
                EmptyView()
            } currentValueLabel: {
                EmptyView()
            }
            .tint(tint)
        }
    }
}

struct HobActivityButton: View {
    let attributes: HobworkActivityAttributes
    let state: HobworkActivityAttributes.ContentState
    let tint: Color

    var body: some View {
        if !attributes.id.isEmpty, state.button != nil || state.secondButton != nil {
            HStack(spacing: 8) {
                if let button = state.button { control(button, second: false) }
                if let button = state.secondButton { control(button, second: true) }
            }
            .font(.headline)
        }
    }

    @ViewBuilder private func control(_ button: HobworkActivityAttributes.ContentState.Action, second: Bool) -> some View {
        if button.opensApp == true {
            Button(intent: LiveActivityOpenButtonIntent(id: attributes.id, hob: attributes.hob, path: state.open, second: second, button: button.id)) {
                Text(button.title).frame(maxWidth: .infinity)
            }
            .buttonStyle(ActivityButtonStyle(tint: tint, filled: !second))
        } else {
            Button(intent: LiveActivityButtonIntent(id: attributes.id, second: second, button: button.id)) {
                Text(button.title).frame(maxWidth: .infinity)
            }
            .buttonStyle(ActivityButtonStyle(tint: tint, filled: !second))
        }
    }
}

/// One filled button at most, 44 points high, with black or white words, whichever reads on the hob's color.
struct ActivityButtonStyle: ButtonStyle {
    let tint: Color
    let filled: Bool

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .lineLimit(2)
            .minimumScaleFactor(0.8)
            .padding(.horizontal, 12)
            .frame(minHeight: 44)
            .foregroundStyle(filled ? Self.words(on: tint) : Color.primary)
            .background(filled ? tint : Color.primary.opacity(0.14), in: Capsule())
            .opacity(configuration.isPressed ? 0.6 : 1)
    }

    static func words(on tint: Color) -> Color {
        let color = tint.resolve(in: EnvironmentValues())
        let luminance = 0.2126 * color.linearRed + 0.7152 * color.linearGreen + 0.0722 * color.linearBlue
        // Above this, black has the higher contrast of the two.
        return luminance > 0.18 ? .black : .white
    }
}
