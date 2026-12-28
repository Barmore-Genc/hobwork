import SwiftUI
import Testing
import UIKit
import UniformTypeIdentifiers
@testable import Hobwork

/// The paste sheet and the pairing screen's Paste button, on pasteboards of their own.
@MainActor
struct PasteTests {
    nonisolated static let sizes: [UIContentSizeCategory] = [.large, .accessibilityMedium, .accessibilityExtraExtraExtraLarge]
    static let long = String(repeating: "Pasting puts the copied link in this field. ", count: 20)

    final class Answers {
        var all: [(text: String?, url: URL?)?] = []
    }

    final class Presenter: BridgePresenter {
        var bridgeViewController: UIViewController?
        var bridgeView: UIView? { nil }
        init(_ controller: UIViewController?) { bridgeViewController = controller }
    }

    private func window(_ root: UIViewController, size: UIContentSizeCategory = .large) throws -> UIWindow {
        let scene = try #require(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let window = UIWindow(windowScene: scene)
        window.traitOverrides.preferredContentSizeCategory = size
        window.rootViewController = root
        window.isHidden = false
        window.layoutIfNeeded()
        return window
    }

    private func board(_ items: [[String: Any]] = [["public.utf8-plain-text": "words"]]) -> UIPasteboard {
        let board = UIPasteboard.withUniqueName()
        board.items = items
        return board
    }

    private func find<T: UIView>(_ type: T.Type, in view: UIView) -> [T] {
        (view as? T).map { [$0] } ?? view.subviews.flatMap { find(type, in: $0) }
    }

    private func settle() async throws {
        try await Task.sleep(for: .milliseconds(700))
    }

    private func cancel(_ sheet: PasteViewController) throws -> UIButton {
        try #require(find(UIButton.self, in: sheet.view).first { $0.configuration?.title == "Cancel" })
    }

    private func labels(_ sheet: PasteViewController) -> [String] {
        find(UILabel.self, in: sheet.view).filter { !$0.isHidden }.compactMap(\.text)
    }

    @Test(arguments: sizes) func thePasteButtonIsAsBigAsItWants(size: UIContentSizeCategory) async throws {
        let root = UIViewController()
        let window = try window(root, size: size)
        defer { window.isHidden = true }
        let sheet = PasteViewController(title: "Paste a link", message: nil, board: board()) { _ in }
        root.present(sheet, animated: false)
        try await settle()
        let control = try #require(find(UIPasteControl.self, in: sheet.view).first)
        #expect(control.bounds.height >= 44)
        #expect(control.bounds.height >= control.intrinsicContentSize.height - 0.5)
        #expect(control.bounds.width >= control.intrinsicContentSize.width - 0.5)
        #expect(!control.isHidden)
    }

    @Test(arguments: sizes) func thePairingPasteButtonIsAsBigAsItWants(size: UIContentSizeCategory) async throws {
        let host = UIHostingController(rootView: Form { PasteControl { _ in } })
        let window = try window(host, size: size)
        defer { window.isHidden = true }
        try await settle()
        let control = try #require(find(UIPasteControl.self, in: host.view).first)
        #expect(control.bounds.height >= 44)
        #expect(control.bounds.width >= 112)
        #expect(control.bounds.height >= control.intrinsicContentSize.height - 0.5)
        #expect(control.bounds.width >= control.intrinsicContentSize.width - 0.5)
    }

    @Test func pasteAndCancelStayReachableUnderALongMessage() async throws {
        let root = UIViewController()
        let window = try window(root, size: .accessibilityExtraExtraExtraLarge)
        defer { window.isHidden = true }
        let sheet = PasteViewController(title: "Paste the link from the shop", message: Self.long, board: board()) { _ in }
        root.present(sheet, animated: false)
        try await settle()
        let scroll = try #require(find(UIScrollView.self, in: sheet.view).first)
        #expect(scroll.contentSize.height > scroll.bounds.height)
        #expect(sheet.contentHeight >= scroll.contentSize.height)
        scroll.contentOffset.y = scroll.contentSize.height - scroll.bounds.height
        let control = try #require(find(UIPasteControl.self, in: sheet.view).first)
        for view in [control, try cancel(sheet)] as [UIView] {
            let frame = view.convert(view.bounds, to: scroll)
            #expect(frame.height >= 44)
            #expect(scroll.bounds.contains(frame), "\(view)")
        }
    }

    @Test func theSheetGrowsWithTheTextSize() async throws {
        let root = UIViewController()
        let window = try window(root)
        defer { window.isHidden = true }
        let sheet = PasteViewController(title: "Paste", message: "A short message.", board: board()) { _ in }
        root.present(sheet, animated: false)
        try await settle()
        let small = sheet.contentHeight
        window.traitOverrides.preferredContentSizeCategory = .accessibilityExtraExtraExtraLarge
        try await settle()
        #expect(sheet.contentHeight > small)
    }

    private func provider(_ type: UTType, _ data: Data) -> NSItemProvider {
        let provider = NSItemProvider()
        provider.registerDataRepresentation(forTypeIdentifier: type.identifier, visibility: .all) { done in
            done(data, nil)
            return nil
        }
        return provider
    }

    @Test func readsPlainTextAndLinks() async {
        let plain = await PasteViewController.contents(of: [NSItemProvider(object: "PLA" as NSString)])
        #expect(plain.text == "PLA")
        #expect(plain.url == nil)
        let link = URL(string: "https://example.com/model")!
        let pasted = await PasteViewController.contents(of: [NSItemProvider(object: link as NSURL)])
        #expect(pasted.text == link.absoluteString)
        #expect(pasted.url == link)
    }

    @Test func readsTheWordsOfFormattedText() async {
        let rtf = await PasteViewController.contents(of: [provider(.rtf, Data(#"{\rtf1\ansi {\b Rich} words}"#.utf8))])
        #expect(rtf.text == "Rich words")
        let html = await PasteViewController.contents(of: [provider(.html, Data("<p><b>Grüße</b> words</p>".utf8))])
        #expect(html.text == "Grüße words")
        let other = await PasteViewController.contents(of: [provider(.text, Data("public text".utf8))])
        #expect(other.text == "public text")
    }

    /// The HTML importer fetches what the markup points at, so none of it may reach the importer.
    @Test func pastedHTMLPointsNowhere() {
        let html = #"<LINK href="http://a.test/1"><style>@import url(http://a.test/2);</style><img alt=">" src=http://a.test/3>"#
            + #"<p style="background:url(http://a.test/4)">hi<iframe src="http://a.test/5"></iframe></p>"#
            + #"<<style></style>img src=http://a.test/6><script>x</script ><x <img src="http://a.test/7">"#
        let inert = PasteViewController.inert(html: html)
        #expect(inert.range(of: "<[a-zA-Z][a-zA-Z0-9]*[^a-zA-Z0-9>]", options: .regularExpression) == nil, "\(inert)")
        #expect(!inert.lowercased().contains("<style"))
        #expect(inert.contains("<p>hi<iframe></iframe></p>"))
    }

    @Test func aPictureHasNoText() async throws {
        let png = try #require(UIImage(systemName: "star")?.pngData())
        let image = await PasteViewController.contents(of: [provider(.png, png)])
        #expect(image.text == nil)
        #expect(image.url == nil)
    }

    @Test func saysWhyThereIsNothingToPasteAndFollowsTheClipboard() async throws {
        let board = board([])
        var announced: [String] = []
        let root = UIViewController()
        let window = try window(root)
        defer { window.isHidden = true }
        let sheet = PasteViewController(title: nil, message: nil, board: board, announce: { announced.append($0) }) { _ in }
        root.present(sheet, animated: false)
        try await settle()
        let control = try #require(find(UIPasteControl.self, in: sheet.view).first)
        #expect(control.isHidden)
        #expect(labels(sheet).contains(PasteViewController.emptyMessage))
        #expect(announced == [PasteViewController.emptyMessage])

        board.image = UIImage(systemName: "star")
        try await settle()
        #expect(control.isHidden)
        #expect(labels(sheet).contains(PasteViewController.unusableMessage))
        #expect(announced.last == PasteViewController.unusableMessage)

        board.string = "words"
        try await settle()
        #expect(!control.isHidden)
        #expect(!labels(sheet).contains(PasteViewController.emptyMessage))
        #expect(!labels(sheet).contains(PasteViewController.unusableMessage))

        board.items = [["public.rtf": Data(#"{\rtf1 words}"#.utf8)]]
        try await settle()
        #expect(!control.isHidden)
    }

    private func present(on root: UIViewController, answers: Answers) async throws -> PasteViewController {
        let sheet = PasteViewController(title: nil, message: nil, board: board()) { answers.all.append($0) }
        root.present(sheet, animated: false)
        try await settle()
        return sheet
    }

    @Test func pasteCancelAndSwipeDownEachAnswerOnce() async throws {
        let root = UIViewController()
        let window = try window(root)
        defer { window.isHidden = true }

        let pasted = Answers()
        var sheet = try await present(on: root, answers: pasted)
        sheet.paste(itemProviders: [NSItemProvider(object: "PLA" as NSString)])
        try await settle()
        sheet.done(nil)
        #expect(pasted.all.count == 1)
        #expect(pasted.all.first??.text == "PLA")

        let cancelled = Answers()
        sheet = try await present(on: root, answers: cancelled)
        try cancel(sheet).sendActions(for: .primaryActionTriggered)
        try await settle()
        sheet.done(nil)
        #expect(cancelled.all.count == 1)
        #expect(cancelled.all.first! == nil)

        let swiped = Answers()
        sheet = try await present(on: root, answers: swiped)
        let presentation = try #require(sheet.presentationController)
        sheet.dismiss(animated: true)
        sheet.presentationControllerDidDismiss(presentation)
        try await settle()
        #expect(swiped.all.count == 1)
        #expect(swiped.all.first! == nil)

        // Dismissed by something else, which calls no delegate.
        let closed = Answers()
        _ = try await present(on: root, answers: closed)
        root.dismiss(animated: false)
        try await settle()
        #expect(closed.all.count == 1)
    }

    @Test func aSecondPasteWhileOneIsOpenIsCancelled() async throws {
        let root = UIViewController()
        let window = try window(root)
        defer { window.isHidden = true }
        let pasteSheet = SystemPasteSheet(board: board())
        var first = 0
        let open = Task {
            _ = try await pasteSheet.paste(title: nil, message: nil, presenter: Presenter(root))
            first += 1
        }
        try await settle()
        let sheet = try #require(root.presentedViewController as? PasteViewController)
        // The bridge's presenter is the frontmost controller, which is then the sheet itself.
        for presenter in [root, sheet] {
            let second = try await pasteSheet.paste(title: nil, message: nil, presenter: Presenter(presenter))
            #expect(second == nil)
        }
        #expect(sheet.presentedViewController == nil)
        #expect(first == 0)
        sheet.done(nil)
        try await open.value
        #expect(first == 1)
    }

    @Test func aSheetThatCannotBeShownStillAnswers() async {
        let detached = UIViewController()
        await #expect(throws: BridgeError.self) {
            _ = try await SystemPasteSheet(board: board()).paste(title: nil, message: nil, presenter: Presenter(detached))
        }
    }
}
