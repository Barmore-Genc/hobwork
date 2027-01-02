#if os(macOS)
    import AppKit
#else
    import SafariServices
    import UIKit
#endif
import Observation
import os
import WebKit

private let log = Logger(subsystem: "dev.bgenc.hobwork", category: "web")

/// Owns the web view that shows the Hobwork web UI and project apps, and keeps it
/// signed in with one-time web session URLs from the host.
@MainActor
@Observable
final class WebController: NSObject {
    private(set) var loadError: String?
    /// Why the last page asked for did not open, shown over the page that stays.
    var linkError: String?
    /// The page last asked for, until one loads, so Try Again goes there.
    @ObservationIgnored private var requested: URL?
    /// Whether a page has finished loading since `configure`, for a loading screen until then.
    private(set) var hasLoaded = false
    private(set) var canGoBack = false
    /// The page on screen finished loading and drew nothing.
    private(set) var isBlank = false
    /// How long a page has to draw after it finished loading, before it counts as blank.
    @ObservationIgnored var blankCheckDelay: Duration = .seconds(4)
    /// How many times a page has been looked at.
    @ObservationIgnored private(set) var blankLooks = 0
    /// A page that has drawn is not checked again.
    @ObservationIgnored private var hasDrawn = false
    /// Which page is on screen, so an answer about an earlier one is dropped.
    @ObservationIgnored private var page = 0
    @ObservationIgnored private var blankCheck: Task<Void, Never>?
    /// The page that just loaded still has its time to draw.
    @ObservationIgnored private var givingTimeToDraw = false
    /// Reloads nobody asked for since a page last drew.
    @ObservationIgnored private var automaticReloads = 0
    /// A look was put off until the web view is on screen.
    @ObservationIgnored private var waitingForScreen = false
    /// The empty page `reset` loads.
    @ObservationIgnored private var emptyPage: WKNavigation?

    /// A page that stays blank, or ends the web process, would otherwise reload forever.
    private static let automaticReloadLimit = 2
    /// The longest wait between two looks at a page that stays blank.
    private static let longestWait: Duration = .seconds(30)
    private(set) var title: String?
    /// The page on screen, for the title and menu of the native frame around a hob.
    private(set) var currentURL: URL?
    /// Hides the Hobwork web header, which the app's own tabs and bar replace.
    @ObservationIgnored var hidesWebHeader = false
    /// A hob opened by a notification, a Live Activity or a link fills the screen, without
    /// Hobwork's bar, until the person leaves the app or goes to a Hobwork page.
    private(set) var fullScreen = false {
        didSet { updateSwipe() }
    }
    /// Whether an edge swipe goes back inside the web view. When it does not, on a full
    /// screen hob, the swipe leaves the hob like the back button does.
    private(set) var webSwipesBack = true
    #if os(iOS)
        /// The colour of the page, for the native strip around a full screen hob.
        private(set) var pageColor: UIColor?
    #endif
    /// The history entry a full screen hob was opened on, which a swipe does not go behind.
    @ObservationIgnored private var entryItem: WKBackForwardListItem?
    @ObservationIgnored private var awaitingEntry = false

    @ObservationIgnored var outsideLinks = OutsideLinks()
    /// A link is about to show in the web view, which nothing may cover.
    @ObservationIgnored var onLink: (() -> Void)?
    /// The web UI's Sign out was tapped. Nil leaves signing out to the web page.
    @ObservationIgnored var onWebSignOut: (() -> Void)?
    /// `alert()`, `confirm()` and `prompt()` boxes on screen.
    @ObservationIgnored let dialogs = JavaScriptDialogs()
    @ObservationIgnored let downloads = WebDownloads()
    @ObservationIgnored let webView: WKWebView
    /// `window.hobworkNative` for hob pages.
    @ObservationIgnored let bridge: NativeBridge
    @ObservationIgnored private var policy: LinkPolicy?
    @ObservationIgnored private var requestWebSession: ((String) async throws -> URL)?
    @ObservationIgnored private var onUnauthorized: (() -> Void)?
    /// Sign-ins since the web view last had a session.
    @ObservationIgnored private var signInAttempts = 0
    @ObservationIgnored private var lastReturnTo = "/"
    /// Opening a Hobwork page waits for cookies, and a link tapped meanwhile wins.
    @ObservationIgnored private var opening: Task<Void, Never>?
    @ObservationIgnored private var observations: [NSKeyValueObservation] = []

    private static let sessionCookies: Set = ["hobwork_session", "__Host-hobwork_session"]

    override init() {
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .default()
        let store: any BridgePermissionStore = PushSpace.hob == nil
            ? DefaultsPermissionStore() : AskAgainPermissionStore(base: DefaultsPermissionStore())
        let gatekeeper = BridgeGatekeeper(store: store, prompter: AlertPrompter())
        bridge = NativeBridge(controller: configuration.userContentController, gatekeeper: gatekeeper)
        let pageView = PageWebView(frame: .zero, configuration: configuration)
        webView = pageView
        webView.allowsBackForwardNavigationGestures = true
        webView.allowsLinkPreview = false
        #if os(iOS)
            // Pinch-zoom of the page is off inside the app; Safari and home-screen shortcuts keep it (rule 5.14).
            webView.scrollView.pinchGestureRecognizer?.isEnabled = false
            webView.scrollView.bouncesZoom = false
        #endif
        super.init()
        pageView.onShown = { [weak self] in self?.shown() }
        #if os(iOS)
            // Page text follows the phone's text size (rule 5.14, native-feel A3).
            bridge.ownScripts = {
                [WKUserScript(
                    source: Self.textSizeScript(percent: Self.currentTextSizePercent()),
                    injectionTime: .atDocumentStart,
                    forMainFrameOnly: true
                )]
            }
            NotificationCenter.default.addObserver(
                self,
                selector: #selector(textSizeChanged),
                name: UIContentSizeCategory.didChangeNotification,
                object: nil
            )
            NotificationCenter.default.addObserver(
                self,
                selector: #selector(textSizeChanged),
                name: TextSizeModel.changed,
                object: nil
            )
        #endif
        bridge.attach(to: webView, presenter: self)
        let messages = AppMessageHandler()
        messages.controller = self
        configuration.userContentController.addScriptMessageHandler(
            messages, contentWorld: .page, name: AppMessageHandler.signOutName
        )
        attachPresenters()
        webView.navigationDelegate = self
        webView.uiDelegate = self
        #if os(iOS)
            let refresh = UIRefreshControl()
            refresh.addAction(UIAction { [weak self] _ in self?.pull() }, for: .valueChanged)
            webView.scrollView.refreshControl = refresh
        #endif
        observations.append(webView.observe(\.canGoBack) { [weak self] webView, _ in
            MainActor.assumeIsolated {
                self?.canGoBack = webView.canGoBack
                self?.updateSwipe()
            }
        })
        #if os(iOS)
            observations.append(webView.observe(\.themeColor) { [weak self] webView, _ in
                MainActor.assumeIsolated { self?.pageColor = webView.themeColor ?? webView.underPageBackgroundColor }
            })
            observations.append(webView.observe(\.underPageBackgroundColor) { [weak self] webView, _ in
                MainActor.assumeIsolated { self?.pageColor = webView.themeColor ?? webView.underPageBackgroundColor }
            })
        #endif
        observations.append(webView.observe(\.url) { [weak self] webView, _ in
            MainActor.assumeIsolated {
                self?.currentURL = webView.url
                self?.updateSwipe()
            }
        })
        observations.append(webView.observe(\.title) { [weak self] webView, _ in
            MainActor.assumeIsolated { self?.title = webView.title.flatMap { $0.isEmpty ? nil : $0 } }
        })
    }

    /// `home` is where the web view starts and `goHome` returns: the Hobwork web UI, or one
    /// hob (`/p/<hob>/`) in a hob app.
    func configure(
        host: URL,
        home: String = "/",
        requestWebSession: @escaping (String) async throws -> URL,
        onUnauthorized: @escaping () -> Void
    ) {
        policy = LinkPolicy(host: host)
        bridge.configure(policy: policy)
        self.requestWebSession = requestWebSession
        self.onUnauthorized = onUnauthorized
        self.home = home
        signInAttempts = 0
        automaticReloads = 0
        hasLoaded = false
        forgetPage()
        startOpening(home)
    }

    @ObservationIgnored private var home = "/"

    /// Opens a Hobwork path, a project app or an outside link from a notification.
    func open(link: String) {
        guard let policy, let url = policy.url(forPath: link) else { return }
        if policy.opensInApp(url) {
            onLink?()
            opening?.cancel()
            dialogs.cancelAll()
            closeOverlays()
            loadError = nil
            linkError = nil
            requested = url
            entryItem = nil
            fullScreen = policy.hobOrigin(of: url) != nil || url.path().hasPrefix("/p/")
            awaitingEntry = fullScreen
            webView.load(URLRequest(url: url))
        } else {
            openOutside(url)
        }
    }

    /// The scanner, a share sheet and the like would hide the page a tapped alert asks for.
    private func closeOverlays() {
        #if os(iOS)
            Overlay.closeAll()
        #endif
    }

    /// For a link that goes to the hob page already open.
    func enterFullScreen() {
        closeOverlays()
        onLink?()
        entryItem = webView.backForwardList.currentItem
        fullScreen = true
    }

    func leaveFullScreen() {
        fullScreen = false
    }

    /// In a full screen hob the web view only swipes back to an earlier page of that same
    /// hob that was visited after it opened. Everywhere else it swipes as usual.
    nonisolated static func webSwipesBack(fullScreen: Bool, atEntry: Bool, hob: String?, backHob: String?) -> Bool {
        !fullScreen || (!atEntry && hob != nil && hob == backHob)
    }

    private func updateSwipe() {
        let history = webView.backForwardList
        let allowed = Self.webSwipesBack(
            fullScreen: fullScreen,
            atEntry: awaitingEntry || history.currentItem === entryItem,
            hob: history.currentItem.flatMap { policy?.hobOrigin(of: $0.url)?.hob },
            backHob: history.backItem.flatMap { policy?.hobOrigin(of: $0.url)?.hob }
        )
        webView.allowsBackForwardNavigationGestures = allowed
        if allowed != webSwipesBack { webSwipesBack = allowed }
    }

    var linkPolicy: LinkPolicy? {
        policy
    }

    #if os(iOS)
        /// In-app Safari, which never hands the link back to the app as a universal link would.
        func openInSafari(_ url: URL) {
            guard let parent = bridgeViewController else { return openOutside(url) }
            let safari = SFSafariViewController(url: url)
            if !Overlay.present(safari, on: parent, onClose: {}) { openOutside(url) }
        }
    #endif

    func goHome() {
        startOpening(home)
    }

    #if os(iOS)
        /// The page's text scale in percent for the phone's text size (rule 5.14).
        nonisolated static func textSizePercent(for category: UIContentSizeCategory) -> Int {
            switch category {
            case .extraSmall: 82
            case .small: 88
            case .medium: 94
            case .large: 100
            case .extraLarge: 112
            case .extraExtraLarge: 124
            case .extraExtraExtraLarge: 135
            case .accessibilityMedium: 160
            case .accessibilityLarge: 190
            case .accessibilityExtraLarge: 235
            case .accessibilityExtraExtraLarge: 275
            case .accessibilityExtraExtraExtraLarge: 310
            default: 100
            }
        }

        /// The person's own step if they set one, else the phone's.
        static func currentTextSizePercent() -> Int {
            textSizePercent(for: TextSizeSetting.category(
                phone: UIApplication.shared.preferredContentSizeCategory, setting: .stored()
            ))
        }

        /// The script that sets the page's text scale. A page that sizes its own root font
        /// from the phone's text size is left to do it, or its text would be scaled twice.
        nonisolated static func textSizeScript(percent: Int) -> String {
            """
            (() => {
              const root = document.documentElement
              const apply = () => {
                const want = root.style.fontSize ? '100%' : '\(percent)%'
                if (root.style.webkitTextSizeAdjust !== want) root.style.webkitTextSizeAdjust = want
              }
              window.__hobworkTextSize?.disconnect()
              window.__hobworkTextSize = new MutationObserver(apply)
              window.__hobworkTextSize.observe(root, { attributes: true, attributeFilter: ['style'] })
              apply()
            })()
            """
        }

        /// The person changed the phone's text size while a page is open.
        @objc private func textSizeChanged() {
            bridge.installScripts()
            webView.evaluateJavaScript(Self.textSizeScript(percent: Self.currentTextSizePercent()))
        }
    #endif

    func goBack() {
        webView.goBack()
    }

    /// What a pull down does: a page that listens for `app.refresh` (`native.app.onRefresh`)
    /// is told and refreshes itself; any other page reloads.
    enum PullAction: Equatable {
        case reload
        case page(HobOrigin)
    }

    /// How long the spinner stays after the page was told, since a page does not answer.
    static let pullSpinnerTime: Duration = .milliseconds(1500)

    @ObservationIgnored private var pullSpinner: Task<Void, Never>?

    func pullAction(for url: URL?) -> PullAction {
        guard let url, let origin = policy?.hobOrigin(of: url),
              bridge.router.listens("app.refresh", origin: origin) else { return .reload }
        return .page(origin)
    }

    func pull() {
        switch pullAction(for: webView.url) {
        case .reload:
            refresh()
        case let .page(origin):
            bridge.router.emit("app.refresh", data: .null, to: origin)
            pullSpinner?.cancel()
            pullSpinner = Task { [weak self] in
                try? await Task.sleep(for: Self.pullSpinnerTime)
                if !Task.isCancelled { self?.endRefreshing() }
            }
        }
    }

    /// Asks again for a page that did not open.
    func retryRequested() {
        linkError = nil
        guard let requested else { return }
        if requested.host == policy?.host.host {
            startOpening(pathAndQuery(of: requested))
        } else {
            open(link: requested.absoluteString)
        }
    }

    func refresh() {
        signInAttempts = 0
        if loadError != nil, requested != nil {
            retryRequested()
        } else if loadError != nil || webView.url == nil || webView.url?.absoluteString == "about:blank" {
            startOpening(currentPath ?? home)
        } else if isBlank {
            // What the page is missing may be what is cached.
            webView.reloadFromOrigin()
        } else {
            webView.reload()
        }
    }

    /// For Try Again while the first page still hasn't loaded: asks for the same page again.
    func loadAgain() {
        signInAttempts = 0
        opening?.cancel()
        if let url = webView.url, url.absoluteString != "about:blank", !isSignInStep(url) {
            webView.stopLoading()
            webView.load(URLRequest(url: url))
        } else {
            startOpening(currentPath ?? home)
        }
    }

    /// For Try Again over a blank page. One that has drawn since the last look is uncovered
    /// as it is, so nothing on it is lost.
    func tryAgain() async {
        // A first load that is stuck: reload() would have nothing to reload.
        guard hasLoaded else { return loadAgain() }
        await checkDrawn()
        if hasDrawn { return }
        refresh()
    }

    /// For the app coming to the front: a page that is still blank is asked for again.
    func retryIfBlank() async {
        guard !givingTimeToDraw else { return }
        await checkDrawn()
        guard isBlank, !webView.isLoading, automaticReloads < Self.automaticReloadLimit else { return }
        automaticReloads += 1
        refresh()
    }

    private func forgetPage() {
        blankCheck?.cancel()
        page += 1
        hasDrawn = false
        givingTimeToDraw = false
        waitingForScreen = false
        isBlank = false
    }

    /// A web view that is not on screen has no size to draw in.
    private var isOnScreen: Bool { webView.window != nil && !webView.bounds.isEmpty }

    private func shown() {
        guard waitingForScreen, isOnScreen else { return }
        waitingForScreen = false
        scheduleBlankCheck()
    }

    /// Looks once the page has had time to draw, and while it is blank keeps looking, less
    /// and less often, so a page that draws late is uncovered.
    private func scheduleBlankCheck() {
        blankCheck?.cancel()
        guard !hasDrawn else { return }
        givingTimeToDraw = !isBlank
        blankCheck = Task { [weak self] in
            var pause: Duration?
            var again = true
            while again {
                guard let (blank, delay) = self.map({ ($0.isBlank, $0.blankCheckDelay) }) else { return }
                let wait = blank ? pause.map { min($0 * 2, Self.longestWait) } ?? min(delay, .seconds(1)) : delay
                pause = blank ? wait : nil
                try? await Task.sleep(for: wait)
                if Task.isCancelled { return }
                again = await self?.checkDrawn() ?? false
            }
        }
    }

    /// Sets `isBlank` from what the page shows. True when it is worth looking again.
    @discardableResult
    private func checkDrawn() async -> Bool {
        givingTimeToDraw = false
        blankLooks += 1
        guard hasLoaded, !hasDrawn, loadError == nil, !webView.isLoading else { return isBlank }
        guard isOnScreen else {
            waitingForScreen = true
            return false
        }
        let asked = page
        let drawn = try? await webView.callAsyncJavaScript(Self.drawnScript, contentWorld: .defaultClient) as? Bool
        guard asked == page else { return false }
        // No answer is not a blank page.
        let blank = drawn == false
        if blank != isBlank {
            log.notice("Page is \(blank ? "blank" : "drawn", privacy: .public): \(Self.address(self.webView.url), privacy: .public)")
            isBlank = blank
        }
        if drawn == true {
            hasDrawn = true
            automaticReloads = 0
        }
        return blank
    }

    /// Without the query, which can hold a sign-in token.
    private static func address(_ url: URL?) -> String {
        guard let url, var parts = URLComponents(url: url, resolvingAgainstBaseURL: false) else { return "none" }
        parts.query = nil
        parts.fragment = nil
        parts.user = nil
        parts.password = nil
        return parts.string ?? "none"
    }

    /// Whether the page shows any text, picture or control, or anything with a size inside
    /// its app's root. The host's own "This page has not started yet." does not count, and a
    /// page with a field in use is never blank.
    private static let drawnScript = """
    if (!['text/html', 'application/xhtml+xml'].includes(document.contentType)) return true
    const field = document.activeElement
    if (field && (field.isContentEditable || field.matches('input, textarea, select'))) return true
    const message = document.getElementById('hobwork-not-started')
    const media = 'img, svg, canvas, video, iframe, frame, embed, object, input:not([type=hidden]), textarea, select, button'
    const range = document.createRange()
    const sized = (rects) => [...rects].some((rect) => rect.width > 1 && rect.height > 1)
    const seen = (element) => {
      if (getComputedStyle(element).visibility !== 'visible') return false
      for (let e = element; e; e = e.parentElement || e.getRootNode().host) {
        if (getComputedStyle(e).opacity === '0') return false
      }
      return true
    }
    const drawn = (root) => {
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT)
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        if (message && message.contains(node)) continue
        if (node.nodeType === Node.TEXT_NODE) {
          const parent = node.parentElement || node.getRootNode().host
          if (!node.data.trim() || !parent) continue
          range.selectNodeContents(node)
          if (sized(range.getClientRects()) && seen(parent)) return true
        } else {
          if (node.shadowRoot && drawn(node.shadowRoot)) return true
          if (node.localName === 'img' && !(node.complete && node.naturalWidth > 0)) continue
          if (node.matches(media) && sized(node.getClientRects()) && seen(node)) return true
        }
      }
      return false
    }
    // A spinner, skeleton rows or a colored shape has nothing from the list above,
    // and still is something to see inside the app's root.
    const app = document.getElementById('root')
    if (app && [...app.querySelectorAll('*')].some((e) => !message?.contains(e) && sized(e.getClientRects()) && seen(e))) return true
    return document.body ? drawn(document.body) : false
    """

    /// The Hobwork session can end while the app is in the background.
    func checkSession() {
        guard let url = webView.url, let policy, url.host == policy.host.host else { return }
        Task { await checkSession(at: url) }
    }

    /// Leaves the host's pages. Signing out also clears cookies and storage; switching
    /// hosts keeps them, since each host has its own.
    func reset(keepData: Bool = false) async {
        dialogs.cancelAll()
        downloads.removeAll()
        hasLoaded = false
        forgetPage()
        requested = nil
        linkError = nil
        policy = nil
        bridge.configure(policy: nil)
        requestWebSession = nil
        onUnauthorized = nil
        webView.stopLoading()
        emptyPage = webView.loadHTMLString("", baseURL: nil)
        if keepData { return }
        let store = webView.configuration.websiteDataStore
        await store.removeData(ofTypes: WKWebsiteDataStore.allWebsiteDataTypes(), modifiedSince: .distantPast)
    }

    /// A one-time sign-in link or the sign-in page. Asking for one again only goes round:
    /// what to retry is the page that was wanted, with a new link.
    private func isSignInStep(_ url: URL) -> Bool {
        policy?.isSignInStep(url) ?? false
    }

    private var currentPath: String? {
        guard let url = webView.url, let policy, url.host == policy.host.host, !isSignInStep(url) else { return nil }
        return pathAndQuery(of: url)
    }

    private func startOpening(_ path: String) {
        fullScreen = false
        opening?.cancel()
        dialogs.cancelAll()
        opening = Task { await open(path: path) }
    }

    private func open(path: String) async {
        guard let policy, let url = policy.url(forPath: path) else { return }
        loadError = nil
        linkError = nil
        requested = url
        let signedIn = await hasSessionCookie()
        if Task.isCancelled { return }
        if signedIn {
            webView.load(URLRequest(url: url))
        } else {
            await signIn(returnTo: path)
        }
    }

    private func signIn(returnTo path: String) async {
        guard let requestWebSession else { return }
        // A host that keeps sending the web view to sign-in would otherwise loop.
        guard signInAttempts < 3 else {
            loadError = "Couldn't sign in to Hobwork."
            return
        }
        signInAttempts += 1
        lastReturnTo = path
        do {
            let url = try await requestWebSession(path)
            if Task.isCancelled { return }
            loadError = nil
            webView.load(URLRequest(url: url))
        } catch HostError.unauthorized {
            onUnauthorized?()
        } catch {
            if Task.isCancelled { return }
            couldNotOpen(PlainError.text(error))
        }
    }

    private func hasSessionCookie() async -> Bool {
        guard let host = policy?.host.host else { return false }
        let cookies = await webView.configuration.websiteDataStore.httpCookieStore.allCookies()
        return cookies.contains { cookie in
            Self.sessionCookies.contains(cookie.name) && cookie.domain == host
                && (cookie.expiresDate.map { $0 > .now } ?? true)
        }
    }

    private func checkSession(at url: URL) async {
        let script = """
        const response = await fetch('/api/session', { credentials: 'same-origin' })
        if (!response.ok) return true
        return (await response.json()).user !== null
        """
        let signedIn = try? await webView.callAsyncJavaScript(script, contentWorld: .defaultClient) as? Bool
        if signedIn == true { signInAttempts = 0 }
        if signedIn == false { await signIn(returnTo: pathAndQuery(of: url)) }
    }

    private func pathAndQuery(of url: URL) -> String {
        guard let components = URLComponents(url: url, resolvingAgainstBaseURL: false) else { return "/" }
        let path = components.percentEncodedPath.isEmpty ? "/" : components.percentEncodedPath
        return components.percentEncodedQuery.map { "\(path)?\($0)" } ?? path
    }

    /// Links that leave Hobwork open in the app they belong to, or the default browser.
    private func openOutside(_ url: URL) {
        Task { await outsideLinks.open(url) }
    }

    private func attachPresenters() {
        #if os(macOS)
            dialogs.present = { [weak self] dialog, pending in
                JavaScriptDialogs.present(dialog, pending, in: self?.webView.window)
            }
            downloads.offer = { [weak self] file, done in
                guard let self else { return false }
                return WebDownloads.save(file, in: webView.window, failed: downloads.failed, done: done)
            }
        #else
            dialogs.present = { [weak self] dialog, pending in
                JavaScriptDialogs.present(dialog, pending, on: self?.bridgeViewController)
            }
            downloads.offer = { [weak self] file, done in
                guard let self else { return false }
                return WebDownloads.share(file, on: bridgeViewController, from: webView, done: done)
            }
        #endif
        downloads.failed = { [weak self] name, reason in
            let dialog = JavaScriptDialog(kind: .alert, title: "Couldn't download \(name)", message: reason)
            self?.dialogs.show(dialog) { _ in }
        }
    }

    /// A navigation that turned into a download never shows a page, so the full screen frame
    /// meant for one comes off, and a web view with nothing loaded goes home.
    private func becameDownload(_ download: WKDownload) {
        download.delegate = downloads
        endRefreshing()
        if awaitingEntry {
            awaitingEntry = false
            fullScreen = false
        }
    }

    private func endRefreshing() {
        #if os(iOS)
            webView.scrollView.refreshControl?.endRefreshing()
        #endif
    }

    fileprivate func serverFailed(_ status: Int) {
        endRefreshing()
        loadError = "The server answered with an error (\(status)). Try again in a moment."
        isBlank = false
    }

    private func failed(_ error: Error) {
        endRefreshing()
        let error = error as NSError
        // Cancelled loads, and loads the navigation policy handed elsewhere
        // (WebKitErrorFrameLoadInterruptedByPolicyChange), are not failures.
        if error.code == NSURLErrorCancelled || (error.domain == "WebKitErrorDomain" && error.code == 102) { return }
        if let url = error.userInfo[NSURLErrorFailingURLErrorKey] as? URL, !isSignInStep(url) { requested = url }
        couldNotOpen(PlainError.text(error))
    }

    /// A page that works stays on screen; only without one does the error take its place.
    private func couldNotOpen(_ reason: String) {
        if hasLoaded, !isBlank, loadError == nil {
            linkError = reason
            awaitingEntry = false
        } else {
            loadError = reason
            isBlank = false
        }
    }
}

/// A web view that says when it gets a window and a size.
private final class PageWebView: WKWebView {
    var onShown: (() -> Void)?

    #if os(iOS)
        override func didMoveToWindow() {
            super.didMoveToWindow()
            onShown?()
        }

        override func layoutSubviews() {
            super.layoutSubviews()
            onShown?()
        }
    #else
        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            onShown?()
        }

        override func setFrameSize(_ newSize: NSSize) {
            super.setFrameSize(newSize)
            onShown?()
        }
    #endif
}

extension WebController: WKNavigationDelegate {
    func webView(
        _ webView: WKWebView,
        decidePolicyFor action: WKNavigationAction,
        preferences: WKWebpagePreferences
    ) async -> (WKNavigationActionPolicy, WKWebpagePreferences) {
        guard let url = action.request.url, let policy else { return (.allow, preferences) }
        guard let scheme = url.scheme?.lowercased(), ["http", "https", "about", "blob", "data"].contains(scheme) else {
            openOutside(url)
            return (.cancel, preferences)
        }
        if policy.isDownload(
            url,
            shouldPerformDownload: action.shouldPerformDownload,
            linkToNewWindow: action.navigationType == .linkActivated && action.targetFrame == nil
        ) {
            return (.download, preferences)
        }
        let mainFrame = action.targetFrame?.isMainFrame ?? true
        if mainFrame, let returnTo = policy.returnTo(forSignInPage: url, linkDestination: lastReturnTo) {
            Task { await signIn(returnTo: returnTo) }
            return (.cancel, preferences)
        }
        if mainFrame, action.navigationType == .linkActivated, !policy.opensInApp(url) {
            openOutside(url)
            return (.cancel, preferences)
        }
        return (.allow, preferences)
    }

    func webView(_ webView: WKWebView, decidePolicyFor response: WKNavigationResponse) async -> WKNavigationResponsePolicy {
        guard let url = response.response.url, let policy else { return .allow }
        // A server error's raw text is no page: show the app's own message with Try Again.
        if response.isForMainFrame, let status = (response.response as? HTTPURLResponse)?.statusCode, status >= 500, policy.opensInApp(url) {
            serverFailed(status)
            return .cancel
        }
        let disposition = (response.response as? HTTPURLResponse)?.value(forHTTPHeaderField: "Content-Disposition")
        let save = policy.downloadsResponse(
            url, disposition: disposition, canShow: response.canShowMIMEType, isMainFrame: response.isForMainFrame
        )
        return save ? .download : .allow
    }

    func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) {
        download.delegate = downloads
        endRefreshing()
    }

    func webView(_ webView: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) {
        becameDownload(download)
    }

    func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
        // The page that asked is gone.
        dialogs.cancelAll()
        bridge.router.reset()
        // A blank page stays covered until the new one is seen to draw.
        blankCheck?.cancel()
        page += 1
        hasDrawn = false
        if let url = webView.url, url.host == policy?.host.host { fullScreen = false }
        if awaitingEntry {
            awaitingEntry = false
            entryItem = webView.backForwardList.currentItem
        }
        updateSwipe()
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        if let emptyPage, navigation === emptyPage { return }
        endRefreshing()
        log.notice("Page finished loading: \(Self.address(webView.url), privacy: .public)")
        #if os(iOS)
            if hidesWebHeader, let name = policy?.host.host() {
                // A constructable style sheet, since the page's CSP refuses inline styles.
                webView.evaluateJavaScript("if (location.hostname === '\(name)') { var sheet = new CSSStyleSheet(); sheet.replaceSync('header:has(+ main) { display: none !important }'); document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet] }")
            }
        #endif
        loadError = nil
        requested = nil
        hasLoaded = true
        scheduleBlankCheck()
        checkSession()
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        failed(error)
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        failed(error)
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        log.error("Web process ended: \(Self.address(webView.url), privacy: .public)")
        dialogs.cancelAll()
        hasLoaded = false
        forgetPage()
        guard automaticReloads < Self.automaticReloadLimit else {
            // Covered, with Try Again, instead of reloading forever.
            isBlank = true
            return
        }
        automaticReloads += 1
        webView.reload()
    }
}

extension WebController: WKUIDelegate {
    /// Links with `target="_blank"` and `window.open`: Hobwork pages load here, the
    /// rest in Safari.
    func webView(
        _ webView: WKWebView,
        createWebViewWith configuration: WKWebViewConfiguration,
        for action: WKNavigationAction,
        windowFeatures: WKWindowFeatures
    ) -> WKWebView? {
        if let url = action.request.url {
            // `window.open` of data the page made: save it, as there is no window to show it in.
            if policy?.isDownload(url, shouldPerformDownload: action.shouldPerformDownload, linkToNewWindow: true) == true {
                // The delegate is set in the completion handler itself: set any later, WebKit
                // has already dropped the download.
                webView.startDownload(using: action.request) { [downloads] in $0.delegate = downloads }
            } else if policy?.opensInApp(url) == true {
                webView.load(action.request)
            } else {
                openOutside(url)
            }
        }
        return nil
    }
}

extension WebController: BridgePresenter {
    #if os(macOS)
        var bridgeWindow: NSWindow? { webView.window }
        var bridgeView: NSView? { webView }
    #else
        var bridgeViewController: UIViewController? {
            var controller = webView.window?.rootViewController
            while let presented = controller?.presentedViewController, !presented.isBeingDismissed {
                controller = presented
            }
            return controller
        }

        var bridgeView: UIView? { webView }
    #endif
}
