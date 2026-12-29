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
                DynamicIslandExpandedRegion(.leading) {
                    HStack(spacing: 6) {
                        HobActivityBadge(state: state, pictureSize: 36)
                        Text(state.title)
                            .font(.headline)
                            .lineLimit(2)
                    }
                    .dynamicTypeSize(...ActivityFit.largestInIsland)
                }
                DynamicIslandExpandedRegion(.trailing) {
                    HobActivityFigure(state: state)
                        .font(.title2.monospacedDigit())
                        .frame(maxWidth: 110, alignment: .trailing)
                        .dynamicTypeSize(...ActivityFit.largestInIsland)
                }
                DynamicIslandExpandedRegion(.bottom) {
                    FittingActivity { fit in
                        VStack(alignment: .leading, spacing: 8) {
                            HobActivitySubtitle(state: state)
                                .font(.subheadline)
                                .foregroundStyle(.secondary)
                                .lineLimit(fit.subtitleLines)
                            HobActivityProgress(state: state, tint: tint)
                            HobActivityButton(attributes: context.attributes, state: state, tint: tint)
                        }
                    }
                    .dynamicTypeSize(...ActivityFit.largestInIsland)
                }
            } compactLeading: {
                HobActivityBadge(state: state)
            } compactTrailing: {
                HobActivityFigure(state: state, compact: true)
                    .monospacedDigit()
                    .frame(maxWidth: 64)
            } minimal: {
                Image(hobIcon: state.icon ?? "circle.fill")
                    .foregroundStyle(tint)
            }
            .keylineTint(tint)
            .widgetURL(HobLink(hob: context.attributes.hob, path: state.open)?.url)
        }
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
        return VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .top, spacing: 10) {
                HobActivityBadge(state: state, pictureSize: 56)
                    .font(.title3)
                VStack(alignment: .leading, spacing: 2) {
                    Text(state.title)
                        .font(.headline)
                        .lineLimit(titleLines)
                    HobActivitySubtitle(state: state)
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                        .lineLimit(subtitleLines)
                }
                Spacer(minLength: 8)
                VStack(alignment: .trailing, spacing: 2) {
                    HobActivityFigure(state: state)
                        .font(.title.monospacedDigit().weight(.semibold))
                    HobActivityFigureLabel(state: state)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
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
            Text(subtitle)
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
            Text("burning")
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
            .buttonStyle(.borderedProminent)
            .buttonBorderShape(.capsule)
            .tint(tint)
        }
    }

    @ViewBuilder private func control(_ button: HobworkActivityAttributes.ContentState.Action, second: Bool) -> some View {
        if button.opensApp == true {
            Button(intent: LiveActivityOpenButtonIntent(id: attributes.id, hob: attributes.hob, path: state.open, second: second)) {
                Text(button.title).frame(maxWidth: .infinity)
            }
        } else {
            Button(intent: LiveActivityButtonIntent(id: attributes.id, second: second)) {
                Text(button.title).frame(maxWidth: .infinity)
            }
        }
    }
}
