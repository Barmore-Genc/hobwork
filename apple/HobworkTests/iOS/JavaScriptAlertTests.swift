import Testing
import UIKit
@testable import Hobwork

/// The real alert on a real window.
@MainActor
struct JavaScriptAlertTests {
    func window() throws -> UIWindow {
        let scene = try #require(UIApplication.shared.connectedScenes.first as? UIWindowScene)
        let window = UIWindow(windowScene: scene)
        window.rootViewController = UIViewController()
        window.isHidden = false
        return window
    }

    @Test func eachKindHasItsButtonsAndField() {
        let pending = PendingDialog { _ in }
        func alert(_ kind: JavaScriptDialog.Kind) -> UIAlertController {
            JavaScriptDialogs.alertController(
                for: JavaScriptDialog(kind: kind, title: "spools", message: "Name?", defaultText: "Red"), pending
            )
        }
        #expect(alert(.alert).actions.map(\.title) == ["OK"])
        #expect(alert(.confirm).actions.map(\.title) == ["Cancel", "OK"])
        #expect(alert(.confirm).textFields?.isEmpty ?? true)
        #expect(alert(.prompt).textFields?.first?.text == "Red")
        #expect(alert(.prompt).title == "spools")
    }

    /// Shown over a sheet that is already up, and answered when cancelled from outside.
    @Test func itShowsOverASheetAndCancelTakesItDown() async throws {
        let window = try window()
        defer { window.isHidden = true }
        let root = try #require(window.rootViewController)
        let sheet = UIViewController()
        root.present(sheet, animated: false)
        #expect(try await eventually { sheet.viewIfLoaded?.window != nil && !sheet.isBeingPresented })
        var answers: [String?] = []
        let dialogs = JavaScriptDialogs()
        dialogs.present = { JavaScriptDialogs.present($0, $1, on: sheet) }
        dialogs.show(JavaScriptDialog(kind: .confirm, title: "spools", message: "?")) { answers.append($0) }
        #expect(sheet.presentedViewController is UIAlertController)
        #expect(answers.isEmpty)
        dialogs.cancelAll()
        #expect(answers == [nil])
        #expect(try await eventually { sheet.presentedViewController == nil })
    }

    /// UIKit refuses to present on a controller that is already presenting, and only logs it.
    @Test func aRefusedPresentationAnswersCancel() throws {
        let window = try window()
        defer { window.isHidden = true }
        let root = try #require(window.rootViewController)
        root.present(UIViewController(), animated: false)
        var answers: [String?] = []
        let dialogs = JavaScriptDialogs()
        dialogs.present = { JavaScriptDialogs.present($0, $1, on: root) }
        dialogs.show(JavaScriptDialog(kind: .confirm, title: "spools", message: "?")) { answers.append($0) }
        #expect(answers == [nil])
    }
}
