import Foundation
import Testing
@testable import Hobwork

@MainActor
struct ShortcutsBridgeTests {
    let policy = LinkPolicy(host: URL(string: "https://hobwork.example.com")!)
    let file = SharedFile<[HobShortcut]>(url: FileManager.default.temporaryDirectory.appending(path: "shortcuts-\(UUID().uuidString).json"), empty: [])
    var changes = Counter()

    final class Counter { var count = 0 }

    func origin(_ hob: String) -> HobOrigin { policy.hobOrigin(scheme: "https", host: "\(hob).apps.hobwork.example.com", port: nil)! }

    func call(_ hob: String, as page: String, _ args: JSONValue) async throws -> JSONValue {
        let counter = changes
        let bridge = ShortcutsBridge(hob: hob, file: file) { counter.count += 1 }
        let context = BridgeContext(origin: origin(page), presenter: FakePresenter(), emit: { _, _ in })
        return try await bridge.call("set", args: args, context: context)
    }

    static func list(_ items: [(String, String, String)]) -> JSONValue {
        .object(["shortcuts": .array(items.map { .object(["id": .string($0.0), "title": .string($0.1), "url": .string($0.2)]) })])
    }

    @Test func savesTheListAndSaysSoOnlyWhenItChanged() async throws {
        let list = Self.list([("light", "Light a candle", "/#light"), ("burning", "What is burning", "/#tonight")])
        _ = try await call("wickula", as: "wickula", list)
        #expect(file.read() == [HobShortcut(id: "light", title: "Light a candle", url: "/#light"), HobShortcut(id: "burning", title: "What is burning", url: "/#tonight")])
        #expect(changes.count == 1)
        _ = try await call("wickula", as: "wickula", list)
        #expect(changes.count == 1)
    }

    @Test func refusesAnotherHobsPageMoreThanTenAndBadPaths() async {
        await #expect(throws: BridgeError.self) { try await call("wickula", as: "spools", Self.list([("a", "A", "/")])) }
        let eleven = (1 ... 11).map { ("id\($0)", "Title \($0)", "/#\($0)") }
        await #expect(throws: BridgeError.self) { try await call("wickula", as: "wickula", Self.list(eleven)) }
        for bad in ["https://evil.example/", "//evil.example", "page", "/a\\b"] {
            await #expect(throws: BridgeError.self) { try await call("wickula", as: "wickula", Self.list([("a", "A", bad)])) }
        }
        await #expect(throws: BridgeError.self) { try await call("wickula", as: "wickula", Self.list([("a", "A", "/"), ("a", "B", "/b")])) }
        #expect(file.read().isEmpty)
    }

    @Test func hobAppsRegisterShortcutsAndHandOffThePage() throws {
        let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
        let model = try String(contentsOf: root.appending(path: "HobApp/HobAppModel.swift"), encoding: .utf8)
        #expect(model.contains("router.register(ShortcutsBridge(hob: hob)"))
        #expect(model.contains("HobShortcutHandoff.pending"))
    }
}
