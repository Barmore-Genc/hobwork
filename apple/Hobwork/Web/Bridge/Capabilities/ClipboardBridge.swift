#if os(macOS)
    import AppKit
#else
    import UIKit
    import UniformTypeIdentifiers
#endif

@MainActor
protocol Clipboard {
    /// On iOS, reading shows the system's "Allow Paste" prompt unless the person allowed
    /// Hobwork to paste from other apps.
    func read() -> (text: String?, url: URL?)
    func write(_ text: String)
    /// What the clipboard holds, without reading it, so iOS shows no prompt.
    func detect() async -> (url: Bool, text: Bool)
}

struct SystemClipboard: Clipboard {
    func read() -> (text: String?, url: URL?) {
        #if os(macOS)
            let board = NSPasteboard.general
            let url = board.readObjects(forClasses: [NSURL.self])?.first as? URL
            return (board.string(forType: .string), url)
        #else
            let board = UIPasteboard.general
            return (board.string, board.url)
        #endif
    }

    func write(_ text: String) {
        #if os(macOS)
            NSPasteboard.general.clearContents()
            NSPasteboard.general.setString(text, forType: .string)
        #else
            UIPasteboard.general.string = text
        #endif
    }

    func detect() async -> (url: Bool, text: Bool) {
        #if os(macOS)
            let types = NSPasteboard.general.types ?? []
            return (types.contains(.URL), types.contains(.string))
        #else
            let board = UIPasteboard.general
            let probableURL: Bool = await withCheckedContinuation { continuation in
                board.detectPatterns(for: [.probableWebURL]) { result in
                    continuation.resume(returning: (try? result.get())?.contains(.probableWebURL) ?? false)
                }
            }
            return (board.hasURLs || probableURL, board.hasStrings)
        #endif
    }
}

#if os(iOS)
    /// A sheet with the system Paste button (`UIPasteControl`). The person tapping it is the
    /// consent, so iOS shows no "Allow Paste" prompt.
    @MainActor
    protocol PasteSheet {
        /// Nil when the person closed the sheet.
        func paste(title: String?, message: String?, presenter: any BridgePresenter) async throws -> (text: String?, url: URL?)?
    }

    struct SystemPasteSheet: PasteSheet {
        var board: UIPasteboard = .general

        func paste(title: String?, message: String?, presenter: any BridgePresenter) async throws -> (text: String?, url: URL?)? {
            guard let parent = presenter.bridgeViewController else { throw BridgeError.unavailable("Nothing to show the paste sheet on") }
            // One sheet at a time: a second call answers cancelled instead of stacking another.
            let chain = sequence(first: parent, next: \.presentingViewController)
            if parent.presentedViewController is PasteViewController || chain.contains(where: { $0 is PasteViewController }) {
                return nil
            }
            var shown = true
            let pasted = await withCheckedContinuation { continuation in
                let sheet = PasteViewController(title: title, message: message, board: board) { continuation.resume(returning: $0) }
                parent.present(sheet, animated: true)
                Overlay.track(sheet) { sheet.done(nil) }
                // UIKit only logs a warning when it cannot present, so nothing would ever answer.
                if sheet.presentingViewController == nil {
                    shown = false
                    sheet.done(nil)
                }
            }
            guard shown else { throw BridgeError.failed("The paste sheet could not be shown") }
            return pasted
        }
    }

    final class PasteViewController: UIViewController, UIAdaptivePresentationControllerDelegate {
        static let emptyMessage = "The clipboard is empty. Copy a link or some text first."
        static let unusableMessage = "The clipboard has no text or link to paste."
        private static let richTypes: [(type: UTType, document: NSAttributedString.DocumentType)] = [
            (.flatRTFD, .rtfd), (.rtfd, .rtfd), (.rtf, .rtf), (.html, .html),
        ]
        static let acceptedTypes = ([UTType.url, .plainText] + richTypes.map(\.type) + [.text]).map(\.identifier)

        private let heading: String?
        private let message: String?
        private let board: UIPasteboard
        private let announce: (String) -> Void
        private var finish: (((text: String?, url: URL?)?) -> Void)?
        private let scroll = UIScrollView()
        private let stack = UIStackView()
        private let emptyLabel = UILabel()
        private let control: UIPasteControl = {
            let configuration = UIPasteControl.Configuration()
            configuration.displayMode = .iconAndLabel
            configuration.cornerStyle = .capsule
            return UIPasteControl(configuration: configuration)
        }()
        /// The sheet's height without the bottom safe area, from what it holds.
        private(set) var contentHeight: CGFloat = 210
        private static let insets = (top: CGFloat(24), bottom: CGFloat(16))

        init(
            title: String?,
            message: String?,
            board: UIPasteboard = .general,
            announce: @escaping (String) -> Void = { UIAccessibility.post(notification: .announcement, argument: $0) },
            finish: @escaping ((text: String?, url: URL?)?) -> Void
        ) {
            heading = title
            self.message = message
            self.board = board
            self.announce = announce
            self.finish = finish
            super.init(nibName: nil, bundle: nil)
            pasteConfiguration = UIPasteConfiguration(acceptableTypeIdentifiers: Self.acceptedTypes)
            if let sheet = sheetPresentationController {
                sheet.detents = [.custom { [weak self] context in
                    min(self?.contentHeight ?? 210, context.maximumDetentValue)
                }]
                sheet.prefersGrabberVisible = true
            }
            presentationController?.delegate = self
        }

        @available(*, unavailable)
        required init?(coder: NSCoder) { fatalError("init(coder:) is not used") }

        override func viewDidLoad() {
            super.viewDidLoad()
            view.backgroundColor = .systemBackground
            let titleLabel = Self.label(heading ?? "Paste", style: .headline)
            let messageLabel = Self.label(message, style: .subheadline)
            messageLabel.textColor = .secondaryLabel
            messageLabel.isHidden = message == nil
            emptyLabel.font = .preferredFont(forTextStyle: .body)
            emptyLabel.adjustsFontForContentSizeCategory = true
            emptyLabel.numberOfLines = 0
            emptyLabel.textAlignment = .center
            control.target = self
            // The system draws nothing usable in a button smaller than it wants to be.
            control.setContentHuggingPriority(.required, for: .vertical)
            control.setContentCompressionResistancePriority(.required, for: .vertical)
            let cancel = UIButton(configuration: .plain(), primaryAction: UIAction(title: "Cancel") { [weak self] _ in
                self?.done(nil)
            })
            for subview in [titleLabel, messageLabel, emptyLabel, control, cancel] {
                stack.addArrangedSubview(subview)
            }
            stack.axis = .vertical
            stack.alignment = .center
            stack.spacing = 14
            stack.translatesAutoresizingMaskIntoConstraints = false
            scroll.translatesAutoresizingMaskIntoConstraints = false
            view.addSubview(scroll)
            scroll.addSubview(stack)
            NSLayoutConstraint.activate([
                scroll.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor),
                scroll.bottomAnchor.constraint(equalTo: view.safeAreaLayoutGuide.bottomAnchor),
                scroll.leadingAnchor.constraint(equalTo: view.layoutMarginsGuide.leadingAnchor),
                scroll.trailingAnchor.constraint(equalTo: view.layoutMarginsGuide.trailingAnchor),
                stack.topAnchor.constraint(equalTo: scroll.contentLayoutGuide.topAnchor, constant: Self.insets.top),
                stack.bottomAnchor.constraint(equalTo: scroll.contentLayoutGuide.bottomAnchor, constant: -Self.insets.bottom),
                stack.leadingAnchor.constraint(equalTo: scroll.contentLayoutGuide.leadingAnchor),
                stack.trailingAnchor.constraint(equalTo: scroll.contentLayoutGuide.trailingAnchor),
                stack.widthAnchor.constraint(equalTo: scroll.frameLayoutGuide.widthAnchor),
                titleLabel.widthAnchor.constraint(equalTo: stack.widthAnchor),
                messageLabel.widthAnchor.constraint(equalTo: stack.widthAnchor),
                emptyLabel.widthAnchor.constraint(equalTo: stack.widthAnchor),
                control.heightAnchor.constraint(greaterThanOrEqualToConstant: Family.minTap),
                control.widthAnchor.constraint(greaterThanOrEqualToConstant: 200),
            ])
            let center = NotificationCenter.default
            center.addObserver(self, selector: #selector(refresh), name: UIPasteboard.changedNotification, object: board)
            center.addObserver(self, selector: #selector(refresh), name: UIApplication.didBecomeActiveNotification, object: nil)
            registerForTraitChanges([UITraitPreferredContentSizeCategory.self]) { (sheet: PasteViewController, _) in
                sheet.view.setNeedsLayout()
            }
            refresh()
        }

        override func viewDidLayoutSubviews() {
            super.viewDidLayoutSubviews()
            stack.layoutIfNeeded()
            let height = (stack.bounds.height + Self.insets.top + Self.insets.bottom).rounded(.up)
            guard stack.bounds.height > 0, height != contentHeight else { return }
            contentHeight = height
            preferredContentSize = CGSize(width: 0, height: height)
            sheetPresentationController?.animateChanges { sheetPresentationController?.invalidateDetents() }
        }

        override func viewDidAppear(_ animated: Bool) {
            super.viewDidAppear(animated)
            if !emptyLabel.isHidden { announce(emptyLabel.text ?? "") }
        }

        /// Covers a sheet that something else dismissed, which tells no delegate.
        override func viewDidDisappear(_ animated: Bool) {
            super.viewDidDisappear(animated)
            if isBeingDismissed || presentingViewController == nil || presentingViewController?.isBeingDismissed == true {
                done(nil, dismiss: false)
            }
        }

        /// Looks only at what kinds of thing the clipboard holds. Reading it would ask the person.
        @objc private func refresh() {
            let pasteable = board.hasStrings || board.hasURLs || board.contains(pasteboardTypes: Self.acceptedTypes)
            let text = pasteable ? nil : board.types.isEmpty ? Self.emptyMessage : Self.unusableMessage
            let changed = text != emptyLabel.text
            emptyLabel.text = text
            emptyLabel.isHidden = pasteable
            control.isHidden = !pasteable
            view.setNeedsLayout()
            if changed, let text, view.window != nil { announce(text) }
        }

        private static func label(_ text: String?, style: UIFont.TextStyle) -> UILabel {
            let label = UILabel()
            label.text = text
            label.font = .preferredFont(forTextStyle: style)
            label.adjustsFontForContentSizeCategory = true
            label.numberOfLines = 0
            label.textAlignment = .center
            return label
        }

        override func paste(itemProviders: [NSItemProvider]) {
            Task { @MainActor in
                done(await Self.contents(of: itemProviders))
            }
        }

        func presentationControllerDidDismiss(_ presentationController: UIPresentationController) {
            done(nil, dismiss: false)
        }

        /// Answers once; later calls do nothing. The answer waits for the sheet to be gone, so
        /// that the page can open another one right away.
        func done(_ contents: (text: String?, url: URL?)?, dismiss: Bool = true) {
            guard let finish else { return }
            self.finish = nil
            if dismiss, presentingViewController != nil {
                self.dismiss(animated: true) { finish(contents) }
            } else {
                finish(contents)
            }
        }

        static func contents(of providers: [NSItemProvider]) async -> (text: String?, url: URL?) {
            var text: String?
            var url: URL?
            for provider in providers {
                if url == nil, provider.canLoadObject(ofClass: NSURL.self) {
                    url = await withCheckedContinuation { continuation in
                        _ = provider.loadObject(ofClass: NSURL.self) { value, _ in continuation.resume(returning: value as? URL) }
                    }
                }
                if text == nil, provider.canLoadObject(ofClass: NSString.self) {
                    text = await withCheckedContinuation { continuation in
                        _ = provider.loadObject(ofClass: NSString.self) { value, _ in continuation.resume(returning: value as? String) }
                    }
                }
                if text == nil {
                    text = await richText(of: provider)
                }
            }
            return (text ?? url?.absoluteString, url)
        }

        /// The words of formatted text, or of an item that only says it is text.
        private static func richText(of provider: NSItemProvider) async -> String? {
            for (type, document) in richTypes where provider.hasItemConformingToTypeIdentifier(type.identifier) {
                guard var data = await data(of: provider, type: type) else { continue }
                if document == .html { data = Data(inert(html: String(decoding: data, as: UTF8.self)).utf8) }
                var options: [NSAttributedString.DocumentReadingOptionKey: Any] = [.documentType: document]
                if document == .html { options[.characterEncoding] = String.Encoding.utf8.rawValue }
                guard let string = try? NSAttributedString(data: data, options: options, documentAttributes: nil).string
                else { continue }
                // Pictures leave a placeholder character behind, and HTML blocks a last line break.
                let words = string.replacingOccurrences(of: "\u{FFFC}", with: "").trimmingCharacters(in: .whitespacesAndNewlines)
                if !words.isEmpty { return words }
            }
            guard provider.registeredTypeIdentifiers.contains(UTType.text.identifier),
                  let data = await data(of: provider, type: .text) else { return nil }
            return String(data: data, encoding: .utf8)
        }

        /// The HTML importer fetches whatever the markup points at, and pasted markup can point
        /// anywhere. Only the words are wanted, so no tag keeps its attributes, and styles and
        /// scripts go with what is in them.
        static func inert(html: String) -> String {
            html
                .replacingOccurrences(of: "<([a-zA-Z][a-zA-Z0-9]*)[^>]*>", with: "<$1>", options: .regularExpression)
                // A space, so that taking a block out cannot join its neighbours into a new tag.
                .replacingOccurrences(
                    of: "(?is)<(style|script)>.*?(</\\1[^>]*>|\\z)", with: " ", options: .regularExpression
                )
        }

        private static func data(of provider: NSItemProvider, type: UTType) async -> Data? {
            await withCheckedContinuation { continuation in
                _ = provider.loadDataRepresentation(forTypeIdentifier: type.identifier) { data, _ in
                    continuation.resume(returning: data)
                }
            }
        }
    }
#endif

/// `clipboard.read`, `write`, `detect` and, on iOS, `paste`. Reading asks the person once per
/// hob, since the clipboard often holds things copied from other apps. `detect` reads nothing,
/// and `paste` only gets what the person pastes with the system Paste button.
@MainActor
final class ClipboardBridge: BridgeCapability {
    let name = "clipboard"
    #if os(iOS)
        let methods = ["read", "write", "detect", "paste"]
        private let pasteSheet: any PasteSheet
    #else
        let methods = ["read", "write", "detect"]
    #endif
    private let clipboard: any Clipboard

    #if os(iOS)
        init(clipboard: any Clipboard = SystemClipboard(), pasteSheet: any PasteSheet = SystemPasteSheet()) {
            self.clipboard = clipboard
            self.pasteSheet = pasteSheet
        }
    #else
        init(clipboard: any Clipboard = SystemClipboard()) {
            self.clipboard = clipboard
        }
    #endif

    func permission(for method: String) -> BridgePermission? {
        guard method == "read" else { return nil }
        return BridgePermission(
            key: "clipboard.read",
            label: "Read the clipboard",
            title: { "Let “\($0)” read your clipboard?" },
            message: "It can then read text and links you copy while it is open."
        )
    }

    func call(_ method: String, args: JSONValue, context: BridgeContext) async throws -> JSONValue {
        switch method {
        case "read":
            return Self.contents(clipboard.read())
        case "detect":
            let found = await clipboard.detect()
            return .object(["url": .bool(found.url), "text": .bool(found.text)])
        #if os(iOS)
            case "paste":
                guard let pasted = try await pasteSheet.paste(
                    title: try args.string("title"),
                    message: try args.string("message"),
                    presenter: context.presenter
                ) else { throw BridgeError.cancelled("Nothing was pasted") }
                return Self.contents(pasted)
        #endif
        default:
            clipboard.write(try args.string("text") ?? "")
            return .null
        }
    }

    private static func contents(_ value: (text: String?, url: URL?)) -> JSONValue {
        .object([
            "text": value.text.map(JSONValue.string) ?? .null,
            "url": value.url.map { .string($0.absoluteString) } ?? .null,
        ])
    }
}
