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

    func connect(home: String = "/") {
        web.configure(
            host: URL(string: "https://hobwork.invalid")!,
            home: home,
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

    /// A pull down reloads a page, unless the page listens for `app.refresh`.
    @Test func aPullReloadsUnlessThePageListens() async throws {
        connect()
        let page = URL(string: "https://filament.apps.hobwork.invalid/spools")!
        #expect(web.pullAction(for: page) == .reload)
        #expect(web.pullAction(for: nil) == .reload)

        let origin = try #require(web.linkPolicy?.hobOrigin(of: page))
        let subscribe: JSONValue = .object([
            "capability": .string("bridge"),
            "method": .string("subscribe"),
            "args": .object(["event": .string("app.refresh")]),
            "page": .string("p1"),
        ])
        _ = await web.bridge.router.handle(body: subscribe, origin: origin, frame: Frame(), presenter: FakePresenter())
        #expect(web.pullAction(for: page) == .page(origin))
        // Another hob's page, and a Hobwork page, still reload.
        #expect(web.pullAction(for: URL(string: "https://sleep.apps.hobwork.invalid/")!) == .reload)
        #expect(web.pullAction(for: URL(string: "https://hobwork.invalid/")!) == .reload)
    }

    @Test func startsOnTheHobs() async throws {
        connect()
        for _ in 0 ..< 100 where sessions.paths.isEmpty {
            try await Task.sleep(for: .milliseconds(50))
        }
        #expect(sessions.paths == ["/"])
    }

    /// "Try Again" on a hob app's error screen opens that hob again, not Hobwork's own home page.
    @Test func tryAgainOpensTheHobAgain() async throws {
        connect(home: "/p/spools/")
        for _ in 0 ..< 100 where sessions.paths.isEmpty || web.loadError == nil {
            try await Task.sleep(for: .milliseconds(50))
        }
        #expect(web.loadError != nil)
        web.refresh()
        for _ in 0 ..< 100 where sessions.paths.count < 2 {
            try await Task.sleep(for: .milliseconds(50))
        }
        #expect(sessions.paths == ["/p/spools/", "/p/spools/"])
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
