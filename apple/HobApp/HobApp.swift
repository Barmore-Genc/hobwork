import CoreSpotlight
import SwiftUI
import UIKit
import WebKit

/// One hob as an app of its own: its own icon, Settings page and Battery line, with the
/// native features its page uses (NFC, camera, printing, sharing). It shows the hob's page
/// and nothing of Hobwork's, and uses the device the Hobwork app paired: the credentials
/// are in the app group's Keychain group, so there is nothing to sign in to here.
///
/// The hob's notifications and Live Activities come here through the push relay, with its own
/// extension to open them, and a tap on one opens its page here. It has no socket: commands
/// and alarms from hobs stay with the Hobwork app.
/// Which hob it shows comes from `HobworkHob` in its Info.plist (see `just hob-app`).
@main
struct HobApp: App {
    @UIApplicationDelegateAdaptor private var delegate: HobAppDelegate
    @Environment(\.scenePhase) private var scenePhase

    private var model: HobAppModel { delegate.model }

    var body: some Scene {
        WindowGroup {
            HobAppView(model: model)
                .appTextSize(TextSizeModel.shared.setting)
                .onOpenURL { model.open($0) }
                .onContinueUserActivity(NSUserActivityTypeBrowsingWeb) { activity in
                    if let url = activity.webpageURL { model.open(url) }
                }
                .onContinueUserActivity(CSSearchableItemActionType) { activity in
                    if let id = activity.userInfo?[CSSearchableItemActivityIdentifier] as? String { model.openSearchResult(id) }
                }
        }
        .onChange(of: scenePhase) { _, phase in
            if phase == .active {
                TextSizeModel.shared.reload()
                model.sceneBecameActive()
            }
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
    @State private var missing = false

    /// The Hobwork app signs this iPhone in; coming back here picks the sign-in up. Without the app, say so.
    private func openHobwork() {
        guard let url = URL(string: "hobwork://") else { return }
        openURL(url) { accepted in
            if !accepted { missing = true }
        }
    }

    /// Laid out like the Pocket ID sign-in the hob pages use: logo, a serif title, one
    /// light button, and a quiet link at the bottom, on the hob's dark background.
    private var signIn: some View {
        VStack(spacing: 0) {
            Spacer(minLength: 48)
            Image("LaunchIcon")
                .resizable()
                .scaledToFit()
                .frame(width: 80, height: 80)
                .clipShape(.rect(cornerRadius: 18, style: .continuous))
                .accessibilityHidden(true)
                .padding(.bottom, 28)
            Text("Sign in to \(model.name)")
                .font(.title2.bold())
                .multilineTextAlignment(.center)
                .padding(.bottom, 12)
            Text("\(model.name) uses your Hobwork sign-in. Open Hobwork to connect this \(UIDevice.current.model), then come back.")
                .font(.body)
                .foregroundStyle(.white.opacity(0.65))
                .multilineTextAlignment(.center)
                .padding(.bottom, 36)
            Button("Open Hobwork", action: openHobwork)
                .buttonStyle(FamilyPrimaryButton())
                .frame(maxWidth: 320)
            Spacer(minLength: 48)
            Button { model.reload() } label: {
                Text("Signed in already? Check again")
                    .font(.footnote)
                    .foregroundStyle(.white.opacity(0.6))
                    .frame(minWidth: 44, minHeight: 44)
                    .padding(.horizontal, 12)
                    .contentShape(.rect)
            }
            .buttonStyle(.plain)
            HStack(spacing: 12) {
                footerLink("Support", AppLinks.support)
                footerLink("Privacy policy", AppLinks.privacyPolicy)
            }
            .font(.footnote)
            .foregroundStyle(.white.opacity(0.6))
            .padding(.bottom, 8)
        }
        .padding(.horizontal, 28)
        .frame(maxWidth: 520)
        .frame(maxWidth: .infinity, minHeight: 0)
    }

    /// A link whose whole 44 point box can be tapped, not only its words.
    private func footerLink(_ title: String, _ destination: URL) -> some View {
        Link(destination: destination) {
            Text(title)
                .frame(minWidth: 44, minHeight: 44)
                .padding(.horizontal, 4)
                .contentShape(.rect)
        }
    }

    var body: some View {
        Group {
            if model.pairing == nil {
                // Scrolls only when it does not fit, for example with the largest text sizes.
                ViewThatFits(in: .vertical) {
                    signIn
                    ScrollView { signIn }
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .background(Color("LaunchBackground"))
                .foregroundStyle(.white)
                .environment(\.colorScheme, .dark)
                .alert("Hobwork is not on this \(UIDevice.current.model)", isPresented: $missing) {
                    Button("OK", role: .cancel) {}
                } message: {
                    Text("Install the Hobwork app, connect it, then come back.")
                }
            } else {
                ZStack {
                    // Down to the bottom edge, as in the Hobwork app. Still ends above the keyboard, also when
                    // only its bar shows (a hardware keyboard), so a page's bottom buttons stay in sight.
                    HobWebView(webView: model.web.webView)
                        .ignoresSafeArea(.container, edges: .bottom)
                        .linkErrorAlert(model.web)
                    if !model.web.hasLoaded || model.web.isBlank, model.web.loadError == nil {
                        HobLoadingView(name: model.name, blank: model.web.isBlank, retry: { Task { await model.web.tryAgain() } })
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
                .background(topColor.ignoresSafeArea())
                .animation(.easeOut(duration: 0.3), value: model.web.hasLoaded)
                .animation(.easeOut(duration: 0.3), value: model.web.isBlank)
                .alert(model.notice ?? "", isPresented: noticeShown) {
                    Button("OK", role: .cancel) {}
                }
            }
        }
        // The web view's prefers-color-scheme follows this too, and the status bar text
        // turns light on dark.
        .preferredColorScheme(model.appearance.mode.colorScheme)
    }

    /// The status bar and Dynamic Island area: the page's theme-color, else what the web view
    /// shows under the page, else the hob's launch background.
    private var topColor: Color {
        if let themeColor = model.themeColor { return Color(uiColor: themeColor) }
        if model.web.hasLoaded { return Color(uiColor: model.web.webView.underPageBackgroundColor) }
        return Color("LaunchBackground")
    }

    private var noticeShown: Binding<Bool> {
        Binding(get: { model.notice != nil }, set: { if !$0 { model.notice = nil } })
    }
}

/// Until the hob's page has drawn: the launch screen again (the hob's icon, 96 points, in the
/// middle of its background), so the switch from one to the other cannot be seen. The icon
/// breathes gently, a spinner fades in below it only when the page is slow, and the whole
/// view fades out once the page is ready. A page that loaded and drew nothing brings it back,
/// with Try Again at once.
struct HobLoadingView: View {
    let name: String
    let blank: Bool
    let retry: () -> Void
    @State private var slow = false
    @State private var verySlow = false
    @State private var breathing = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        ZStack {
            Color("LaunchBackground")
            Image("LaunchIcon")
                .resizable()
                .frame(width: 96, height: 96)
                .scaleEffect(breathing ? 0.94 : 1)
                .accessibilityHidden(true)
            ProgressView()
                .tint(.white)
                .controlSize(.large)
                .opacity(slow && !blank ? 1 : 0)
                .offset(y: 96)
                .accessibilityLabel("Opening \(name)")
            if verySlow || blank {
                VStack(spacing: 12) {
                    Text(blank ? "\(name) did not start" : "Still opening \(name)")
                        .font(.subheadline)
                        .foregroundStyle(.white.opacity(0.65))
                        .multilineTextAlignment(.center)
                        .fixedSize(horizontal: false, vertical: true)
                    Button("Try Again", action: retry)
                        .buttonStyle(FamilySecondaryButton())
                        .frame(maxWidth: 320)
                }
                .padding(.horizontal, 28)
                // Starts under the icon, or under the spinner, and grows downward with large text.
                .alignmentGuide(VerticalAlignment.center) { _ in blank ? -80 : -128 }
                .transition(.opacity)
            }
        }
        .ignoresSafeArea()
        .task {
            try? await Task.sleep(for: .milliseconds(600))
            withAnimation(.easeIn(duration: 0.25)) { slow = true }
            guard !reduceMotion else { return }
            withAnimation(.easeInOut(duration: 1.1).repeatForever(autoreverses: true)) { breathing = true }
        }
        .task {
            try? await Task.sleep(for: .seconds(10.6))
            withAnimation(.easeIn(duration: 0.25)) { verySlow = true }
        }
    }
}

private struct HobWebView: UIViewRepresentable {
    let webView: WKWebView

    func makeUIView(context: Context) -> WKWebView { webView }

    func updateUIView(_ uiView: WKWebView, context: Context) {}
}
