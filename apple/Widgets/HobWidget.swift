import AppIntents
import SwiftUI
import WidgetKit

/// A hob's widget: what its widget route answers, fetched through the host.
struct HobWidget: Widget {
    var body: some WidgetConfiguration {
        AppIntentConfiguration(kind: "dev.bgenc.hobwork.HobWidget", intent: HobWidgetIntent.self, provider: HobWidgetProvider()) { entry in
            HobWidgetView(entry: entry)
                .containerBackground(.fill.tertiary, for: .widget)
        }
        .configurationDisplayName("Hob")
        .description("Shows what a hob puts in its widget.")
        .supportedFamilies([.systemSmall, .systemMedium, .systemLarge, .accessoryRectangular, .accessoryInline])
    }
}

struct HobWidgetEntry: TimelineEntry {
    enum Content {
        case loaded(WidgetContent)
        case placeholder
        /// Shown in place of content, written for the person looking at the widget.
        case message(String)
    }

    var date: Date
    var hob: String?
    var content: Content

    var link: URL? {
        guard let hob else { return nil }
        if case let .loaded(content) = content { return HobLink(hob: hob, path: content.open)?.url }
        return HobLink(hob: hob, path: nil)?.url
    }
}

struct HobWidgetProvider: AppIntentTimelineProvider {
    /// After a failure the widget tries again sooner than the usual refresh.
    static let retryInterval: TimeInterval = 10 * 60

    func placeholder(in context: Context) -> HobWidgetEntry {
        HobWidgetEntry(date: .now, hob: nil, content: .placeholder)
    }

    func snapshot(for configuration: HobWidgetIntent, in context: Context) async -> HobWidgetEntry {
        // The gallery shows made-up content that can be read, not grey bars.
        if context.isPreview, configuration.hob == nil { return HobWidgetEntry(date: .now, hob: nil, content: .loaded(.sample)) }
        return await entry(for: configuration).entry
    }

    func timeline(for configuration: HobWidgetIntent, in context: Context) async -> Timeline<HobWidgetEntry> {
        let (entry, next) = await entry(for: configuration)
        return Timeline(entries: [entry], policy: .after(next))
    }

    private func entry(for configuration: HobWidgetIntent) async -> (entry: HobWidgetEntry, next: Date) {
        let now = Date.now
        guard let hob = configuration.hob?.id else {
            return (HobWidgetEntry(date: now, hob: nil, content: .message("Edit the widget to choose a hob.")), .distantFuture)
        }
        guard let api = HostAPI.stored else {
            return (HobWidgetEntry(date: now, hob: hob, content: .message("Open Hobwork and connect it to your Hobwork host.")), now.addingTimeInterval(Self.retryInterval))
        }
        do {
            let content = try await api.widget(hob: hob)
            WidgetCache.save(content, as: "hob-\(hob)", host: api.host, now: now)
            return (HobWidgetEntry(date: now, hob: hob, content: .loaded(content)), content.nextRefresh(after: now))
        } catch HostError.failed(status: 404, _) {
            return (HobWidgetEntry(date: now, hob: hob, content: .message("\(HobGrid.displayName(hob)) has no widget.")), now.addingTimeInterval(WidgetContent.refreshInterval))
        } catch HostError.unauthorized {
            return (HobWidgetEntry(date: now, hob: hob, content: .message("Open Hobwork and connect it to your Hobwork host.")), now.addingTimeInterval(Self.retryInterval))
        } catch {
            let cached: Cached<WidgetContent>? = WidgetCache.load("hob-\(hob)", host: api.host)
            let content: HobWidgetEntry.Content = cached.map { .loaded($0.value.stale(since: $0.at, now: now)) }
                ?? .message("Couldn't load \(HobGrid.displayName(hob)).")
            return (HobWidgetEntry(date: now, hob: hob, content: content), now.addingTimeInterval(Self.retryInterval))
        }
    }
}

struct HobWidgetView: View {
    /// Lines a hob widget shows: 3 small, 4 medium, up to 9 large.
    static func lineCount(_ family: WidgetFamily) -> Int {
        switch family {
        case .systemSmall: 3
        case .systemLarge: 9
        default: 4
        }
    }

    let entry: HobWidgetEntry
    @Environment(\.widgetFamily) private var family

    var body: some View {
        content
            .widgetURL(entry.link)
    }

    @ViewBuilder private var content: some View {
        switch entry.content {
        case let .loaded(content):
            loaded(content)
        case .placeholder:
            loaded(.sample)
                .redacted(reason: .placeholder)
        case let .message(message):
            switch family {
            case .accessoryInline:
                Text(message)
            default:
                VStack(alignment: .leading, spacing: 4) {
                    if family == .systemSmall || family == .systemMedium || family == .systemLarge {
                        Image(systemName: "square.grid.2x2")
                            .font(.title2)
                            .foregroundStyle(.tint)
                            .accessibilityHidden(true)
                        Spacer(minLength: 0)
                    }
                    if let hob = entry.hob {
                        Text(HobGrid.displayName(hob)).font(.headline)
                    }
                    Text(message)
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: family == .systemSmall || family == .systemMedium || family == .systemLarge ? .bottomLeading : .topLeading)
            }
        }
    }

    @ViewBuilder private func loaded(_ content: WidgetContent) -> some View {
        let lines = content.lines ?? []
        switch family {
        case .accessoryInline:
            Text(content.subtitle.map { "\(content.title): \($0)" } ?? content.title)
        case .accessoryRectangular:
            let shown = lines.prefix(2).map { line in line.detail.map { "\(line.text) \($0)" } ?? line.text }
            WidgetRectangle(title: content.title, lines: shown.isEmpty ? [content.subtitle].compactMap(\.self) : shown)
        default:
            WidgetList(
                swatches: content.swatches ?? [],
                title: content.title,
                subtitle: content.subtitle,
                rows: lines.prefix(HobWidgetView.lineCount(family)).map {
                    WidgetRow(text: $0.text, detail: $0.detail, swatches: $0.swatches ?? [])
                },
                wrapRows: family == .systemSmall
            )
        }
    }
}

extension WidgetContent {
    static let sample = WidgetContent(title: "Spools", subtitle: "3 low", lines: [
        .init(text: "PLA Black", detail: "120 g", swatches: ["#222222"]),
        .init(text: "PETG Blue", detail: "340 g", swatches: ["#2F6FDB"]),
    ])
}
