import Foundation

/// `hobwork://open?hob=<hob>&path=<path>`: what widgets, Live Activities and intents open,
/// a page of a hob's UI at `/p/<hob><path>` in the web view.
struct HobLink: Equatable, Sendable {
    var hob: String
    /// Empty, or starting with `/`.
    var path: String

    /// A path without a leading `/` gets one.
    init?(hob: String, path: String?) {
        guard !hob.isEmpty, hob.count <= 64,
              hob.unicodeScalars.allSatisfy({ ("a" ... "z").contains($0) || ("0" ... "9").contains($0) || $0 == "-" })
        else { return nil }
        var path = path?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if !path.isEmpty, !path.hasPrefix("/") { path = "/" + path }
        self.hob = hob
        self.path = path
    }

    init?(url: URL) {
        guard url.scheme?.lowercased() == "hobwork", url.host()?.lowercased() == "open",
              let items = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems,
              let hob = items.first(where: { $0.name == "hob" })?.value
        else { return nil }
        self.init(hob: hob, path: items.first(where: { $0.name == "path" })?.value)
    }

    var url: URL {
        var components = URLComponents()
        components.scheme = "hobwork"
        components.host = "open"
        components.queryItems = [URLQueryItem(name: "hob", value: hob)] + (path.isEmpty ? [] : [URLQueryItem(name: "path", value: path)])
        return components.url!
    }

    /// Where Wickula's "Light a candle" control goes. The page points at the next candle
    /// and lights nothing by itself.
    static let lightCandle = HobLink(hob: "wickula", path: "/?open=light")

    /// The page in the Hobwork web UI.
    var webPath: String {
        "/p/\(hob)\(path)"
    }
}

/// Opens hob pages for intents that bring the app to the front. iOS refuses to open the
/// app's own `hobwork://` links from an intent, so the intent runs in the app and hands the
/// link to the app model here. A link from before the model is ready waits for it.
@MainActor
enum HobPageOpener {
    private static var handler: ((HobLink) -> Void)?
    private static var pending: HobLink?

    static func open(_ link: HobLink) {
        if let handler { handler(link) } else { pending = link }
    }

    static func setHandler(_ handler: @escaping (HobLink) -> Void) {
        self.handler = handler
        if let pending {
            self.pending = nil
            handler(pending)
        }
    }
}

/// What a hob's own app does with links to hob pages: the app shows one hob, so it opens
/// that hob's pages itself and hands the others on.
@MainActor
struct HobAppLinks {
    var hob: String
    /// Shows a path on the hob's own origin.
    var openPage: (String) -> Void
    /// Hands a link to whichever app owns it.
    var openElsewhere: (URL) -> Void

    /// Takes the pages intents ask for, such as a Live Activity button that opens the app.
    func install() {
        HobPageOpener.setHandler(take)
    }

    func take(_ link: HobLink) {
        if link.hob == hob {
            openPage(link.path.isEmpty ? "/" : link.path)
        } else {
            openElsewhere(link.url)
        }
    }

    /// A widget or Live Activity of this app opens it with a `hobwork://open` link. False
    /// for a URL that is not a link to a hob page.
    func take(_ url: URL) -> Bool {
        guard let link = HobLink(url: url) else { return false }
        take(link)
        return true
    }

    /// A notification that names no page links to the hob's page in the Hobwork web UI,
    /// which in the hob's own app is its start page.
    nonisolated static func notificationPath(_ path: String, hob: String) -> String {
        path == "/projects/\(hob)" ? "/p/\(hob)/" : path
    }
}
