import SwiftUI
import UIKit
import WebKit

/// One hob as an app of its own: its own icon, Settings page and Battery line, with the
/// native features its page uses (NFC, camera, printing, sharing). It shows the hob's page
/// and nothing of Hobwork's, and uses the device the Hobwork app paired: the credentials
/// are in the app group's Keychain group, so there is nothing to sign in to here.
///
/// It has no socket and no pushes of its own: commands, notifications, alarms and Live
/// Activities stay with the Hobwork app. Which hob it shows comes from `HobworkHob` in its
/// Info.plist (see `HobApp.yml` and `just hob-app`).
@main
struct HobApp: App {
    @State private var model = HobAppModel()
    @Environment(\.scenePhase) private var scenePhase

    var body: some Scene {
        WindowGroup {
            HobAppView(model: model)
                .onOpenURL { model.open($0) }
                .onContinueUserActivity(NSUserActivityTypeBrowsingWeb) { activity in
                    if let url = activity.webpageURL { model.open(url) }
                }
        }
        .onChange(of: scenePhase) { _, phase in
            if phase == .active { model.sceneBecameActive() }
        }
    }
}

struct HobAppView: View {
    let model: HobAppModel
    @Environment(\.openURL) private var openURL

    /// The Hobwork app signs this iPhone in; coming back here picks the sign-in up.
    private func openHobwork() {
        if let url = URL(string: "hobwork://") { openURL(url) }
    }

    private var signIn: some View {
        ContentUnavailableView {
            Label("Sign in with Hobwork first", systemImage: "link")
        } description: {
            Text("\(model.name) uses the Hobwork app's sign-in. Connect Hobwork to your host, then come back.")
        } actions: {
            Button("Open Hobwork") { openHobwork() }
                .buttonStyle(.borderedProminent)
                .controlSize(.large)
            Button("Check Again") { model.reload() }
                .buttonStyle(.bordered)
                .controlSize(.large)
        }
    }

    var body: some View {
        if model.pairing == nil {
            // Scrolls only when it does not fit, for example with the largest text sizes.
            ViewThatFits(in: .vertical) {
                signIn
                ScrollView { signIn }
            }
        } else {
            ZStack {
                HobWebView(webView: model.web.webView)
                    .ignoresSafeArea(edges: .bottom)
                if let error = model.web.loadError {
                    ContentUnavailableView {
                        Label("Couldn't open \(model.name)", systemImage: "wifi.exclamationmark")
                    } description: {
                        Text(error)
                    } actions: {
                        Button("Try Again") { model.web.refresh() }
                            .buttonStyle(.borderedProminent)
                            .controlSize(.large)
                    }
                    .background(.background)
                }
            }
            .alert(model.notice ?? "", isPresented: noticeShown) {
                Button("OK", role: .cancel) {}
            }
        }
    }

    private var noticeShown: Binding<Bool> {
        Binding(get: { model.notice != nil }, set: { if !$0 { model.notice = nil } })
    }
}

private struct HobWebView: UIViewRepresentable {
    let webView: WKWebView

    func makeUIView(context: Context) -> WKWebView { webView }

    func updateUIView(_ uiView: WKWebView, context: Context) {}
}
