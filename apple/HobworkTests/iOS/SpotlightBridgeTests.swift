import CoreSpotlight
import Foundation
import Testing
import WebKit
@testable import Hobwork

/// Keeps what would be in iPhone search.
@MainActor
final class FakeSearchIndex: SearchIndex {
    var items: [String: CSSearchableItem] = [:]
    var additions = 0
    var fails = false
    var delay: Duration = .zero

    func add(_ new: [CSSearchableItem]) async throws {
        try await Task.sleep(for: delay)
        if fails { throw URLError(.unknown) }
        additions += 1
        for item in new { items[item.uniqueIdentifier] = item }
    }

    func delete(identifiers: [String]) async throws {
        for id in identifiers { items[id] = nil }
    }

    func delete(domains: [String]) async throws {
        items = items.filter { entry in
            let domain = entry.value.domainIdentifier ?? ""
            return !domains.contains { domain == $0 || domain.hasPrefix($0 + ".") }
        }
    }

    var ids: [String] { items.keys.sorted() }
}

@MainActor
struct SpotlightBridgeTests {
    final class Clock { var now = Date(timeIntervalSince1970: 1_800_000_000) }

    let policy = LinkPolicy(host: URL(string: "https://hobwork.example.com")!)
    let index = FakeSearchIndex()
    let clock = Clock()
    let file = SharedFile<SpotlightPages.Record>(
        url: FileManager.default.temporaryDirectory.appending(path: "spotlight-\(UUID().uuidString).json"), empty: .init()
    )

    var pages: SpotlightPages {
        let clock = clock
        return SpotlightPages(file: file, index: index) { clock.now }
    }

    func context(_ label: String) -> BridgeContext {
        let origin = policy.hobOrigin(scheme: "https", host: "\(label).apps.hobwork.example.com", port: nil)!
        return BridgeContext(origin: origin, presenter: FakePresenter(), emit: { _, _ in })
    }

    @discardableResult
    func call(_ method: String, _ args: JSONValue, as page: String = "spools", only hob: String? = nil) async throws -> JSONValue {
        try await SpotlightBridge(pages: pages, hob: hob, available: true).call(method, args: args, context: context(page))
    }

    static func item(_ id: String, title: String = "Black PLA", url: String = "/spool/4", extra: [String: JSONValue] = [:]) -> JSONValue {
        .object(["id": .string(id), "title": .string(title), "url": .string(url)].merging(extra) { _, new in new })
    }

    static func items(_ list: [JSONValue]) -> JSONValue { .object(["items": .array(list)]) }

    static func ids(_ list: [String]) -> JSONValue { .object(["ids": .array(list.map(JSONValue.string))]) }

    @Test func indexesWhatThePageSetAndOpensATapAtItsPath() async throws {
        try await call("set", Self.items([Self.item("spool-4", extra: [
            "description": .string("Bin 2"), "keywords": .array([.string("#4"), .string("PLA")]),
        ])]))
        let item = try #require(index.items["page:spools:spool-4"])
        #expect(item.domainIdentifier == "pages.spools")
        #expect(item.attributeSet.title == "Black PLA")
        #expect(item.attributeSet.contentDescription == "Bin 2")
        #expect(item.attributeSet.keywords == ["#4", "PLA", "spools"])
        #expect(item.expirationDate == clock.now.addingTimeInterval(30 * 86400))
        let target = try #require(pages.target(forIdentifier: "page:spools:spool-4"))
        #expect(target.hob == "spools")
        #expect(target.path == "/spool/4")
    }

    @Test func setReplacesRemoveTakesOutAndClearEmpties() async throws {
        try await call("set", Self.items([Self.item("a"), Self.item("b")]))
        try await call("set", Self.items([Self.item("b"), Self.item("c"), Self.item("d:1")]))
        #expect(index.ids == ["page:spools:b", "page:spools:c", "page:spools:d:1"])
        try await call("remove", Self.ids(["c"]))
        #expect(index.ids == ["page:spools:b", "page:spools:d:1"])
        #expect(pages.target(forIdentifier: "page:spools:c")?.path == "/")
        try await call("clear", .null)
        #expect(index.ids.isEmpty)
        #expect(file.read().hobs.isEmpty)
    }

    @Test func aHobOnlyReachesItsOwnItems() async throws {
        try await call("set", Self.items([Self.item("a")]), as: "spools")
        try await call("set", Self.items([Self.item("a", url: "/mine")]), as: "mam")
        // Ids that spell another hob's identifier stay under the caller.
        try await call("set", Self.items([Self.item("page:spools:a"), Self.item("a", url: "/mine")]), as: "mam")
        try await call("remove", Self.ids(["page:spools:a", "spools:a"]), as: "mam")
        try await call("clear", .null, as: "mam")
        #expect(index.ids == ["page:spools:a"])
        #expect(pages.target(forIdentifier: "page:spools:a")?.path == "/spool/4")
    }

    @Test func aHobAppTakesOnlyItsHobAndAPreviewNothing() async throws {
        await #expect(throws: BridgeError.self) { try await call("set", Self.items([Self.item("a")]), as: "mam", only: "spools") }
        for method in ["set", "remove", "clear"] {
            await #expect(throws: BridgeError.self) { try await call(method, Self.items([Self.item("a")]), as: "fix-it--spools") }
        }
        #expect(index.ids.isEmpty)
        try await call("set", Self.items([Self.item("a")]), as: "spools", only: "spools")
        #expect(index.ids == ["page:spools:a"])
    }

    @Test func refusesTooMuchAndPathsThatLeaveTheHob() async throws {
        try await call("set", Self.items([Self.item("keep")]))
        let long = String(repeating: "x", count: 301)
        let bad: [JSONValue] = [
            Self.items((0 ... 500).map { Self.item("\($0)") }),
            Self.items([Self.item("a"), Self.item("a")]),
            Self.items([Self.item("")]),
            Self.items([Self.item(String(repeating: "x", count: 101))]),
            Self.items([Self.item("a", title: "")]),
            Self.items([Self.item("a", title: String(repeating: "x", count: 101))]),
            Self.items([Self.item("a", extra: ["description": .string(long)])]),
            Self.items([Self.item("a", extra: ["keywords": .array((0 ... 10).map { .string("\($0)") })])]),
            Self.items([Self.item("a", extra: ["keywords": .array([.string(String(repeating: "x", count: 61))])])]),
            Self.items([Self.item("a", extra: ["keywords": .array([.number(1)])])]),
            .object([:]),
        ]
        for args in bad {
            await #expect(throws: BridgeError.self) { try await call("set", args) }
        }
        #expect(index.ids == ["page:spools:keep"])
        try await call("set", Self.items((1 ... 500).map { Self.item("\($0)") }))
        #expect(index.items.count == 500)
    }

    @Test(arguments: [
        "https://evil.example/", "//evil.example/", "spool/4", "", "/a\\b", "/../mam/", "/a/../../secrets", "/./x",
        "/%2e%2E/mam", "/a/%2E./b", "/..%2fmam", "/..%5cmam", "/a b", "/\t/evil.example", "/a\n", "/%zz",
    ])
    func refusesThePath(url: String) {
        #expect(!SpotlightPageItem.isHobPath(url))
    }

    @Test(arguments: ["/", "/spool/4", "/#tonight", "/add?url=https%3A%2F%2Fexample.com%2F..%2F", "/a..b/c%20d", "/p#/../x"])
    func takesThePath(url: String) {
        #expect(SpotlightPageItem.isHobPath(url))
    }

    @Test func anUnchangedListIsIndexedAgainOnlyAfterADayOrAFailure() async throws {
        let list = Self.items([Self.item("a")])
        index.fails = true
        await #expect(throws: (any Error).self) { try await call("set", list) }
        index.fails = false
        try await call("set", list)
        try await call("set", list)
        #expect(index.additions == 1)
        clock.now += 86400
        try await call("set", list)
        #expect(index.additions == 2)
    }

    @Test func signingOutRemovesEverythingEvenWhileASetIsStillIndexing() async throws {
        let pages = pages
        _ = await pages.signedIn(to: URL(string: "https://hobwork.example.com")).result
        index.delay = .milliseconds(100)
        let bridge = SpotlightBridge(pages: pages, available: true)
        let slow = Task { try await bridge.call("set", args: Self.items([Self.item("a")]), context: context("spools")) }
        try await Task.sleep(for: .milliseconds(20))
        _ = await pages.signedIn(to: nil).result
        _ = try await slow.value
        #expect(index.ids.isEmpty)
        #expect(pages.target(forIdentifier: "page:spools:a")?.path == "/")
        #expect(file.read().hobs.isEmpty)
    }

    @Test func anotherHostDropsTheItemsAndTheSameOneKeepsThem() async throws {
        let pages = pages
        _ = await pages.signedIn(to: URL(string: "https://hobwork.example.com")).result
        try await call("set", Self.items([Self.item("a")]))
        _ = await pages.signedIn(to: URL(string: "https://hobwork.example.com")).result
        #expect(index.ids == ["page:spools:a"])
        _ = await pages.signedIn(to: URL(string: "https://other.example.com")).result
        #expect(index.ids.isEmpty)
    }

    @Test func dropsTheItemsOfHobsNoLongerListed() async throws {
        try await call("set", Self.items([Self.item("a")]), as: "spools")
        try await call("set", Self.items([Self.item("a")]), as: "mam")
        _ = await pages.keep(hobs: ["mam"]).result
        #expect(index.ids == ["page:mam:a"])
        #expect(Set(file.read().hobs.keys) == ["mam"])
    }

    @Test func onlyPageItemIdentifiersHaveATarget() {
        for other in ["hob:spools", "page:spools", "page::a", "local:spools:a"] {
            #expect(pages.target(forIdentifier: other) == nil)
        }
    }

    @Test func hasNoMethodsWhereSearchIsNotAvailable() {
        #expect(SpotlightBridge(pages: pages, available: false).methods.isEmpty)
        #expect(SpotlightBridge(pages: pages, available: true).methods == ["set", "remove", "clear"])
    }

    @Test func aRealPageReachesTheBridgeThroughTheScript() async throws {
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .nonPersistent()
        let bridge = NativeBridge(
            controller: configuration.userContentController,
            gatekeeper: BridgeGatekeeper(store: MemoryPermissionStore(), prompter: FakePrompter(answer: false))
        )
        bridge.router.register(SpotlightBridge(pages: pages, available: true))
        bridge.configure(policy: policy)
        let presenter = FakePresenter()
        let webView = WKWebView(frame: .zero, configuration: configuration)
        bridge.attach(to: webView, presenter: presenter)
        let origin = "https://spools.apps.hobwork.example.com/"
        webView.loadHTMLString("<!doctype html><title>t</title>", baseURL: URL(string: origin)!)
        for _ in 0 ..< 100 {
            if try await webView.evaluateJavaScript("document.readyState") as? String == "complete",
               webView.url?.absoluteString == origin, !webView.isLoading { break }
            try await Task.sleep(for: .milliseconds(50))
        }
        let reply = try await webView.callAsyncJavaScript("""
        const native = window.hobworkNative
        const set = await native.call('spotlight', 'set', { items: [{ id: 'spool-4', title: 'Black PLA', url: '/spool/4' }] })
        const bad = await native.call('spotlight', 'set', { items: [{ id: 'x', title: 'X', url: '/../mam/' }] })
        return [native.capabilities.spotlight.join(','), set.ok, bad.ok, bad.error.code]
        """, contentWorld: .page) as? [Any]
        #expect(reply?[0] as? String == "clear,remove,set")
        #expect(reply?[1] as? Bool == true)
        #expect(reply?[2] as? Bool == false)
        #expect(reply?[3] as? String == "failed")
        #expect(index.ids == ["page:spools:spool-4"])
    }

    @Test func theAppsRegisterItClearItAndOpenTaps() throws {
        let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
        func source(_ path: String) throws -> String { try String(contentsOf: root.appending(path: path), encoding: .utf8) }
        let app = try source("Hobwork/App/AppModel.swift")
        #expect(app.contains("router.register(SpotlightBridge())"))
        #expect(app.contains("SpotlightPages.shared.signedIn(to: nil)"))
        #expect(app.contains("SpotlightPages.shared.signedIn(to: pairing.host)"))
        #expect(try source("Hobwork/App/HobworkApp.swift").contains("delegate.model.openSearchResult(id)"))
        let hobApp = try source("HobApp/HobAppModel.swift")
        #expect(hobApp.contains("router.register(SpotlightBridge(hob: hob))"))
        #expect(hobApp.components(separatedBy: "SpotlightPages.shared.signedIn(to: nil)").count == 2)
        #expect(try source("HobApp/HobApp.swift").contains("model.openSearchResult(id)"))
    }
}

/// Against the simulator's own search index, under a hob name no real hob has.
@MainActor
struct SpotlightSystemIndexTests {
    private func found(_ title: String) async throws -> [String] {
        let context = CSSearchQueryContext()
        context.fetchAttributes = ["title"]
        let query = CSSearchQuery(queryString: "title == \"\(title)\"", queryContext: context)
        var ids: [String] = []
        for try await result in query.results { ids.append(result.item.uniqueIdentifier) }
        return ids
    }

    private func waitFor(_ title: String, count: Int) async throws -> [String] {
        var ids = try await found(title)
        for _ in 0 ..< 600 where ids.count != count {
            try await Task.sleep(for: .milliseconds(100))
            ids = try await found(title)
        }
        return ids
    }

    @Test func itemsReachIPhoneSearchAndLeaveIt() async throws {
        guard CSSearchableIndex.isIndexingAvailable() else { return }
        let file = SharedFile<SpotlightPages.Record>(
            url: FileManager.default.temporaryDirectory.appending(path: "spotlight-\(UUID().uuidString).json"), empty: .init()
        )
        let pages = SpotlightPages(file: file)
        let title = "Mockfilament \(UUID().uuidString.prefix(8))"
        let item = SpotlightPageItem(id: "one", title: title, description: nil, keywords: [], url: "/spool/1")
        try await pages.set([item], hob: "mock-search")
        #expect(try await waitFor(title, count: 1) == ["page:mock-search:one"])
        try await pages.clear(hob: "mock-search")
        #expect(try await waitFor(title, count: 0).isEmpty)
        // Signing out deletes the parent domain, which has to reach every hob's below it.
        try await pages.set([item], hob: "mock-search")
        #expect(try await waitFor(title, count: 1) == ["page:mock-search:one"])
        _ = await pages.signedIn(to: nil).result
        #expect(try await waitFor(title, count: 0).isEmpty)
    }
}
