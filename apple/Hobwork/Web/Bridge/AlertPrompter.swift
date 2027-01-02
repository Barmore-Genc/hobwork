#if os(macOS)
    import AppKit
#else
    import UIKit
#endif

/// Asks with a system alert over the web view.
@MainActor
struct AlertPrompter: BridgePrompter {
    func ask(title: String, message: String, presenter: any BridgePresenter) async -> Bool? {
        #if os(macOS)
            let alert = NSAlert()
            alert.messageText = title
            alert.informativeText = message
            alert.addButton(withTitle: "Allow")
            alert.addButton(withTitle: "Don’t Allow")
            guard let window = presenter.bridgeWindow else { return alert.runModal() == .alertFirstButtonReturn }
            return await alert.beginSheetModal(for: window) == .alertFirstButtonReturn
        #else
            guard let parent = Overlay.top(of: presenter.bridgeViewController) else { return nil }
            return await withCheckedContinuation { continuation in
                let alert = UIAlertController(title: title, message: message, preferredStyle: .alert)
                // The buttons hold it, so an alert that goes away untapped answers nil.
                let once = Once<Bool?>(nil) { continuation.resume(returning: $0) }
                alert.addAction(UIAlertAction(title: "Don’t Allow", style: .cancel) { _ in once(false) })
                alert.addAction(UIAlertAction(title: "Allow", style: .default) { _ in once(true) })
                if !Overlay.present(alert, on: parent) { once(nil) }
            }
        #endif
    }
}
