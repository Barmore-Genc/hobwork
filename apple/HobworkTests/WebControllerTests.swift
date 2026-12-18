import Foundation
import Testing
@testable import Hobwork

/// What the web view opens first. The host does not exist, so nothing loads: asking for a
/// web session at a path is the start of opening that path.
@MainActor
struct WebControllerTests {
    final class Sessions {
        var paths: [String] = []
    }

    let web = WebController()
    let sessions = Sessions()

    func connect() {
        web.configure(
            host: URL(string: "https://hobwork.invalid")!,
            requestWebSession: { [sessions] path in
                sessions.paths.append(path)
                throw URLError(.cannotFindHost)
            },
            onUnauthorized: {}
        )
    }

    /// Swipe from the left edge goes back, and a long press on a link shows no Safari preview.
    @Test func feelsLikeAnAppNotABrowser() {
        #expect(web.webView.allowsBackForwardNavigationGestures)
        #expect(!web.webView.allowsLinkPreview)
    }

    @Test func startsOnTheHobs() async throws {
        connect()
        for _ in 0 ..< 100 where sessions.paths.isEmpty {
            try await Task.sleep(for: .milliseconds(50))
        }
        #expect(sessions.paths == ["/"])
    }

    /// A tapped notification, Live Activity or icon that starts the app.
    @Test func aLinkThatStartsTheAppIsNotReplacedByTheHobs() async throws {
        connect()
        web.open(link: "/p/spools/")
        try await Task.sleep(for: .seconds(2))
        #expect(sessions.paths.isEmpty)
    }

    @Test func aLinkToAHobFillsTheScreenUntilThePersonLeaves() {
        connect()
        #expect(!web.fullScreen)
        web.open(link: "/p/spools/buy/3")
        #expect(web.fullScreen)
        web.leaveFullScreen()
        #expect(!web.fullScreen)

        web.open(link: "/p/spools/")
        web.goHome()
        #expect(!web.fullScreen)
    }

    @Test func aLinkToAHobworkPageKeepsTheBar() {
        connect()
        web.open(link: "/p/spools/")
        web.open(link: "/projects/spools")
        #expect(!web.fullScreen)
    }

    /// Settings would otherwise stay over the hob a shortcut, notification or tag opens.
    @Test func aLinkSaysSoBeforeItShows() {
        connect()
        var links = 0
        web.onLink = { links += 1 }
        web.goHome()
        #expect(links == 0)
        web.open(link: "/p/spools/")
        #expect(links == 1)
        web.enterFullScreen()
        #expect(links == 2)
    }
}
