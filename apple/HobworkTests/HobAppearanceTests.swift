import Foundation
import Testing
@testable import Hobwork

/// The hob app's appearance setting and its `app.appearance` / `app.setAppearance` bridge methods.
@MainActor
struct HobAppearanceTests {
    let policy = LinkPolicy(host: URL(string: "https://hobwork.example.com")!)
    let presenter = FakePresenter()

    var filament: HobOrigin {
        policy.hobOrigin(scheme: "https", host: "filament.apps.hobwork.example.com", port: nil)!
    }

    func router(_ appearance: HobAppearanceSetting) -> BridgeRouter {
        let router = BridgeRouter(
            gatekeeper: BridgeGatekeeper(store: MemoryPermissionStore(), prompter: FakePrompter(answer: false)),
            deliver: { _, _ in true }
        )
        router.register(AppInfoBridge(deviceName: { "iPhone" }, person: { nil }, appearance: appearance))
        return router
    }

    func call(_ router: BridgeRouter, _ method: String, _ args: JSONValue = .null) async -> JSONValue {
        await router.handle(
            body: .object([
                "capability": .string("app"),
                "method": .string(method),
                "args": args,
                "page": .string("p1"),
            ]),
            origin: filament,
            frame: Frame(),
            presenter: presenter
        )
    }

    @Test func startsDarkAndRemembersTheChoice() async {
        let name = "HobAppearanceTests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: name)!
        defaults.removePersistentDomain(forName: name)
        defer { defaults.removePersistentDomain(forName: name) }

        let setting = HobAppearanceSetting(defaults: defaults)
        #expect(setting.mode == .dark)
        let router = router(setting)
        #expect(router.manifest["app"] == ["appearance", "info", "setAppearance"])

        let set = await call(router, "setAppearance", .object(["mode": .string("dark")]))
        #expect(set == .object(["ok": .bool(true), "value": .null]))
        #expect(defaults.string(forKey: "hobAppearance") == "dark")
        let dark = await call(router, "appearance")
        #expect(dark == .object(["ok": .bool(true), "value": .object(["mode": .string("dark")])]))

        _ = await call(router, "setAppearance", .object(["mode": .string("light")]))
        #expect(setting.mode == .light)
        #expect(defaults.string(forKey: "hobAppearance") == "light")
        // A fresh setting reads the stored value, as after a relaunch.
        #expect(HobAppearanceSetting(defaults: defaults).mode == .light)
    }

    @Test func refusesOtherModesAndChangesNothing() async {
        let name = "HobAppearanceTests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: name)!
        defaults.removePersistentDomain(forName: name)
        defer { defaults.removePersistentDomain(forName: name) }

        let setting = HobAppearanceSetting(defaults: defaults)
        let router = router(setting)
        let other = await call(router, "setAppearance", .object(["mode": .string("sepia")]))
        #expect(other["error"]?["code"] == .string("failed"))
        let missing = await call(router, "setAppearance")
        #expect(missing["error"]?["code"] == .string("failed"))
        #expect(setting.mode == .dark)
        #expect(defaults.string(forKey: "hobAppearance") == nil)
    }

    @Test func asksNothing() {
        let name = "HobAppearanceTests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: name)!
        defaults.removePersistentDomain(forName: name)
        defer { defaults.removePersistentDomain(forName: name) }

        let bridge = AppInfoBridge(deviceName: { nil }, person: { nil }, appearance: HobAppearanceSetting(defaults: defaults))
        #expect(bridge.permission(for: "appearance") == nil)
        #expect(bridge.permission(for: "setAppearance") == nil)
    }

    @Test func theHobworkAppHasNoAppearance() async {
        let router = BridgeRouter(
            gatekeeper: BridgeGatekeeper(store: MemoryPermissionStore(), prompter: FakePrompter(answer: false)),
            deliver: { _, _ in true }
        )
        router.register(AppInfoBridge(deviceName: { nil }, person: { nil }))
        #expect(router.manifest["app"] == ["info"])
        let set = await call(router, "setAppearance", .object(["mode": .string("dark")]))
        #expect(set["error"]?["code"] == .string("unavailable"))
        let get = await call(router, "appearance")
        #expect(get["error"]?["code"] == .string("unavailable"))
    }

    @Test func openKeysCallsTheAppAndHobAppsHaveNone() async {
        var opened = 0
        let router = BridgeRouter(
            gatekeeper: BridgeGatekeeper(store: MemoryPermissionStore(), prompter: FakePrompter(answer: false)),
            deliver: { _, _ in true }
        )
        router.register(AppInfoBridge(deviceName: { nil }, person: { nil }, openKeys: { opened += 1 }))
        #expect(router.manifest["app"] == ["info", "openKeys"])
        _ = await call(router, "openKeys")
        #expect(opened == 1)

        let hobApp = BridgeRouter(
            gatekeeper: BridgeGatekeeper(store: MemoryPermissionStore(), prompter: FakePrompter(answer: false)),
            deliver: { _, _ in true }
        )
        hobApp.register(AppInfoBridge(deviceName: { nil }, person: { nil }))
        let refused = await call(hobApp, "openKeys")
        #expect(refused["error"]?["code"] == .string("unavailable"))
    }
}

/// The hob apps carry the Hobwork app's alarms: the bridge is registered and iOS has its purpose string.
struct HobAppAlarmsWiringTests {
    private func read(_ path: String) throws -> String {
        let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
        return try String(contentsOf: root.appending(path: path), encoding: .utf8)
    }

    @Test func hobAppsRegisterAlarmsAndExplainTheirUse() throws {
        #expect(try read("HobApp/HobAppModel.swift").contains("router.register(AlarmsBridge("))
        let project = try read("project.yml")
        let hobApp = try #require(project.range(of: "\n  HobApp:\n"))
        #expect(project[hobApp.upperBound...].contains("NSAlarmKitUsageDescription: $(HOB_APP_NAME)"))
    }
}

/// The Hobwork app's Appearance choices: order, default, storing and the scheme each applies.
@MainActor
struct AppearanceChoiceTests {
    func defaults() -> (UserDefaults, () -> Void) {
        let name = "AppearanceChoiceTests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: name)!
        defaults.removePersistentDomain(forName: name)
        return (defaults, { defaults.removePersistentDomain(forName: name) })
    }

    @Test func offersDarkLightMatchPhoneInThatOrder() {
        #expect(HobAppearance.choices.map(\.title) == ["Dark", "Light", "Match phone"])
    }

    @Test func eachChoiceAppliesItsScheme() {
        #expect(HobAppearance.dark.colorScheme == .dark)
        #expect(HobAppearance.light.colorScheme == .light)
        #expect(HobAppearance.system.colorScheme == nil)
    }

    @Test func startsDarkAndKeepsTheChoice() {
        let (defaults, cleanup) = defaults()
        defer { cleanup() }
        let setting = HobAppearanceSetting(defaults: defaults)
        #expect(setting.mode == .dark)
        setting.mode = .system
        #expect(defaults.string(forKey: HobAppearanceSetting.key) == "system")
        #expect(HobAppearanceSetting(defaults: defaults).mode == .system)
    }

    @Test func searchFindsAppearanceByTheme() {
        #expect(SettingsItem.visible(query: "theme", paired: true).contains(.appearance))
        #expect(SettingsItem.visible(query: "match phone", paired: true).contains(.appearance))
    }
}
