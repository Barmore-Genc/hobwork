import Foundation
import Testing
@testable import Hobwork

@MainActor
@Suite(.serialized)
struct HostSwitchTests {
    let home = URL(string: "https://home.invalid")!
    let work = URL(string: "https://work.invalid")!

    private func exchange(_ token: String) -> PairingExchange {
        PairingExchange(credentials: DeviceCredentials(deviceId: 1, name: "test", token: token), push: nil)
    }

    /// Signed in to `home`, then `work` added on top of it.
    private func model() async throws -> AppModel {
        let model = AppModel()
        model.removeFromHost = { _ in }
        while model.pairing != nil { await model.signOut() }
        try await model.completePairing(host: home, exchange: exchange("home-token"))
        try await model.completePairing(host: work, exchange: exchange("work-token"))
        return model
    }

    private func signOutAll(_ model: AppModel) async {
        while model.pairing != nil { await model.signOut() }
    }

    @Test func addingAHostSelectsItAndKeepsTheFirst() async throws {
        let model = try await model()
        #expect(model.hosts == [home, work])
        #expect(model.pairing?.host == work)
        #expect(StoredPairing.load()?.credentials.token == "work-token")
        #expect(Keychain.load(for: home)?.token == "home-token")
        await signOutAll(model)
    }

    @Test func switchingBackUsesTheFirstSignInAgainAndRemovesNothing() async throws {
        let model = try await model()
        var removed = 0
        model.removeFromHost = { _ in removed += 1 }
        await model.switchHost(to: home)
        #expect(model.pairing?.host == home)
        #expect(StoredPairing.load()?.credentials.token == "home-token")
        #expect(model.hosts == [home, work])
        #expect(Keychain.load(for: work)?.token == "work-token")
        #expect(removed == 0)
        await signOutAll(model)
    }

    @Test func signingOutOfOneHostSelectsTheOther() async throws {
        let model = try await model()
        await model.signOut()
        #expect(model.pairing?.host == home)
        #expect(model.hosts == [home])
        #expect(Keychain.load(for: work) == nil)
        await model.signOut()
        #expect(model.pairing == nil && model.hosts.isEmpty)
        #expect(StoredPairing.load() == nil)
    }

    @Test func whatWaitsForOneHostStaysWithIt() throws {
        let defaults = try #require(UserDefaults(suiteName: "HostStashTests"))
        defaults.removePersistentDomain(forName: "HostStashTests")
        let queue = StoredEventQueue(defaults: defaults)
        queue.append(DeviceEvent(capability: "test", name: "home", data: .null))
        defaults.set(["spools": ["camera": true]], forKey: "bridgePermissions")

        HostStash.swap(from: home, to: work, defaults: defaults)
        queue.reload()
        #expect(queue.events.isEmpty)
        #expect(defaults.object(forKey: "bridgePermissions") == nil)
        queue.keep(DeviceEvent(capability: "test", name: "late", data: .null), for: home)

        HostStash.swap(from: work, to: home, defaults: defaults)
        queue.reload()
        #expect(queue.events.map(\.name) == ["home", "late"])
        #expect((defaults.object(forKey: "bridgePermissions") as? [String: [String: Bool]]) == ["spools": ["camera": true]])

        // Signed out of it: nothing of it is kept.
        HostStash.swap(from: nil, to: work, defaults: defaults)
        #expect(defaults.object(forKey: HostStash.name("pendingDeviceEvents", home)) == nil)
    }

    @Test func aSelectionFromBeforeTheListIsListed() throws {
        StoredPairing.remove()
        try Keychain.save(exchange("old").credentials, for: home)
        defer { Keychain.delete(for: home) }
        AppGroup.defaults.set(home, forKey: "host")
        AppGroup.defaults.removeObject(forKey: "hosts")
        #expect(StoredPairing.hosts == [home])
        StoredPairing.remove()
        #expect(StoredPairing.hosts.isEmpty)
    }
}
