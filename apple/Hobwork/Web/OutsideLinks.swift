import Foundation
#if os(macOS)
    import AppKit
#else
    import UIKit
#endif

/// Opens the links that leave Hobwork: in the installed app a universal link belongs to,
/// else as usual (Safari, or the app for the scheme). Callers keep Hobwork's and the hob's
/// own pages to themselves.
struct OutsideLinks: Sendable {
    /// Opens the URL. With `appsOnly`, only in an app that claims it as a universal link,
    /// answering false when none does.
    var system: @MainActor (_ url: URL, _ appsOnly: Bool) async -> Bool = { await OutsideLinks.openWithSystem($0, appsOnly: $1) }

    @MainActor
    func open(_ url: URL) async {
        if ["http", "https"].contains(url.scheme?.lowercased() ?? ""), await system(url, true) { return }
        _ = await system(url, false)
    }

    @MainActor
    private static func openWithSystem(_ url: URL, appsOnly: Bool) async -> Bool {
        #if os(macOS)
            appsOnly ? false : NSWorkspace.shared.open(url)
        #else
            await UIApplication.shared.open(url, options: appsOnly ? [.universalLinksOnly: true] : [:])
        #endif
    }
}
