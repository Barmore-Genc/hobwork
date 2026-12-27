#if os(iOS)
    import SwiftUI
    import WidgetKit

    /// How much of a widget's text to show, from the fullest layout to the leanest.
    struct WrapPlan: Hashable {
        /// Lines of the list shown.
        var lines: Int
        /// How many of them, from the top, may wrap onto a second line.
        var wrapped: Int
        /// How much of the header may wrap: 2 for title and subtitle, 1 for the title, 0 for neither.
        var header: Int

        /// First every line wraps, then fewer do, from the bottom up, then less of the header
        /// does, and only when nothing wraps any more are whole lines left out.
        /// With `wrapRows`, lines are left out before any line shown is kept to one.
        static func all(lines: Int, wrapRows: Bool = false) -> [WrapPlan] {
            let lines = max(lines, 0)
            var plans = [2, 1, 0].flatMap { header in
                (0 ... lines).reversed().map { WrapPlan(lines: lines, wrapped: $0, header: header) }
            }
            plans += (0 ..< lines).reversed().map { WrapPlan(lines: $0, wrapped: 0, header: 0) }
            guard wrapRows, lines > 0 else { return plans }
            let whole = [2, 1, 0].flatMap { header in
                (1 ... lines).reversed().map { WrapPlan(lines: $0, wrapped: $0, header: header) }
            }
            return whole + plans.filter { !whole.contains($0) }
        }

        func lineLimit(at index: Int) -> Int {
            index < wrapped ? 2 : 1
        }

        var titleLimit: Int {
            header >= 1 ? 2 : 1
        }

        var subtitleLimit: Int {
            header >= 2 ? 2 : 1
        }
    }

    /// A layout and the largest text size it is drawn with.
    struct WidgetFit: Hashable {
        var plan: WrapPlan
        var largest: DynamicTypeSize

        static let sizes: [DynamicTypeSize] = [.accessibility5, .accessibility2, .xxxLarge, .large]

        /// Text keeps the person's size as long as the title and one line of the list fit.
        /// Only when they do not is it drawn smaller, so a widget never shows a title alone
        /// while it has something to list.
        static func all(lines: Int, wrapRows: Bool = false) -> [WidgetFit] {
            let plans = WrapPlan.all(lines: lines, wrapRows: wrapRows)
            let withContent = plans.filter { $0.lines >= min(1, lines) }
            var fits = sizes.flatMap { size in withContent.map { WidgetFit(plan: $0, largest: size) } }
            fits += plans.filter { $0.lines < min(1, lines) }.map { WidgetFit(plan: $0, largest: .large) }
            return fits
        }
    }

    /// Shows the fullest layout that fits the widget's height: text wraps where there is
    /// room, and is shortened only when there is none.
    struct FittingText<Content: View>: View {
        let lines: Int
        var wrapRows = false
        @ViewBuilder let content: (WrapPlan) -> Content

        var body: some View {
            ViewThatFits(in: .vertical) {
                ForEach(WidgetFit.all(lines: lines, wrapRows: wrapRows), id: \.self) { fit in
                    content(fit.plan)
                        .dynamicTypeSize(...fit.largest)
                        .preference(key: ShownWrapPlan.self, value: fit.plan)
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        }
    }

    /// A Live Activity's header lines and largest text size.
    struct ActivityFit: Hashable {
        var titleLines: Int
        var subtitleLines: Int
        var largest: DynamicTypeSize

        /// The expanded Dynamic Island is 160 points high whatever the text size. Larger
        /// text pushes its buttons out of it.
        static let largestInIsland = DynamicTypeSize.xLarge

        static let all: [ActivityFit] = [
            ActivityFit(titleLines: 2, subtitleLines: 2, largest: .accessibility5),
            ActivityFit(titleLines: 2, subtitleLines: 1, largest: .accessibility5),
            ActivityFit(titleLines: 1, subtitleLines: 1, largest: .accessibility5),
            ActivityFit(titleLines: 1, subtitleLines: 1, largest: .accessibility1),
            ActivityFit(titleLines: 1, subtitleLines: 1, largest: .xLarge),
            ActivityFit(titleLines: 1, subtitleLines: 1, largest: .medium),
        ]
    }

    /// iOS cuts a Lock Screen activity off at 160 points, buttons first. So the fullest
    /// layout that fits is used: the subtitle and then the title give up their second line,
    /// and only then is the text drawn smaller.
    struct FittingActivity<Content: View>: View {
        @ViewBuilder let content: (ActivityFit) -> Content

        var body: some View {
            ViewThatFits(in: .vertical) {
                ForEach(ActivityFit.all, id: \.self) { fit in
                    content(fit).dynamicTypeSize(...fit.largest)
                }
            }
        }
    }

    /// The layout on screen, for tests.
    struct ShownWrapPlan: PreferenceKey {
        static var defaultValue: WrapPlan? { nil }

        static func reduce(value: inout WrapPlan?, nextValue: () -> WrapPlan?) {
            value = value ?? nextValue()
        }
    }

    /// Color dots, such as a spool's filament colors.
    struct SwatchDots: View {
        let colors: [String]
        var size: CGFloat = 10

        var body: some View {
            HStack(spacing: size * 0.3) {
                ForEach(Array(colors.prefix(8).enumerated()), id: \.offset) { _, hex in
                    Circle()
                        .fill(Color(hex: hex) ?? .secondary)
                        .overlay(Circle().strokeBorder(.primary.opacity(0.2), lineWidth: 0.5))
                        .frame(width: size, height: size)
                }
            }
        }
    }

    /// A line of a widget's list.
    struct WidgetRow {
        var text: String
        var detail: String?
        var swatches: [String] = []
    }

    /// A hob widget's title, subtitle and lines.
    struct WidgetList: View {
        var swatches: [String] = []
        let title: String
        var subtitle: String?
        let rows: [WidgetRow]
        /// For a narrow widget, where a title rarely fits on one line.
        var wrapRows = false

        var body: some View {
            FittingText(lines: rows.count, wrapRows: wrapRows) { plan in
                VStack(alignment: .leading, spacing: 4) {
                    if !swatches.isEmpty { SwatchDots(colors: swatches, size: 12) }
                    Text(title)
                        .font(.headline)
                        .lineLimit(plan.titleLimit)
                    if let subtitle {
                        Text(subtitle)
                            .font(.subheadline)
                            .foregroundStyle(.secondary)
                            .lineLimit(plan.subtitleLimit)
                    }
                    ForEach(Array(rows.prefix(plan.lines).enumerated()), id: \.offset) { index, row in
                        HStack(spacing: 6) {
                            if !row.swatches.isEmpty { SwatchDots(colors: row.swatches, size: 8) }
                            Text(row.text)
                            Spacer(minLength: 4)
                            if let detail = row.detail {
                                Text(detail).foregroundStyle(.secondary)
                            }
                        }
                        .font(.caption)
                        .lineLimit(plan.lineLimit(at: index))
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
    }

    /// The Lock Screen's small rectangle: a title and two lines.
    struct WidgetRectangle: View {
        let title: String
        let lines: [String]

        var body: some View {
            FittingText(lines: lines.count) { plan in
                VStack(alignment: .leading, spacing: 1) {
                    Text(title)
                        .font(.headline)
                        .lineLimit(plan.titleLimit)
                        .widgetAccentable()
                    ForEach(Array(lines.prefix(plan.lines).enumerated()), id: \.offset) { index, line in
                        Text(line).lineLimit(plan.lineLimit(at: index))
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
    }
#endif
