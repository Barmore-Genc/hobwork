import Foundation
import Testing
@testable import Hobwork

@MainActor
struct WidgetsBridgeTests {
    let policy = LinkPolicy(host: URL(string: "https://hobwork.example.com")!)
    let file = SharedFile<HobAppWidgetData?>(url: FileManager.default.temporaryDirectory.appending(path: "widget-\(UUID().uuidString).json"), empty: nil)
    var changes = Counter()

    final class Counter { var count = 0 }

    func origin(_ hob: String) -> HobOrigin { policy.hobOrigin(scheme: "https", host: "\(hob).apps.hobwork.example.com", port: nil)! }

    func call(_ args: JSONValue, method: String = "set", hob: String = "wickula", as page: String = "wickula") async throws -> JSONValue {
        let counter = changes
        let bridge = WidgetsBridge(hob: hob, file: file) { counter.count += 1 }
        return try await bridge.call(method, args: args, context: BridgeContext(origin: origin(page), presenter: FakePresenter(), emit: { _, _ in }))
    }

    static func widget(_ lines: Int = 2, url: String? = "/#tonight") -> JSONValue {
        var object: [String: JSONValue] = [
            "title": .string("Burning now"),
            "lines": .array((0 ..< lines).map { .object(["label": .string("Room \($0)"), "value": .string("Cookie")]) }),
        ]
        if let url { object["url"] = .string(url) }
        return .object(object)
    }

    @Test func savesWhatThePageSetAndSaysSoOnlyWhenItChanged() async throws {
        _ = try await call(Self.widget())
        let saved = try #require(file.read())
        #expect(saved.title == "Burning now")
        #expect(saved.lines.count == 2)
        #expect(saved.url == "/#tonight")
        #expect(changes.count == 1)
        _ = try await call(Self.widget())
        #expect(changes.count == 1)
        _ = try await call(Self.widget(3))
        #expect(changes.count == 2)
        _ = try await call(.object([:]), method: "clear")
        #expect(file.read() == nil)
        #expect(changes.count == 3)
    }

    @Test func refusesMoreThanFourLinesAHostileUrlAndAnotherHobsWidget() async throws {
        await #expect(throws: BridgeError.self) { _ = try await call(Self.widget(5)) }
        await #expect(throws: BridgeError.self) { _ = try await call(Self.widget(1, url: "//evil.example/")) }
        await #expect(throws: BridgeError.self) { _ = try await call(Self.widget(1, url: "https://evil.example/")) }
        await #expect(throws: BridgeError.self) { _ = try await call(.object(["lines": .array([])])) }
        await #expect(throws: BridgeError.self) { _ = try await call(Self.widget(), as: "sower") }
        #expect(file.read() == nil)
        #expect(changes.count == 0)
    }

    @Test func theHobAppRegistersItAndTheWidgetIsEmbedded() throws {
        let root = #filePath.replacingOccurrences(of: "HobworkTests/WidgetsBridgeTests.swift", with: "")
        let model = try String(contentsOfFile: root + "HobApp/HobAppModel.swift", encoding: .utf8)
        #expect(model.contains("router.register(WidgetsBridge(hob: hob)"))
        let project = try String(contentsOfFile: root + "project.yml", encoding: .utf8)
        #expect(project.contains("- target: HobAppWidgets"))
    }
}
