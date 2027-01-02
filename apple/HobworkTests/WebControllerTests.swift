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

/// A page that finished loading and drew nothing, as when its script and style sheet do not
/// load: WebKit reports that as a finished load, with no error.
@MainActor
@Suite(.serialized)
struct BlankPageTests {
    final class Sessions {
        var paths: [String] = []
    }

    static let delay: Duration = .milliseconds(300)
    static let broken = """
    <link rel="stylesheet" href="/assets/index.css"><div id="root"></div><script src="/assets/index.js"></script>
    """

    let web = WebController()
    let sessions = Sessions()
    var window: AnyObject?

    /// Opens a hob whose page is `body`, on screen as in the app.
    mutating func open(_ body: String) async throws -> LocalPages {
        let pages = try await LocalPages([
            "/": .init(body: "<!doctype html><body style=\"margin:0\">\(body)"),
            "/slow.png": .init(body: "", hangs: true),
        ])
        window = try onScreen(web)
        web.blankCheckDelay = Self.delay
        web.configure(
            host: pages.host,
            requestWebSession: { [sessions] path in
                sessions.paths.append(path)
                return pages.host.appending(path: path)
            },
            onUnauthorized: {}
        )
        try #require(try await eventually { web.hasLoaded })
        return pages
    }

    /// Long enough for the check, and for a reload it might start.
    func settle() async throws {
        try await Task.sleep(for: Self.delay * 4)
    }

    /// The link that signs the web view in works once, so Try Again needs a new one.
    @Test mutating func tryingAgainAfterAFailedSignInAsksForANewLink() async throws {
        // Nothing listens on port 1.
        let host = URL(string: "http://localhost:1")!
        web.configure(
            host: host,
            requestWebSession: { [sessions] path in
                sessions.paths.append(path)
                return host.appending(path: "auth/device")
            },
            onUnauthorized: {}
        )
        try #require(try await eventually { web.loadError != nil })
        web.refresh()
        #expect(try await eventually { sessions.paths.count == 2 })
        #expect(sessions.paths == ["/", "/"])
    }

    @Test mutating func aPageWithoutItsScriptAndStyleSheetIsBlank() async throws {
        _ = try await open(Self.broken)
        #expect(try await eventually { web.isBlank })
    }

    @Test(arguments: [
        "<div id=\"root\"> \n </div>",
        "<p style=\"display:none\">Spools</p>",
        "<p style=\"visibility:hidden\">Spools</p>",
        "<div style=\"opacity:0\"><p>Spools</p><button>Add</button></div>",
        "<img src=\"/missing.png\" width=\"40\" height=\"40\">",
        // The host's own message for a page that did not start.
        "<div id=\"root\"><div id=\"hobwork-not-started\"><form><p>This page has not started yet.</p><button>Try again</button></form></div></div>",
    ])
    mutating func nothingToSeeIsBlank(body: String) async throws {
        _ = try await open(body)
        #expect(try await eventually { web.isBlank }, "\(body)")
    }

    @Test(arguments: [
        "<p>Spools</p>",
        "<svg width=\"40\" height=\"40\"><circle cx=\"20\" cy=\"20\" r=\"20\"/></svg>",
        "<img src=\"data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' width='40' height='40'/>\">",
        "<canvas width=\"40\" height=\"40\"></canvas>",
        "<video width=\"40\" height=\"40\"></video>",
        "<iframe width=\"40\" height=\"40\"></iframe>",
        "<input>",
        "<button></button>",
        "<div id=\"host\"></div><script>host.attachShadow({mode:'open'}).innerHTML = '<p>Spools</p>'</script>",
        // A field someone is typing in, even one that cannot be seen.
        "<input id=\"q\" style=\"opacity:0\"><script>q.focus()</script>",
        // What a page shows while it waits: a spinner, skeleton rows, a colored
        // block, a progress bar and a picture still on its way.
        "<div id=\"root\"><div style=\"width:40px;height:40px;border:4px solid gray;border-top-color:transparent;border-radius:50%\"></div></div>",
        "<div id=\"root\"><div><div style=\"height:20px;background:#ccc\"></div><div style=\"height:20px;background:#ccc\"></div></div></div>",
        "<div id=\"root\"><div style=\"width:80px;height:80px;background:teal\"></div></div>",
        "<div id=\"root\"><progress></progress></div>",
        "<div id=\"root\"></div><script>onload = () => setTimeout(() => root.innerHTML = '<img src=\"/slow.png\" width=\"40\" height=\"40\">')</script>",
    ])
    mutating func aDrawnPageIsNeverCoveredOrReloaded(body: String) async throws {
        let pages = try await open(body)
        try await settle()
        await web.retryIfBlank()
        try await settle()
        #expect(!web.isBlank, "\(body)")
        #expect(pages.requests(for: "/").count == 1, "\(body)")
    }

    @Test mutating func aPageThatDrawsLateIsUncovered() async throws {
        _ = try await open("<div id=\"root\"></div><script>setTimeout(() => root.textContent = 'Spools', 1500)</script>")
        #expect(try await eventually { web.isBlank })
        #expect(try await eventually { !web.isBlank })
    }

    @Test mutating func aPageThatHasDrawnIsNotCheckedAgain() async throws {
        _ = try await open("<div id=\"root\">Spools</div><script>setTimeout(() => root.textContent = '', 1500)</script>")
        try await Task.sleep(for: .seconds(3))
        await web.retryIfBlank()
        #expect(!web.isBlank)
    }

    @Test mutating func aPageThatStaysBlankIsLookedAtLessAndLess() async throws {
        _ = try await open(Self.broken)
        try #require(try await eventually { web.isBlank })
        let before = web.blankLooks
        try await Task.sleep(for: Self.delay * 16)
        // Every 0.3 s would be 16 looks; doubling from there is 4.
        #expect((1 ... 6).contains(web.blankLooks - before), "\(web.blankLooks - before)")
    }

    /// The Activity tab's page loads before the tab is ever opened.
    @Test mutating func aPageThatIsNotOnScreenIsNotLookedAtUntilItIs() async throws {
        let pages = try await LocalPages(["/": .init(body: "<!doctype html><div id=\"root\"></div>")])
        web.blankCheckDelay = Self.delay
        web.configure(host: pages.host, requestWebSession: { pages.host.appending(path: $0) }, onUnauthorized: {})
        try #require(try await eventually { web.hasLoaded })
        try await Task.sleep(for: Self.delay * 8)
        #expect(web.blankLooks <= 1, "\(web.blankLooks)")
        window = try onScreen(web)
        #expect(try await eventually { web.isBlank })
    }

    @Test mutating func comingBackAsksForABlankPageAgainButNotForever() async throws {
        let pages = try await open(Self.broken)
        try #require(try await eventually { web.isBlank })
        // Nothing reloads by itself.
        try await settle()
        #expect(pages.requests(for: "/").count == 1)
        for attempt in [2, 3, 3, 3] {
            await web.retryIfBlank()
            #expect(try await eventually { pages.requests(for: "/").count == attempt })
            try await settle()
            #expect(pages.requests(for: "/").count == attempt)
            #expect(web.isBlank)
        }
    }

    @Test mutating func tryAgainOnABlankPageAsksTheServerForEverything() async throws {
        let pages = try await open(Self.broken)
        try #require(try await eventually { web.isBlank })
        await web.tryAgain()
        #expect(try await eventually { pages.requests(for: "/").count == 2 })
        #expect(pages.requests(for: "/").last?.lowercased().contains("cache-control: no-cache") == true)
    }

    /// It drew after the last look, so there is nothing to reload.
    @Test mutating func tryAgainUncoversAPageThatHasDrawnSinceTheLastLook() async throws {
        let pages = try await open(#"<div id="root"></div>"#)
        try #require(try await eventually { web.isBlank })
        _ = try await web.webView.evaluateJavaScript("document.getElementById('root').textContent = 'Spools'")
        await web.tryAgain()
        #expect(!web.isBlank)
        try await settle()
        #expect(pages.requests(for: "/").count == 1)
    }

    @Test mutating func tryAgainOnAnEmptyAddressOpensHome() async throws {
        _ = try await open("<p>Spools</p>")
        web.webView.loadHTMLString("", baseURL: nil)
        try #require(try await eventually { web.webView.url?.absoluteString == "about:blank" && !web.webView.isLoading })
        web.refresh()
        #expect(try await eventually { sessions.paths == ["/", "/"] })
    }

    @Test mutating func signingOutLeavesNothingLoaded() async throws {
        _ = try await open("<p>Spools</p>")
        await web.reset()
        try await settle()
        #expect(!web.hasLoaded)
        #expect(!web.isBlank)
    }

    /// The delegate is called directly: no process is ended.
    @Test mutating func theLoadingScreenReturnsWhenTheWebProcessEndsAndReloadsStop() async throws {
        let pages = try await open(Self.broken)
        web.webViewWebContentProcessDidTerminate(web.webView)
        #expect(!web.hasLoaded)
        try #require(try await eventually { web.hasLoaded })
        for _ in 0 ..< 4 {
            web.webViewWebContentProcessDidTerminate(web.webView)
            try await settle()
        }
        #expect(pages.requests(for: "/").count == 3)
        // With no more reloads, there is still a way to try again.
        #expect(web.isBlank)
    }
}
