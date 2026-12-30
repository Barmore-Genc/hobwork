#if os(iOS)
    import SwiftUI
    import Testing
    import UIKit
    @testable import Hobwork

    @MainActor
    struct AppTextSizeTests {
        @Observable
        final class Box {
            var setting = TextSizeSetting(index: nil)
            var made = 0
        }

        struct Probe: View {
            let box: Box
            var body: some View { Color.clear.onAppear { box.made += 1 } }
        }

        struct Root: View {
            let box: Box
            var body: some View { Probe(box: box).appTextSize(box.setting) }
        }

        /// The first size someone picks must not rebuild the screen, or an open sheet closes.
        @Test func pickingASizeKeepsTheSameScreen() async throws {
            let box = Box()
            let scene = try #require(UIApplication.shared.connectedScenes.first as? UIWindowScene)
            let window = UIWindow(windowScene: scene)
            window.rootViewController = UIHostingController(rootView: Root(box: box))
            window.isHidden = false
            try await Task.sleep(for: .milliseconds(300))
            #expect(box.made == 1)
            box.setting = TextSizeSetting(index: 5)
            try await Task.sleep(for: .milliseconds(300))
            #expect(box.made == 1)
            window.isHidden = true
        }
    }
#endif
