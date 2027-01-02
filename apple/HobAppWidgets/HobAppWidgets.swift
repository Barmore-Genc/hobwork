import SwiftUI
import WidgetKit

@main
struct HobAppWidgets: WidgetBundle {
    var body: some Widget {
        HobAppWidget()
        HobLiveActivity()
        AlarmLiveActivity()
        #if HOB_WICKULA
            LightCandleControl()
        #endif
    }
}

#if HOB_WICKULA
    /// "Light a candle" in Control Center, on the Lock Screen or on the Action Button.
    struct LightCandleControl: ControlWidget {
        var body: some ControlWidgetConfiguration {
            StaticControlConfiguration(kind: "dev.bgenc.hob.wickula.light") {
                ControlWidgetButton(action: LightCandleIntent()) {
                    Label("Light a Candle", systemImage: "flame.fill")
                }
            }
            .displayName("Light a Candle")
            .description("Opens Wickula at the candle to light next.")
        }
    }
#endif

/// The hob app's widget: the title and lines its page last set with `native.widgets.set`.
struct HobAppWidget: Widget {
    var body: some WidgetConfiguration {
        StaticConfiguration(kind: "dev.bgenc.hob.widget", provider: HobAppWidgetProvider()) { entry in
            HobAppWidgetView(entry: entry)
                .containerBackground(.fill.tertiary, for: .widget)
        }
        .configurationDisplayName(Bundle.main.hobName)
        .description("Shows what the app puts in its widget.")
        .supportedFamilies([.systemSmall, .systemMedium, .accessoryRectangular, .accessoryInline])
    }
}

struct HobAppWidgetEntry: TimelineEntry {
    var date: Date
    var data: HobAppWidgetData?
    var hob: String
    var linksHost: String

    /// A link to the hob's page on its own origin; the hob app is the one that opens it.
    var link: URL? {
        let path = data?.url ?? "/"
        return URL(string: "https://\(linksHost)\(path)")
    }
}

extension Bundle {
    var hobName: LocalizedStringResource {
        LocalizedStringResource(stringLiteral: (object(forInfoDictionaryKey: "CFBundleDisplayName") as? String) ?? "Hob")
    }

    var hob: String { (object(forInfoDictionaryKey: "HobworkHob") as? String) ?? "" }
    var linksHost: String { (object(forInfoDictionaryKey: "HobworkLinksHost") as? String) ?? "" }
}

struct HobAppWidgetProvider: TimelineProvider {
    private func entry() -> HobAppWidgetEntry {
        let hob = Bundle.main.hob
        return HobAppWidgetEntry(date: .now, data: HobAppWidgetData.file(hob: hob).read(), hob: hob, linksHost: Bundle.main.linksHost)
    }

    func placeholder(in context: Context) -> HobAppWidgetEntry {
        HobAppWidgetEntry(date: .now, data: HobAppWidgetData(title: "Title", lines: [.init(label: "Label", value: "Value")], url: nil, updatedAt: .now), hob: "", linksHost: "")
    }

    func getSnapshot(in context: Context, completion: @escaping (HobAppWidgetEntry) -> Void) {
        completion(context.isPreview ? placeholder(in: context) : entry())
    }

    /// The page changes it with `reloadAllTimelines`, so nothing refreshes by itself.
    func getTimeline(in context: Context, completion: @escaping (Timeline<HobAppWidgetEntry>) -> Void) {
        completion(Timeline(entries: [entry()], policy: .never))
    }
}

struct HobAppWidgetView: View {
    let entry: HobAppWidgetEntry
    @Environment(\.widgetFamily) private var family

    var body: some View {
        content
            .widgetURL(entry.link)
    }

    @ViewBuilder
    private var content: some View {
        if let data = entry.data {
            switch family {
            case .accessoryInline:
                Text(([data.title] + data.lines.prefix(1).map { "\($0.label) \($0.value)" }).joined(separator: " "))
            case .accessoryRectangular:
                WidgetRectangle(title: data.title, lines: data.lines.prefix(2).map { "\($0.label) \($0.value)" })
            default:
                WidgetList(
                    title: data.title,
                    rows: data.lines.prefix(family == .systemSmall ? 3 : 4).map { WidgetRow(text: $0.label, detail: $0.value) },
                    wrapRows: family == .systemSmall
                )
            }
        } else {
            VStack(alignment: .leading, spacing: 4) {
                Text(Bundle.main.hobName).font(.headline)
                Text("Open the app to fill this widget.").font(.footnote).foregroundStyle(.secondary)
            }
        }
    }
}
