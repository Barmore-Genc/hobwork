#if os(iOS)
    import SwiftUI
    import UIKit

    /// The system's Paste button at a size that is easy to hit. SwiftUI's PasteButton stays 35 points
    /// tall whatever its frame says. The system draws this one too, so a tap pastes without a question.
    struct PasteControl: UIViewRepresentable {
        let paste: (String) -> Void

        func makeCoordinator() -> Target { Target() }

        func makeUIView(context: Context) -> UIPasteControl {
            let configuration = UIPasteControl.Configuration()
            configuration.displayMode = .iconAndLabel
            configuration.cornerStyle = .medium
            configuration.baseBackgroundColor = UIColor(Color.accentColor)
            let control = UIPasteControl(configuration: configuration)
            control.target = context.coordinator
            return control
        }

        func updateUIView(_ control: UIPasteControl, context: Context) {
            context.coordinator.paste = paste
        }

        func sizeThatFits(_ proposal: ProposedViewSize, uiView: UIPasteControl, context: Context) -> CGSize? {
            // The control's own size, which grows with the text size. Smaller than that, it is blank.
            let fitting = uiView.intrinsicContentSize
            return CGSize(width: max(fitting.width, 112), height: max(fitting.height, Family.minTap))
        }

        final class Target: UIResponder {
            var paste: (String) -> Void = { _ in }

            override init() {
                super.init()
                pasteConfiguration = UIPasteConfiguration(forAccepting: NSString.self)
            }

            override func paste(itemProviders: [NSItemProvider]) {
                guard let provider = itemProviders.first(where: { $0.canLoadObject(ofClass: String.self) }) else { return }
                _ = provider.loadObject(ofClass: String.self) { [weak self] text, _ in
                    guard let text else { return }
                    Task { @MainActor in self?.paste(text) }
                }
            }
        }
    }
#endif
