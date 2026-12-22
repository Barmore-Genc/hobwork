import Foundation
import Testing
import WebKit
@testable import Hobwork

/// `alert()`, `confirm()` and `prompt()` asked by a real page in the app's web view.
@MainActor
struct JavaScriptDialogTests {
    final class Screen {
        var shown: [JavaScriptDialog] = []
        var pending: [PendingDialog] = []
    }

    static func hobPage() throws -> URL {
        try #require(URL(string: "https://spools.apps.hobwork.invalid/"))
    }

    static func host() throws -> URL {
        try #require(URL(string: "https://hobwork.invalid"))
    }

    let screen = Screen()

    /// A hob page, with dialogs going to `screen`, where `reply` answers them.
    func page(reply: @escaping (PendingDialog) -> Void) async throws -> WebController {
        let web = try await connectedWebController(host: Self.host())
        web.webView.loadHTMLString("<p>page</p>", baseURL: try Self.hobPage())
        _ = try await eventually { !web.webView.isLoading }
        web.dialogs.present = { [screen] dialog, pending in
            screen.shown.append(dialog)
            reply(pending)
            return true
        }
        return web
    }

    @Test func alertReturnsAfterOK() async throws {
        let web = try await page { $0.answer("") }
        let after = try await web.webView.evaluateJavaScript("alert('Saved'); 'after'") as? String
        #expect(after == "after")
        #expect(screen.shown == [JavaScriptDialog(kind: .alert, title: "spools", message: "Saved")])
    }

    @Test func confirmReturnsTheAnswer() async throws {
        let yes = try await page { $0.answer("") }
        #expect(try await yes.webView.evaluateJavaScript("confirm('Delete?')") as? Bool == true)
        let no = try await page { $0.answer(nil) }
        #expect(try await no.webView.evaluateJavaScript("confirm('Delete?')") as? Bool == false)
    }

    @Test func promptReturnsTheText() async throws {
        let typed = try await page { $0.answer("Blue") }
        #expect(try await typed.webView.evaluateJavaScript("prompt('Name?', 'Red')") as? String == "Blue")
        #expect(screen.shown.last?.defaultText == "Red")
        #expect(screen.shown.last?.message == "Name?")
        let cancelled = try await page { $0.answer(nil) }
        #expect(try await cancelled.webView.evaluateJavaScript("String(prompt('Name?'))") as? String == "null")
    }

    @Test func nothingToShowItOnAnswersCancel() async throws {
        let web = try await page { _ in }
        web.dialogs.present = { _, _ in false }
        #expect(try await web.webView.evaluateJavaScript("confirm('Delete?')") as? Bool == false)
    }

    /// The real presenter, with the web view in no window.
    @Test func aWebViewThatIsNotOnScreenAnswersCancel() async throws {
        let web = try await connectedWebController(host: Self.host())
        web.webView.loadHTMLString("<p>page</p>", baseURL: try Self.hobPage())
        _ = try await eventually { !web.webView.isLoading }
        #expect(try await web.webView.evaluateJavaScript("confirm('Delete?')") as? Bool == false)
    }

    /// The alert was thrown away without a button tapped.
    @Test func aDialogThatGoesAwayAnswersCancel() async throws {
        var answers: [String?] = []
        let dialogs = JavaScriptDialogs()
        dialogs.present = { _, _ in true }
        dialogs.show(JavaScriptDialog(kind: .confirm, title: "spools", message: "?")) { answers.append($0) }
        #expect(try await eventually { answers == [nil] })
    }

    @Test func theAnswerIsGivenOnce() {
        var count = 0
        let pending = PendingDialog { _ in count += 1 }
        pending.answer("")
        pending.answer(nil)
        pending.cancel()
        #expect(count == 1)
    }

    /// The page is replaced while its question is up: the question goes, with Cancel.
    @Test func leavingThePageCancels() async throws {
        var dismissed = false
        let web = try await page { [screen] pending in
            pending.dismiss = { dismissed = true }
            screen.pending.append(pending)
        }
        var answer: Bool?
        web.webView.evaluateJavaScript("confirm('Delete?')") { value, _ in answer = value as? Bool ?? false }
        #expect(try await eventually { !screen.pending.isEmpty })
        #expect(answer == nil)
        web.open(link: "/p/spools/")
        #expect(dismissed)
        #expect(try await eventually { answer != nil })
        #expect(answer == false)
        // A tap on the old alert after that changes nothing.
        try #require(screen.pending.first).answer("")
    }

    @Test func signingOutCancels() async throws {
        let web = try await page { [screen] in screen.pending.append($0) }
        var answer: Bool?
        web.webView.evaluateJavaScript("confirm('Delete?')") { value, _ in answer = value as? Bool ?? false }
        #expect(try await eventually { !screen.pending.isEmpty })
        await web.reset()
        #expect(try await eventually { answer == false })
    }

    @Test func theTitleIsTheHobElseTheHost() throws {
        let policy = try LinkPolicy(host: #require(URL(string: "https://hobwork.example.com")))
        #expect(policy.dialogTitle(scheme: "https", host: "spools.apps.hobwork.example.com", port: nil) == "spools")
        #expect(policy.dialogTitle(scheme: "https", host: "fix--spools.apps.hobwork.example.com", port: nil) == "spools")
        #expect(policy.dialogTitle(scheme: "https", host: "hobwork.example.com", port: nil) == "hobwork.example.com")
        #expect(policy.dialogTitle(scheme: "https", host: "other.example.org", port: nil) == "other.example.org")
        #expect(policy.dialogTitle(scheme: "data", host: "", port: nil) == "Hobwork")
    }
}
