import SwiftUI
import UIKit
import WebKit

/// One hob as an app of its own: its own icon, Settings page and Battery line, with the
/// native features its page uses (NFC, camera, printing, sharing). It shows the hob's page
/// and nothing of Hobwork's, and uses the device the Hobwork app paired: the credentials
/// are in the app group's Keychain group, so there is nothing to sign in to here.
///
/// The hob's notifications come here through the push relay, with its own extension to open
/// them. It has no socket: commands, alarms and Live Activities stay with the Hobwork app.
/// Which hob it shows comes from `HobworkHob` in its Info.plist (see `just hob-app`).
@main
struct HobApp: App {
    @UIApplicationDelegateAdaptor private var delegate: HobAppDelegate
    @Environment(\.scenePhase) private var scenePhase

    private var model: HobAppModel { delegate.model }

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

/// Push tokens and background pushes arrive at the app delegate.
@MainActor
final class HobAppDelegate: NSObject, UIApplicationDelegate {
    let model = HobAppModel()

    func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
        model.didRegisterForPush(token: deviceToken)
    }

    func application(
        _ application: UIApplication,
        didReceiveRemoteNotification userInfo: [AnyHashable: Any],
        fetchCompletionHandler completionHandler: @escaping (UIBackgroundFetchResult) -> Void
    ) {
        let info = UncheckedUserInfo(userInfo)
        Notifier.complete(MainCompletion(completionHandler), with: .newData) {
            await self.model.didReceiveBackgroundPush(info.value)
        }
    }
}

/// Push payloads are property lists, which the system hands over as non-Sendable dictionaries.
private struct UncheckedUserInfo: @unchecked Sendable {
    let value: [AnyHashable: Any]
    init(_ value: [AnyHashable: Any]) { self.value = value }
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
                if !model.web.hasLoaded, model.web.loadError == nil {
                    HobLoadingView(name: model.name)
                        .transition(.opacity)
                }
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
            .animation(.easeOut(duration: 0.2), value: model.web.hasLoaded)
            .alert(model.notice ?? "", isPresented: noticeShown) {
                Button("OK", role: .cancel) {}
            }
        }
    }

    private var noticeShown: Binding<Bool> {
        Binding(get: { model.notice != nil }, set: { if !$0 { model.notice = nil } })
    }
}

/// Until the hob's page has drawn: its icon on its background, like the launch screen it
/// follows, so opening the app never flashes white.
struct HobLoadingView: View {
    let name: String

    var body: some View {
        ZStack {
            // The size and place the launch screen shows it at (the middle of the screen), so
            // one follows the other without a jump.
            Image("LaunchIcon")
                .resizable()
                .scaledToFit()
                .frame(width: 96, height: 96)
                .accessibilityHidden(true)
            ProgressView()
                .tint(.white)
                .controlSize(.large)
                .accessibilityLabel("Opening \(name)")
                .offset(y: 96)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Color("LaunchBackground"))
        .ignoresSafeArea()
    }
}

private struct HobWebView: UIViewRepresentable {
    let webView: WKWebView

    func makeUIView(context: Context) -> WKWebView { webView }

    func updateUIView(_ uiView: WKWebView, context: Context) {}
}
