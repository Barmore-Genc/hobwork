import AVFoundation
import CoreLocation
import Photos
import Testing
import UserNotifications
@testable import Hobwork

@MainActor
final class FakePermissionSource: PermissionSource {
    var states: [PermissionName: PermissionState] = [:]
    var afterAsking: PermissionState = .allowed
    private(set) var requested: [PermissionName] = []
    private(set) var settingsOpened = 0

    func state(_ name: PermissionName) async -> PermissionState { states[name] ?? .unavailable }

    func request(_ name: PermissionName) async -> PermissionState {
        requested.append(name)
        if states[name] == .notAsked { states[name] = afterAsking }
        return states[name] ?? .unavailable
    }

    func openSettings() { settingsOpened += 1 }
}

@MainActor
struct PermissionsTests {
    @Test func rowForEachStateHasTheRightWordsAndButton() {
        #expect(PermissionRowContent.make(.camera, .allowed) == .init(status: "Allowed", action: .done))
        #expect(PermissionRowContent.make(.camera, .denied) == .init(status: "Not allowed", action: .openSettings))
        #expect(PermissionRowContent.make(.camera, .notAsked) == .init(status: "Not asked yet", action: .allow))
        #expect(PermissionRowContent.make(.camera, .unavailable) == .init(status: "Not available", action: nil))
        #expect(PermissionRowContent.make(.liveActivities, .denied).status == "Off in Settings")
        #expect(PermissionRowContent.make(.backgroundRefresh, .denied).action == .openSettings)
    }

    @Test func switchesThatCannotBeAskedNeverOfferAllow() {
        #expect(PermissionRowContent.make(.nfc, .notAsked).action == nil)
        #expect(PermissionRowContent.make(.liveActivities, .notAsked).action == nil)
        #expect(PermissionRowContent.make(.timeSensitive, .notAsked).action == .allow)
    }

    @Test func systemAnswersMapToOurs() {
        #expect(PermissionMapping.capture(.authorized) == .allowed)
        #expect(PermissionMapping.capture(.denied) == .denied)
        #expect(PermissionMapping.capture(.notDetermined) == .notAsked)
        #expect(PermissionMapping.capture(.notDetermined, hasPurpose: false) == .unavailable)
        #expect(PermissionMapping.capture(.restricted) == .unavailable)
        #expect(PermissionMapping.photos(.limited) == .allowed)
        #expect(PermissionMapping.photos(.denied) == .denied)
        #expect(PermissionMapping.photos(.notDetermined) == .notAsked)
        #if os(iOS)
        #expect(PermissionMapping.location(.authorizedWhenInUse) == .allowed)
        #endif
        #expect(PermissionMapping.location(.denied) == .denied)
        #expect(PermissionMapping.location(.notDetermined, hasPurpose: false) == .unavailable)
        #expect(PermissionMapping.timeSensitive(.enabled, authorization: .authorized) == .allowed)
        #expect(PermissionMapping.timeSensitive(.disabled, authorization: .authorized) == .denied)
        #expect(PermissionMapping.timeSensitive(.enabled, authorization: .notDetermined) == .notAsked)
        #expect(PermissionMapping.timeSensitive(.notSupported, authorization: .authorized) == .unavailable)
        #expect(PermissionMapping.yesNo(true) == .allowed && PermissionMapping.yesNo(false) == .denied)
    }

    @Test func modelRefreshesAndAllowAsksThenRereads() async {
        let source = FakePermissionSource()
        source.states = [.camera: .notAsked, .photos: .denied]
        let model = PermissionsModel(source: source)
        await model.refresh()
        #expect(model.states[.camera] == .notAsked)
        await model.allow(.camera)
        #expect(source.requested == [.camera])
        #expect(model.states[.camera] == .allowed)
        #expect(model.states[.photos] == .denied)
        source.states[.photos] = .allowed
        await model.refresh()
        #expect(model.states[.photos] == .allowed)
    }

    @Test func openSettingsGoesToTheSource() {
        let source = FakePermissionSource()
        PermissionsModel(source: source).openSettings()
        #expect(source.settingsOpened == 1)
    }

    @Test func bridgeReportsEveryNameAndAsksOnRequest() async throws {
        let source = FakePermissionSource()
        source.states = [.camera: .notAsked, .photos: .denied, .notifications: .allowed]
        let bridge = PermissionsBridge(source: source)
        let router = BridgeRouter(gatekeeper: BridgeGatekeeper(store: MemoryPermissionStore(), prompter: FakePrompter(answer: true))) { _, _ in true }
        router.register(bridge)
        #expect(router.manifest["permissions"] == ["openSettings", "request", "status"])
        let context = BridgeContext(origin: HobOrigin(scheme: "https", host: "notify.apps.example.test", port: nil, hob: "notify", branch: nil, appsHost: "apps.example.test"), presenter: FakePresenter()) { _, _ in }
        let status = try await bridge.call("status", args: .null, context: context)
        #expect(status.objectValue?.count == PermissionName.allCases.count)
        #expect(status["camera"] == .string("notAsked"))
        #expect(status["photos"] == .string("denied"))
        #expect(status["notifications"] == .string("allowed"))
        #expect(status["nfc"] == .string("unavailable"))
        let after = try await bridge.call("request", args: .object(["name": .string("camera")]), context: context)
        #expect(after == .string("allowed"))
        let denied = try await bridge.call("request", args: .object(["name": .string("photos")]), context: context)
        #expect(denied == .string("denied"))
        #expect(source.requested == [.camera, .photos])
        _ = try await bridge.call("openSettings", args: .null, context: context)
        #expect(source.settingsOpened == 1)
        await #expect(throws: BridgeError.self) { try await bridge.call("request", args: .object(["name": .string("toaster")]), context: context) }
        await #expect(throws: BridgeError.self) { try await bridge.call("request", args: .null, context: context) }
    }

    @Test func settingsListsThePermissionsRow() {
        #expect(SettingsItem.visible(query: "camera", paired: true).contains(.permissions))
        #expect(SettingsItem.visible(query: "live activities", paired: true).contains(.permissions))
    }
}
