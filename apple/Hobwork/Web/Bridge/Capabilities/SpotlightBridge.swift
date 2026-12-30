#if os(iOS)
    import CoreSpotlight
    import Foundation
    import UniformTypeIdentifiers

    /// One thing a hob page put into iPhone search.
    struct SpotlightPageItem: Codable, Equatable, Sendable {
        var id: String
        var title: String
        var description: String?
        var keywords: [String]
        /// A path on the hob, such as `/spool/4`.
        var url: String

        static let maxItems = 500
        static let maxID = 100
        static let maxTitle = 100
        static let maxDescription = 300
        static let maxKeywords = 10
        static let maxKeyword = 60
        static let maxURL = 500

        static func parse(_ value: JSONValue?) throws(BridgeError) -> [SpotlightPageItem] {
            guard let list = value?.arrayValue else { throw .failed("items must be a list") }
            guard list.count <= maxItems else { throw .failed("A hob can have at most \(maxItems) search items") }
            var items: [SpotlightPageItem] = []
            var seen: Set<String> = []
            for entry in list {
                let id = try id(entry.requiredString("id"))
                guard seen.insert(id).inserted else { throw .failed("Two items have the id \(id)") }
                let title = try entry.requiredString("title")
                guard title.count <= maxTitle else { throw .failed("title must be at most \(maxTitle) characters") }
                let description = try entry.string("description")
                if let description, description.count > maxDescription {
                    throw .failed("description must be at most \(maxDescription) characters")
                }
                var keywords: [String] = []
                if let given = entry["keywords"], given != .null {
                    guard let words = given.arrayValue, words.count <= maxKeywords else {
                        throw .failed("keywords must be a list of at most \(maxKeywords) words")
                    }
                    for word in words {
                        guard let word = word.stringValue, !word.isEmpty, word.count <= maxKeyword else {
                            throw .failed("Each keyword must be 1 to \(maxKeyword) characters")
                        }
                        keywords.append(word)
                    }
                }
                let url = try entry.requiredString("url")
                guard isHobPath(url) else { throw .failed("url must be a path on the hob, like /spool/4") }
                items.append(SpotlightPageItem(id: id, title: title, description: description, keywords: keywords, url: url))
            }
            return items
        }

        static func id(_ id: String) throws(BridgeError) -> String {
            guard !id.isEmpty, id.count <= maxID else { throw .failed("id must be 1 to \(maxID) characters") }
            return id
        }

        /// A path that stays on the hob. The Hobwork app opens it under `/p/<hob>`, so `..`
        /// (also percent-encoded) would reach another hob's page or the host's own.
        static func isHobPath(_ url: String) -> Bool {
            guard url.hasPrefix("/"), !url.hasPrefix("//"), url.count <= maxURL, !url.contains("\\"),
                  !url.unicodeScalars.contains(where: { $0.properties.isWhitespace || $0.properties.generalCategory == .control })
            else { return false }
            let path = url.prefix { $0 != "?" && $0 != "#" }
            guard let decoded = String(path).removingPercentEncoding else { return false }
            return !decoded.split(whereSeparator: { $0 == "/" || $0 == "\\" }).contains { $0 == "." || $0 == ".." }
        }
    }

    /// The part of `CSSearchableIndex` used here, so tests can see what would be indexed.
    @MainActor
    protocol SearchIndex: AnyObject {
        func add(_ items: [CSSearchableItem]) async throws
        func delete(identifiers: [String]) async throws
        func delete(domains: [String]) async throws
    }

    @MainActor
    final class SystemSearchIndex: SearchIndex {
        // The completion handlers run off the main actor, so they are `@Sendable`.
        func add(_ items: [CSSearchableItem]) async throws {
            try await withCheckedThrowingContinuation { (done: CheckedContinuation<Void, Error>) in
                CSSearchableIndex.default().indexSearchableItems(items) { @Sendable error in
                    if let error { done.resume(throwing: error) } else { done.resume() }
                }
            }
        }

        func delete(identifiers: [String]) async throws {
            try await withCheckedThrowingContinuation { (done: CheckedContinuation<Void, Error>) in
                CSSearchableIndex.default().deleteSearchableItems(withIdentifiers: identifiers) { @Sendable error in
                    if let error { done.resume(throwing: error) } else { done.resume() }
                }
            }
        }

        func delete(domains: [String]) async throws {
            try await withCheckedThrowingContinuation { (done: CheckedContinuation<Void, Error>) in
                CSSearchableIndex.default().deleteSearchableItems(withDomainIdentifiers: domains) { @Sendable error in
                    if let error { done.resume(throwing: error) } else { done.resume() }
                }
            }
        }
    }

    /// What hob pages have in iPhone search, per hob. The record is what a tapped result is
    /// opened from, since iOS only hands back the item's identifier. It stays in this app and
    /// not in the app group: each app has its own search index.
    @MainActor
    final class SpotlightPages {
        static let shared = SpotlightPages()

        /// All page items are under this domain, one subdomain per hob.
        static let domain = "pages"
        /// iOS drops an item after this long unless the page sets it again.
        static let lifetime: TimeInterval = 30 * 86400
        /// An unchanged list is indexed again after this long, which moves its expiry on.
        static let refreshAfter: TimeInterval = 86400

        struct Hob: Codable, Equatable, Sendable {
            var items: [SpotlightPageItem]
            var indexedAt: Date?
        }

        struct Record: Codable, Sendable {
            /// The Hobwork host the items came from.
            var host: String?
            var hobs: [String: Hob] = [:]
        }

        private let file: SharedFile<Record>
        private let index: any SearchIndex
        private let now: () -> Date
        private var queue: Task<Void, Never>?

        init(
            file: SharedFile<Record>? = nil,
            index: any SearchIndex = SystemSearchIndex(),
            now: @escaping () -> Date = { Date() }
        ) {
            self.file = file ?? SharedFile(url: URL.applicationSupportDirectory.appending(path: "spotlight-pages.json"), empty: Record())
            self.index = index
            self.now = now
        }

        static func identifier(hob: String, id: String) -> String { "page:\(hob):\(id)" }

        /// The hob and path a tapped result opens, or nil when it is not a page item. An item
        /// the record no longer has opens the hob's start page.
        func target(forIdentifier identifier: String) -> (hob: String, path: String)? {
            let parts = identifier.split(separator: ":", maxSplits: 2, omittingEmptySubsequences: false).map(String.init)
            guard parts.count == 3, parts[0] == "page", !parts[1].isEmpty else { return nil }
            let item = file.read().hobs[parts[1]]?.items.first { $0.id == parts[2] }
            return (parts[1], item?.url ?? "/")
        }

        /// Replaces the hob's items.
        func set(_ items: [SpotlightPageItem], hob: String) async throws {
            try await enqueue { [self] in
                let time = now()
                if let known = file.read().hobs[hob], known.items == items, let at = known.indexedAt,
                   time.timeIntervalSince(at) < Self.refreshAfter { return }
                // Saved before indexing, so a result tapped right away has its path. No date
                // until it worked, so a failed call is tried again.
                file.update { $0.hobs[hob] = Hob(items: items, indexedAt: nil) }
                try await index.delete(domains: ["\(Self.domain).\(hob)"])
                if !items.isEmpty { try await index.add(items.map { searchable($0, hob: hob, now: time) }) }
                file.update { $0.hobs[hob]?.indexedAt = time }
            }.value
        }

        func remove(ids: [String], hob: String) async throws {
            try await enqueue { [self] in
                try await index.delete(identifiers: ids.map { Self.identifier(hob: hob, id: $0) })
                let gone = Set(ids)
                file.update { $0.hobs[hob]?.items.removeAll { gone.contains($0.id) } }
            }.value
        }

        func clear(hob: String) async throws {
            try await enqueue { [self] in
                try await index.delete(domains: ["\(Self.domain).\(hob)"])
                file.update { $0.hobs[hob] = nil }
            }.value
        }

        /// Drops everything when the app signs out (nil) or is now signed in to another host.
        @discardableResult
        func signedIn(to host: URL?) -> Task<Void, any Error> {
            enqueue { [self] in
                let next = host?.absoluteString
                if let next, file.read().host == next { return }
                file.update { $0 = Record(host: next) }
                try await index.delete(domains: [Self.domain])
            }
        }

        /// Drops the items of hobs that are no longer on the host.
        @discardableResult
        func keep(hobs: Set<String>) -> Task<Void, any Error> {
            enqueue { [self] in
                for hob in file.read().hobs.keys where !hobs.contains(hob) {
                    try await index.delete(domains: ["\(Self.domain).\(hob)"])
                    file.update { $0.hobs[hob] = nil }
                }
            }
        }

        /// One change at a time, in the order asked, so an earlier call that is still indexing
        /// cannot bring back what a later one removed.
        @discardableResult
        private func enqueue(_ work: @escaping @MainActor () async throws -> Void) -> Task<Void, any Error> {
            let previous = queue
            let task = Task { @MainActor in
                await previous?.value
                try await work()
            }
            queue = Task { _ = await task.result }
            return task
        }

        private func searchable(_ item: SpotlightPageItem, hob: String, now: Date) -> CSSearchableItem {
            let attributes = CSSearchableItemAttributeSet(contentType: .content)
            attributes.title = item.title
            attributes.displayName = item.title
            attributes.contentDescription = item.description ?? "In \(hob)"
            attributes.keywords = item.keywords + [hob]
            let searchable = CSSearchableItem(
                uniqueIdentifier: Self.identifier(hob: hob, id: item.id),
                domainIdentifier: "\(Self.domain).\(hob)", attributeSet: attributes
            )
            searchable.expirationDate = now.addingTimeInterval(Self.lifetime)
            return searchable
        }
    }

    /// `spotlight.set`, `remove` and `clear`: a hob page's own things in iPhone search. The hob
    /// is the page's origin, never an argument, so a page only reaches its own items.
    @MainActor
    final class SpotlightBridge: BridgeCapability {
        let name = "spotlight"
        let methods: [String]
        private let pages: SpotlightPages
        /// Set in a hob's own app, which only takes its own hob's items.
        private let hob: String?

        init(pages: SpotlightPages = .shared, hob: String? = nil, available: Bool = CSSearchableIndex.isIndexingAvailable()) {
            self.pages = pages
            self.hob = hob
            methods = available ? ["set", "remove", "clear"] : []
        }

        func call(_ method: String, args: JSONValue, context: BridgeContext) async throws -> JSONValue {
            let caller = context.origin.hob
            guard hob == nil || hob == caller else { throw BridgeError.failed("Another hob's search items cannot be changed") }
            // A preview shows test data, which must not take the place of the real items.
            guard context.origin.branch == nil else { throw BridgeError.unavailable("Branch previews don't change iPhone search") }
            switch method {
            case "set":
                try await pages.set(SpotlightPageItem.parse(args["items"]), hob: caller)
            case "remove":
                guard let list = args["ids"]?.arrayValue, list.count <= SpotlightPageItem.maxItems else {
                    throw BridgeError.failed("ids must be a list of at most \(SpotlightPageItem.maxItems)")
                }
                let ids = try list.map { value in
                    guard let id = value.stringValue else { throw BridgeError.failed("ids must be strings") }
                    return try SpotlightPageItem.id(id)
                }
                if !ids.isEmpty { try await pages.remove(ids: ids, hob: caller) }
            default:
                try await pages.clear(hob: caller)
            }
            return .null
        }
    }
#endif
