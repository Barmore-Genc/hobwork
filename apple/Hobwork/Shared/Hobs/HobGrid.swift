import Foundation

/// The hob list as the Hobs tab shows it.
enum HobGrid {
    struct Sections: Equatable {
        var favorites: [HostHob]
        var all: [HostHob]

        var isEmpty: Bool { favorites.isEmpty && all.isEmpty }
    }

    /// Starred hobs go to Favorites, the rest to All Hobs, each in the host's order. A query
    /// keeps hobs whose name or a tag contains it, ignoring case; a blank query keeps all.
    static func sections(_ hobs: [HostHob], query: String) -> Sections {
        let needle = query.trimmingCharacters(in: .whitespaces)
        let kept = needle.isEmpty ? hobs : hobs.filter { hob in
            hob.hob.localizedCaseInsensitiveContains(needle) || displayName(hob.hob).localizedCaseInsensitiveContains(needle) || (hob.tags ?? []).contains { $0.localizedCaseInsensitiveContains(needle) }
        }
        return Sections(favorites: kept.filter { $0.starred == true }, all: kept.filter { $0.starred != true })
    }

    /// The hobs for the app icon's quick actions: the first four favorites, in host order.
    static func quickActionHobs(_ hobs: [HostHob], limit: Int = 4) -> [String] {
        Array(hobs.filter { $0.starred == true }.prefix(limit).map(\.hob))
    }

    /// The closest system symbol to a hob's icon. Quick actions can't show remote pictures.
    static func symbol(_ hob: String) -> String {
        [
            "burner": "flame", "home-assistant": "house", "labels": "tag", "notify": "bell",
            "seedlink": "arrow.down.circle", "shelver": "books.vertical", "sower": "leaf",
            "spools": "circle.circle", "taproot": "tree",
        ][hob] ?? "square.grid.2x2"
    }

    /// The tiles of the Favorite Hobs widget: starred hobs only, in host order, cut to the
    /// widget's size (4 in the medium one, 8 in the large one).
    static func favoriteTiles(_ hobs: [HostHob], limit: Int) -> [String] {
        Array(hobs.filter { $0.starred == true }.prefix(limit).map(\.hob))
    }

    /// A hob's name as people read it: `frame-shift` is "Frame Shift". The name itself stays the ID.
    static func displayName(_ hob: String) -> String {
        if let known = ["mam": "MAM", "unclesamurott": "UncleSamurott", "marianos-list": "Mariano's List"][hob] { return known }
        return hob.split(whereSeparator: { $0 == "-" || $0 == "_" })
            .map { $0.prefix(1).uppercased() + $0.dropFirst() }
            .joined(separator: " ")
    }

    /// One plain line about a hob for search results, so a search for what it does finds it.
    static func summary(_ hob: String) -> String? {
        [
            "burner": "Your candles and wax melts",
            "frame-shift": "Turn discs into video files",
            "home-assistant": "Lights and other things at home",
            "home-automation-health": "Smart home problems that need attention",
            "labels": "Design and print labels",
            "lawn": "When to mow the lawn",
            "mam": "Books to download, wishlist and points",
            "notify": "Alerts from your hobs",
            "print-center": "Print pages and envelopes",
            "rhizome": "All your file apps in one place",
            "seedlink": "Copy finished downloads to Plex so you can watch them",
            "shelver": "Put audiobooks, ebooks and comics into your library",
            "sower": "Movies and TV shows: find one and download it",
            "spools": "3D printer filament",
            "taproot": "Seedbox health and space used",
            "unclesamurott": "Get a file ready to upload",
            "wickula": "Your candles and wax melts",
        ][hob]
    }

    /// The Spotlight identifier of a hob, and the hob an identifier names.
    static func spotlightIdentifier(_ hob: String) -> String { "hob:\(hob)" }

    static func hob(fromSpotlightIdentifier id: String) -> String? {
        id.hasPrefix("hob:") && id.count > 4 ? String(id.dropFirst(4)) : nil
    }

    static func favoriteTitle(starred: Bool) -> String {
        starred ? "Remove from Favorites" : "Add to Favorites"
    }

    /// The hob a page path belongs to: `/p/<hob>/...`.
    static func hob(inPath path: String) -> String? {
        let parts = path.split(separator: "/", omittingEmptySubsequences: true)
        guard parts.count >= 2, parts[0] == "p" else { return nil }
        return String(parts[1])
    }

    /// The tab and path a link opens, as `/p/spools/` and `/activity`.
    enum Destination: Equatable {
        case hobs(path: String)
        case activity
    }

    static func destination(forPath path: String) -> Destination {
        path == "/activity" || path.hasPrefix("/activity?") || path.hasPrefix("/activity/") ? .activity : .hobs(path: path)
    }
}

/// The last hob list, kept on the phone so the Hobs tab shows at once and offline.
struct HobListCache {
    let defaults: UserDefaults
    let key = "hobList.v1"

    init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
    }

    func read() -> [HostHob] {
        guard let data = defaults.data(forKey: key) else { return [] }
        return (try? JSONDecoder().decode([HostHob].self, from: data)) ?? []
    }

    func write(_ hobs: [HostHob]) {
        defaults.set(try? JSONEncoder().encode(hobs), forKey: key)
    }

    func clear() {
        defaults.removeObject(forKey: key)
    }
}
