import Foundation
import Testing
import WebKit
@testable import Hobwork

/// The web UI's Sign out, asked of the app by a real page.
@MainActor
struct WebSignOutTests {
    final class Asked {
        var count = 0
    }

    let asked = Asked()
    static let ask = "return await window.webkit.messageHandlers.hobworkSignOut.postMessage({})"

    func web(origin: (LocalPages) -> URL?, handled: Bool = true) async throws -> (WebController, LocalPages) {
        let server = try await LocalPages(["/": .init(body: "<p>page</p>")])
        let web = try await connectedWebController(host: server.host)
        if handled { web.onWebSignOut = { [asked] in asked.count += 1 } }
        try await load(web, #require(origin(server)).appending(path: "/"))
        return (web, server)
    }

    func answer(_ web: WebController) async throws -> Bool? {
        try await web.webView.callAsyncJavaScript(Self.ask, contentWorld: .page) as? Bool
    }

    @Test func theHobworkPageHandsSignOutToTheApp() async throws {
        let (web, server) = try await web(origin: \.host)
        #expect(try await answer(web) == true)
        #expect(asked.count == 1)
        _ = server
    }

    /// Another origin on the same machine stands in for a hob or any other site.
    @Test func noOtherPageCan() async throws {
        let (web, server) = try await web(origin: { URL(string: "http://127.0.0.1:\($0.port)") })
        #expect(try await answer(web) == false)
        #expect(asked.count == 0)
        _ = server
    }

    /// A hob app cannot sign out, so its pages sign out as in a browser.
    @Test func anAppThatCannotSignOutSaysSo() async throws {
        let (web, server) = try await web(origin: \.host, handled: false)
        #expect(try await answer(web) == false)
        _ = server
    }

    @Test func onlyTheHostsOwnTopPage() async throws {
        let web = try await connectedWebController(host: #require(URL(string: "https://hobwork.example.com")))
        web.onWebSignOut = { [asked] in asked.count += 1 }
        func asks(main: Bool = true, _ scheme: String = "https", _ host: String = "hobwork.example.com", _ port: Int = 0) -> Bool {
            web.handleWebSignOut(isMainFrame: main, scheme: scheme, host: host, port: port)
        }
        #expect(!asks(main: false))
        #expect(!asks("http"))
        #expect(!asks("https", "spools.apps.hobwork.example.com"))
        #expect(!asks("https", "example.org"))
        #expect(!asks("https", "hobwork.example.com", 8443))
        #expect(asked.count == 0)
        #expect(asks())
        #expect(asks("https", "hobwork.example.com", 443))
        #expect(asked.count == 2)
    }
}

@MainActor
@Suite(.serialized)
struct SignOutTests {
    func pairedModel(removal: @escaping () throws -> Void) async throws -> AppModel {
        let model = AppModel()
        model.removeFromHost = { _ in try removal() }
        try await model.completePairing(
            host: #require(URL(string: "https://hobwork.invalid")),
            exchange: PairingExchange(credentials: DeviceCredentials(deviceId: 1, name: "test", token: "test-token"), push: nil)
        )
        return model
    }

    @Test func aHostThatCannotBeReachedIsMentioned() async throws {
        let model = try await pairedModel { throw URLError(.notConnectedToInternet) }
        await model.signOut()
        #expect(model.pairing == nil)
        #expect(model.notice == "This device is still listed on your host. Remove it there.")
    }

    @Test func nothingIsSaidWhenTheHostNoLongerHasTheDevice() async throws {
        for removal in [{}, { throw HostError.unauthorized }, { throw HostError.failed(status: 404, message: "") }] as [() throws -> Void] {
            let model = try await pairedModel(removal: removal)
            await model.signOut()
            #expect(model.pairing == nil)
            #expect(model.notice == nil)
        }
    }

    @Test func theWebSignOutAsksFirst() async throws {
        var removed = 0
        let model = try await pairedModel { removed += 1 }
        #expect(model.web.handleWebSignOut(isMainFrame: true, scheme: "https", host: "hobwork.invalid", port: 0))
        #expect(model.confirmingSignOut)
        #expect(model.pairing != nil && removed == 0)
        await model.signOut()
    }
}
