import SwiftUI
import WidgetKit

/// The favorite hobs as tiles, each opening its hob.
struct FavoriteHobsWidget: Widget {
    var body: some WidgetConfiguration {
        StaticConfiguration(kind: "dev.bgenc.hobwork.FavoriteHobs", provider: FavoriteHobsProvider()) { entry in
            FavoriteHobsView(entry: entry)
                .containerBackground(.fill.tertiary, for: .widget)
        }
        .configurationDisplayName("Favorite Hobs")
        .description("Your starred hobs, one tap from each.")
        .supportedFamilies([.systemMedium, .systemLarge])
    }
}

struct FavoriteHobsEntry: TimelineEntry {
    var date: Date
    var hobs: [String]
    var icons: [String: Data] = [:]
    /// Shown in place of the tiles.
    var message: String?
    /// Under tiles that could not be loaded again.
    var updated: String?
}

struct FavoriteHobsCache: Codable, Sendable {
    var hobs: [String]
    var icons: [String: Data]
}

struct FavoriteHobsProvider: TimelineProvider {
    static let refreshInterval: TimeInterval = 30 * 60
    static let retryInterval: TimeInterval = 10 * 60

    func placeholder(in context: Context) -> FavoriteHobsEntry {
        FavoriteHobsEntry(date: .now, hobs: ["spools", "taproot", "sower", "labels"], message: nil)
    }

    func getSnapshot(in context: Context, completion: @escaping (FavoriteHobsEntry) -> Void) {
        if context.isPreview { return completion(placeholder(in: context)) }
        nonisolated(unsafe) let done = completion
        Task { done(await load().entry) }
    }

    func getTimeline(in context: Context, completion: @escaping (Timeline<FavoriteHobsEntry>) -> Void) {
        nonisolated(unsafe) let done = completion
        Task {
            let (entry, next) = await load()
            done(Timeline(entries: [entry], policy: .after(next)))
        }
    }

    private func load() async -> (entry: FavoriteHobsEntry, next: Date) {
        let now = Date.now
        guard let api = HostAPI.stored else {
            return (FavoriteHobsEntry(date: now, hobs: [], message: "Open Hobwork and connect it to your Hobwork host."), now.addingTimeInterval(Self.retryInterval))
        }
        do {
            let hobs = try await api.hobs()
            let tiles = HobGrid.favoriteTiles(hobs, limit: 8)
            let message = tiles.isEmpty ? "Star a hob in Hobwork to see it here." : nil
            var icons: [String: Data] = [:]
            for hob in tiles {
                icons[hob] = await api.hobIcon(hob)
            }
            WidgetCache.save(FavoriteHobsCache(hobs: tiles, icons: icons), as: "favorites", host: api.host, now: now)
            return (FavoriteHobsEntry(date: now, hobs: tiles, icons: icons, message: message), now.addingTimeInterval(Self.refreshInterval))
        } catch {
            let cached: Cached<FavoriteHobsCache>? = WidgetCache.load("favorites", host: api.host)
            let entry = if let cached, !cached.value.hobs.isEmpty {
                FavoriteHobsEntry(
                    date: now, hobs: cached.value.hobs, icons: cached.value.icons,
                    updated: Cached<String>.updatedText(at: cached.at, now: now)
                )
            } else {
                FavoriteHobsEntry(date: now, hobs: [], message: "Couldn't load your hobs.")
            }
            return (entry, now.addingTimeInterval(Self.retryInterval))
        }
    }
}

struct FavoriteHobsView: View {
    let entry: FavoriteHobsEntry
    @Environment(\.widgetFamily) private var family

    private var tiles: [String] { Array(entry.hobs.prefix(family == .systemLarge ? 8 : 4)) }

    var body: some View {
        if let message = entry.message {
            Text(message)
                .font(.footnote)
                .foregroundStyle(.secondary)
                .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .center)
        } else {
            let columns = Array(repeating: GridItem(.flexible(), spacing: 8), count: 4)
            LazyVGrid(columns: columns, spacing: 8) {
                ForEach(tiles, id: \.self) { hob in
                    if let url = HobLink(hob: hob, path: nil)?.url {
                        Link(destination: url) {
                            VStack(spacing: 4) {
                                icon(hob)
                                    .accessibilityHidden(true)
                                Text(HobGrid.displayName(hob))
                                    .font(.caption2)
                                    // One word is drawn smaller, never broken with a hyphen.
                                    .lineLimit(HobGrid.displayName(hob).contains(" ") ? 2 : 1)
                                    .minimumScaleFactor(0.8)
                                    .multilineTextAlignment(.center)
                            }
                            .frame(maxWidth: .infinity)
                            .frame(height: 72)
                            .padding(2)
                            .background(.fill.quaternary, in: RoundedRectangle(cornerRadius: 12))
                        }
                    }
                }
            }
            if let updated = entry.updated {
                Text(updated)
                    .font(.caption2)
                    .foregroundStyle(.secondary)
            }
        }
    }

    @ViewBuilder private func icon(_ hob: String) -> some View {
        if let data = entry.icons[hob], let image = UIImage(data: data) {
            Image(uiImage: image)
                .resizable()
                .scaledToFill()
                .frame(width: 32, height: 32)
                .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
        } else {
            Image(systemName: "square.grid.2x2")
                .font(.title2)
                .foregroundStyle(.tint)
        }
    }
}
