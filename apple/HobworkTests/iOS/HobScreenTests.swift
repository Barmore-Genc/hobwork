import SwiftUI
import Testing
import UIKit
@testable import Hobwork

@MainActor
struct HobScreenTests {
    @Test func aFullScreenHobHidesTheBarAndOthersKeepIt() {
        #expect(HobScreen.showsBar(fullScreen: false))
        #expect(!HobScreen.showsBar(fullScreen: true))
    }

    @Test func theBackButtonIs44Points() {
        #expect(HobScreen.backButtonSize >= 44)
    }

    @Test func thePageStartsBelowTheFullScreenBackButton() async throws {
        let model = AppModel()
        model.web.enterFullScreen()
        let host = UIHostingController(rootView: NavigationStack { HobScreen(model: model) })
        let scene = try #require(UIApplication.shared.connectedScenes.first as? UIWindowScene)
        let window = UIWindow(windowScene: scene)
        window.rootViewController = host
        window.isHidden = false
        defer { window.isHidden = true }
        try await Task.sleep(for: .milliseconds(500))
        window.layoutIfNeeded()
        let page = model.web.webView.convert(model.web.webView.bounds, to: window)
        #expect(page.height > 0)
        #expect(page.minY >= window.safeAreaInsets.top + HobScreen.backButtonSize)
    }

    /// It used to end above the home indicator, with an empty band below it.
    @Test(arguments: [true, false]) func thePageReachesTheBottomEdge(fullScreen: Bool) async throws {
        let model = AppModel()
        if fullScreen { model.web.enterFullScreen() }
        let host = UIHostingController(rootView: NavigationStack { HobScreen(model: model) })
        let scene = try #require(UIApplication.shared.connectedScenes.first as? UIWindowScene)
        let window = UIWindow(windowScene: scene)
        window.rootViewController = host
        window.isHidden = false
        defer { window.isHidden = true }
        try await Task.sleep(for: .milliseconds(500))
        window.layoutIfNeeded()
        try #require(window.safeAreaInsets.bottom > 0)
        let page = model.web.webView.convert(model.web.webView.bounds, to: window)
        #expect(abs(page.maxY - window.bounds.maxY) < 1)
    }

    @Test func goingBackToTheListEndsFullScreen() {
        let model = AppModel()
        model.hobPath = [AppModel.HobRoute()]
        model.web.enterFullScreen()
        model.hobPath = []
        #expect(!model.web.fullScreen)
    }

    /// With search open the system keeps its bar, which gave two back buttons.
    @Test func openingAHobClosesSearch() {
        let model = AppModel()
        model.enterDemo()
        model.hobSearching = true
        model.openHob("mam")
        #expect(!model.hobSearching)
    }

    @Test func aFullScreenSwipeLeavesTheHobUnlessThereIsAnEarlierPageOfIt() {
        func inWeb(full: Bool = true, atEntry: Bool = false, hob: String? = "mam", back: String? = "mam") -> Bool {
            WebController.webSwipesBack(fullScreen: full, atEntry: atEntry, hob: hob, backHob: back)
        }
        #expect(inWeb())
        #expect(!inWeb(atEntry: true))
        #expect(!inWeb(back: nil))
        #expect(!inWeb(back: "lawn"))
        #expect(inWeb(full: false, atEntry: true, back: nil))
    }

    @Test func thePermissionButtonIsATallTargetUnderItsRow() async {
        let source = FakePermissionSource()
        source.states = [.microphone: .notAsked, .camera: .allowed]
        let permissions = PermissionsModel(source: source)
        await permissions.refresh()
        func height(_ name: PermissionName) -> CGFloat {
            let row = UIHostingController(rootView: PermissionRow(name: name, model: permissions))
            return row.sizeThatFits(in: CGSize(width: 360, height: 1000)).height
        }
        #expect(height(.microphone) - height(.camera) >= 44)
    }
}
