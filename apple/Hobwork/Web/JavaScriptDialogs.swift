#if os(macOS)
    import AppKit
#else
    import UIKit
#endif
import WebKit

/// One `alert()`, `confirm()` or `prompt()` from a page.
struct JavaScriptDialog: Equatable {
    enum Kind: Equatable {
        case alert, confirm, prompt
    }

    var kind: Kind
    var title: String
    var message: String
    var defaultText: String?
}

/// Holds WebKit's completion handler and calls it exactly once, since WebKit crashes the app
/// when a handler is dropped without being called, or called twice. The answer is the typed
/// text (empty for alert and confirm) for OK, and nil for Cancel.
///
/// The alert's buttons hold this, so an alert that goes away without a button being tapped
/// (it could not be shown, or the sheet under it was closed) answers Cancel from `deinit`.
@MainActor
final class PendingDialog {
    private var answerOnce: ((String?) -> Void)?
    /// Takes the alert off the screen.
    var dismiss: (() -> Void)?

    init(_ answer: @escaping (String?) -> Void) {
        answerOnce = answer
    }

    func answer(_ text: String?) {
        let answer = answerOnce
        answerOnce = nil
        answer?(text)
    }

    func cancel() {
        let dismiss = dismiss
        self.dismiss = nil
        answer(nil)
        dismiss?()
    }

    isolated deinit {
        answer(nil)
    }
}

/// The dialogs on screen for one web view.
@MainActor
final class JavaScriptDialogs {
    private struct Weak {
        weak var dialog: PendingDialog?
    }

    private var open: [Weak] = []
    /// Puts a dialog on screen. Returns false when there is nothing to show it on. Tests
    /// replace it.
    var present: (JavaScriptDialog, PendingDialog) -> Bool = { _, _ in false }

    func show(_ dialog: JavaScriptDialog, answer: @escaping (String?) -> Void) {
        let pending = PendingDialog(answer)
        open.removeAll { $0.dialog == nil }
        open.append(Weak(dialog: pending))
        if !present(dialog, pending) { pending.answer(nil) }
    }

    /// The page that asked is going away.
    func cancelAll() {
        let dialogs = open.compactMap(\.dialog)
        open = []
        for dialog in dialogs { dialog.cancel() }
    }
}

#if os(macOS)
    extension JavaScriptDialogs {
        static func present(_ dialog: JavaScriptDialog, _ pending: PendingDialog, in window: NSWindow?) -> Bool {
            guard let window, window.isVisible else { return false }
            let alert = NSAlert()
            alert.messageText = dialog.title
            alert.informativeText = dialog.message
            alert.addButton(withTitle: "OK")
            if dialog.kind != .alert { alert.addButton(withTitle: "Cancel") }
            var field: NSTextField?
            if dialog.kind == .prompt {
                let input = NSTextField(frame: NSRect(x: 0, y: 0, width: 260, height: 24))
                input.stringValue = dialog.defaultText ?? ""
                input.setAccessibilityLabel(dialog.message)
                alert.accessoryView = input
                field = input
            }
            alert.beginSheetModal(for: window) { response in
                pending.answer(response == .alertFirstButtonReturn ? field?.stringValue ?? "" : nil)
            }
            pending.dismiss = { [weak window, weak alert] in
                if let alert { window?.endSheet(alert.window, returnCode: .abort) }
            }
            return true
        }
    }
#else
    extension JavaScriptDialogs {
        static func alertController(for dialog: JavaScriptDialog, _ pending: PendingDialog) -> UIAlertController {
            let alert = UIAlertController(title: dialog.title, message: dialog.message, preferredStyle: .alert)
            if dialog.kind == .prompt {
                alert.addTextField {
                    $0.text = dialog.defaultText
                    $0.accessibilityLabel = dialog.message
                }
            }
            if dialog.kind != .alert {
                alert.addAction(UIAlertAction(title: "Cancel", style: .cancel) { _ in pending.answer(nil) })
            }
            alert.addAction(UIAlertAction(title: "OK", style: .default) { [weak alert] _ in
                pending.answer(alert?.textFields?.first?.text ?? "")
            })
            return alert
        }

        static func present(_ dialog: JavaScriptDialog, _ pending: PendingDialog, on parent: UIViewController?) -> Bool {
            guard let parent, parent.viewIfLoaded?.window != nil else { return false }
            let alert = alertController(for: dialog, pending)
            parent.present(alert, animated: true)
            // UIKit only logs when it cannot present, which would leave the page waiting.
            guard alert.presentingViewController != nil else { return false }
            pending.dismiss = { [weak alert] in alert?.dismiss(animated: false) }
            return true
        }
    }
#endif

extension LinkPolicy {
    /// What a dialog is titled: the hob that asks, else the host of the page.
    func dialogTitle(scheme: String, host target: String, port: Int?) -> String {
        if let origin = hobOrigin(scheme: scheme, host: target, port: port) { return origin.hob }
        return target.isEmpty ? "Hobwork" : target
    }
}

extension WebController {
    private func title(of frame: WKFrameInfo) -> String {
        let origin = frame.securityOrigin
        let port = origin.port == 0 ? nil : origin.port
        if let linkPolicy { return linkPolicy.dialogTitle(scheme: origin.protocol, host: origin.host, port: port) }
        return origin.host.isEmpty ? "Hobwork" : origin.host
    }

    func webView(
        _ webView: WKWebView,
        runJavaScriptAlertPanelWithMessage message: String,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping @MainActor @Sendable () -> Void
    ) {
        dialogs.show(JavaScriptDialog(kind: .alert, title: title(of: frame), message: message)) { _ in completionHandler() }
    }

    func webView(
        _ webView: WKWebView,
        runJavaScriptConfirmPanelWithMessage message: String,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping @MainActor @Sendable (Bool) -> Void
    ) {
        dialogs.show(JavaScriptDialog(kind: .confirm, title: title(of: frame), message: message)) { completionHandler($0 != nil) }
    }

    func webView(
        _ webView: WKWebView,
        runJavaScriptTextInputPanelWithPrompt prompt: String,
        defaultText: String?,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping @MainActor @Sendable (String?) -> Void
    ) {
        let dialog = JavaScriptDialog(kind: .prompt, title: title(of: frame), message: prompt, defaultText: defaultText)
        dialogs.show(dialog) { completionHandler($0) }
    }
}
