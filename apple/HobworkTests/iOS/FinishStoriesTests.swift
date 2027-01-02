import Foundation
import Testing
import UIKit
@testable import Hobwork

@MainActor
struct LocalAddressTests {
    @Test func plainHttpOnlyReachesPrivateAddresses() {
        for host in ["localhost", "nas.local", "10.0.0.2", "172.16.0.1", "172.31.255.1", "192.168.1.5", "169.254.3.4", "127.0.0.1", "100.100.1.1", "::1", "[fe80::1]", "fd12:3456::1"] {
            #expect(HostURL.isLocal(host), "\(host)")
        }
        for host in ["8.8.8.8", "172.32.0.1", "192.169.0.1", "100.63.0.1", "2001:db8::1", "example.com", "1.2.3"] {
            #expect(!HostURL.isLocal(host), "\(host)")
        }
    }
}

@MainActor
struct HostRefusalTests {
    @Test func onlyTheHostsOwnAnswerRemovesTheDevice() {
        #expect(HostAPI.refusesDevice(Data(#"{"error":"Send a device token of a paired device as Authorization: Bearer"}"#.utf8)))
        #expect(!HostAPI.refusesDevice(Data(#"{"error":"unauthorized"}"#.utf8)))
        #expect(!HostAPI.refusesDevice(Data("<html>Sign in</html>".utf8)))
    }
}

@MainActor
struct NotificationPathTests {
    @Test func openStaysOnTheHobsOwnOrigin() {
        #expect(LocalNotificationsBridge.isPath("/spools/42"))
        for other in ["//evil.example", "/\\evil.example", "https://evil.example", "spools"] {
            #expect(!LocalNotificationsBridge.isPath(other), "\(other)")
        }
    }
}

@MainActor
struct PlainErrorTests {
    private struct Odd: Error {}

    @Test func offlineTimeoutAndOtherErrorsArePlain() {
        #expect(PlainError.text(URLError(.notConnectedToInternet)) == "This device is offline. Connect to the internet and try again.")
        #expect(PlainError.text(URLError(.timedOut)).hasPrefix("The server took too long to answer."))
        #expect(PlainError.text(URLError(.badServerResponse)) == "Couldn't reach the server. Check your connection and try again.")
        #expect(PlainError.text(HostError.failed(status: 500, message: nil)) == "The host answered with HTTP 500.")
        #expect(PlainError.text(Odd()) == PlainError.generic)
    }
}

@MainActor
struct WidgetCacheTests {
    private let host = URL(string: "https://h.example.com")!
    private let directory = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString, directoryHint: .isDirectory)

    @Test func theLastContentIsKeptForItsHostUntilSignOut() {
        let content = WidgetContent(title: "Spools", subtitle: "3 low")
        let at = Date(timeIntervalSince1970: 1_800_000_000)
        WidgetCache.save(content, as: "hob-spools", host: host, now: at, in: directory)
        let cached: Cached<WidgetContent>? = WidgetCache.load("hob-spools", host: host, in: directory)
        #expect(cached?.value == content && cached?.at == at)
        let other: Cached<WidgetContent>? = WidgetCache.load("hob-spools", host: URL(string: "https://other.example.com")!, in: directory)
        #expect(other == nil)
        WidgetCache.clear(in: directory)
        let cleared: Cached<WidgetContent>? = WidgetCache.load("hob-spools", host: host, in: directory)
        #expect(cleared == nil)
    }

    @Test func oldContentSaysWhenItIsFrom() {
        let at = Date(timeIntervalSince1970: 1_800_000_000)
        let old = WidgetContent(title: "Spools", subtitle: "3 low").stale(since: at, now: at.addingTimeInterval(60))
        #expect(old.subtitle?.hasPrefix("3 low · Updated ") == true)
        #expect(WidgetContent(title: "Spools").stale(since: at, now: at).subtitle?.hasPrefix("Updated ") == true)
    }
}

@MainActor
struct LockTests {
    @Test func theSwitchStaysOffWithoutAPasscode() {
        #expect(LockRules.turned(on: true, canUnlock: false) == (false, LockRules.needsPasscode))
        #expect(LockRules.turned(on: true, canUnlock: true) == (true, nil))
        #expect(LockRules.turned(on: false, canUnlock: false) == (false, nil))
    }

    @Test func theCoverIsAboveSheetsAndAlerts() throws {
        let lock = LockWindow()
        lock.show(LockScreen(active: true, canUnlock: true, unlock: {}, signOut: {}))
        let window = try #require(lock.window)
        #expect(window.windowLevel.rawValue > UIWindow.Level.alert.rawValue)
        #expect(!window.isHidden && window.accessibilityViewIsModal)
        let behind = window.windowScene?.windows.filter { $0 !== window && $0.windowLevel == .normal } ?? []
        let silenced = behind.filter { $0.accessibilityElementsHidden }.count
        #expect(silenced == behind.count)
        lock.hide()
        let stillSilent = behind.filter { $0.accessibilityElementsHidden }.count
        #expect(lock.window == nil && stillSilent == 0)
    }
}

@MainActor
struct SmallFixTests {
    @Test func noTwoMoreMenuItemsOpenTheSamePlace() {
        #expect(Set(HobsMenuItem.allCases.map(\.path)).count == HobsMenuItem.allCases.count)
    }

    @Test func theBadgeIsNamedAndStaysOffWhileFirstConnecting() {
        #expect(MainView.settingsBadge(state: .connecting, everConnected: false, demo: false) == nil)
        #expect(MainView.settingsBadge(state: .connecting, everConnected: true, demo: false) != nil)
        #expect(MainView.settingsBadge(state: .connected, everConnected: true, demo: false) == nil)
        #expect(MainView.settingsBadge(state: .stopped, everConnected: false, demo: true) == nil)
    }

    @Test func quickActionsUseASymbolCloseToTheHob() {
        #expect(HobGrid.symbol("notify") == "bell")
        #expect(HobGrid.symbol("something-new") == "square.grid.2x2")
        for hob in ["burner", "home-assistant", "labels", "notify", "seedlink", "shelver", "sower", "spools", "taproot"] {
            #expect(UIImage(systemName: HobGrid.symbol(hob)) != nil, "\(hob)")
        }
    }

    @Test func theExportHoldsNoSecret() throws {
        let export = DeviceDataExport(appVersion: "1 (2)", host: "https://h.example.com", deviceName: "Phone", appearance: "dark", textSize: "Text size 100%", requireFaceID: false)
        let file = try export.write(to: FileManager.default.temporaryDirectory)
        let text = try String(contentsOf: file, encoding: .utf8)
        #expect(text.contains("https://h.example.com") && !text.lowercased().contains("token"))
    }

    @Test func aboutRowsAreSearchable() {
        for query in ["release", "licenses", "export"] {
            #expect(!SettingsItem.visible(query: query, paired: true).filter(SettingsItem.about.contains).isEmpty, "\(query)")
        }
    }
}

@MainActor
@Suite(.serialized)
struct KeptLinkTests {
    @Test func aLinkTappedWhileSignedOutOpensAfterPairingAndSignOutRedrawsWidgets() async throws {
        let model = AppModel()
        model.removeFromHost = { _ in }
        var reloaded = 0
        model.reloadWidgets = { reloaded += 1 }
        await model.signOut()
        model.open(try #require(HobLink(hob: "spools", path: nil)?.url))
        #expect(model.notice == AppModel.connectToOpenNotice)
        #expect(model.hobPath.isEmpty)
        try await model.completePairing(
            host: #require(URL(string: "https://hobwork.invalid")),
            exchange: PairingExchange(credentials: DeviceCredentials(deviceId: 1, name: "test", token: "test-token"), push: nil)
        )
        #expect(!model.hobPath.isEmpty && model.web.fullScreen)
        await model.signOut()
        #expect(reloaded == 2)
    }
}
