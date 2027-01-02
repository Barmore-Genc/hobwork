#if os(iOS)
    import UIKit

    /// What the app puts over the page: shown with a check that it really appeared, and closed
    /// when the page under it must be seen. Something that never appears never answers, so
    /// the caller must answer itself then.
    @MainActor
    enum Overlay {
        private struct Entry {
            weak var owner: AnyObject?
            var close: () -> Void
        }

        private static var entries: [Entry] = []

        /// The controller everything else is on top of.
        static func top(of root: UIViewController?) -> UIViewController? {
            var controller = root
            while let presented = controller?.presentedViewController, !presented.isBeingDismissed {
                controller = presented
            }
            return controller
        }

        /// False when UIKit refused, which it only logs. `onClose` answers whoever waits
        /// when `closeAll` takes the controller down.
        static func present(_ controller: UIViewController, on parent: UIViewController, onClose: (() -> Void)? = nil) -> Bool {
            parent.present(controller, animated: true)
            guard controller.presentingViewController != nil else { return false }
            if let onClose { track(controller, close: onClose) }
            return true
        }

        /// For what is shown without a controller of ours, such as the print panel.
        static func track(_ owner: AnyObject, close: @escaping () -> Void) {
            entries.removeAll { $0.owner == nil || $0.owner === owner }
            entries.append(Entry(owner: owner, close: close))
        }

        static func forget(_ owner: AnyObject) {
            entries.removeAll { $0.owner == nil || $0.owner === owner }
        }

        /// Closes the scanner, share sheet, browser and the like. Alerts and the app's own
        /// screens stay.
        static func closeAll() {
            let open = entries
            entries = []
            for entry in open.reversed() {
                guard let owner = entry.owner else { continue }
                entry.close()
                if let controller = owner as? UIViewController, controller.presentingViewController != nil,
                   !controller.isBeingDismissed
                {
                    controller.presentingViewController?.dismiss(animated: false)
                }
            }
        }
    }
#endif

/// A continuation answered at most once, and with `fallback` when whatever held it goes
/// away unanswered.
@MainActor
final class Once<Value: Sendable> {
    private var answer: ((Value) -> Void)?
    private let fallback: Value

    init(_ fallback: Value, answer: @escaping (Value) -> Void) {
        self.fallback = fallback
        self.answer = answer
    }

    func callAsFunction(_ value: Value) {
        let answer = answer
        self.answer = nil
        answer?(value)
    }

    isolated deinit {
        answer?(fallback)
    }
}
