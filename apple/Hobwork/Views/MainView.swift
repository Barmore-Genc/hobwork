import SwiftUI
import WebKit

struct MainView: View {
    let model: AppModel

    var body: some View {
        @Bindable var model = model
        #if os(macOS)
            content
                .signOutQuestion($model.confirmingSignOut, model: model)
                .toolbar {
                    ToolbarItemGroup(placement: .navigation) {
                        Button("Back", systemImage: "chevron.backward") { model.web.goBack() }
                            .disabled(!model.web.canGoBack)
                        Button("Home", systemImage: "house") { model.web.goHome() }
                        Button("Reload", systemImage: "arrow.clockwise") { model.web.refresh() }
                    }
                    ToolbarItem(placement: .primaryAction) {
                        SettingsLink {
                            Label("Settings", systemImage: "gearshape")
                                .overlay(alignment: .topTrailing) {
                                    ConnectionDot(state: model.connection?.state)
                                        .offset(x: 4, y: -2)
                                }
                        }
                        .help(ConnectionDot.text(for: model.connection?.state))
                    }
                }
                .navigationTitle(model.web.title ?? "Hobwork")
        #else
            TabView(selection: $model.tab) {
                Tab("Hobs", systemImage: "square.grid.2x2", value: AppModel.Tab.hobs) {
                    NavigationStack(path: $model.hobPath) {
                        HobsView(model: model)
                            .demoBanner(model)
                            .navigationDestination(for: AppModel.HobRoute.self) { _ in
                                if model.demo {
                                    DemoHobScreen(hob: model.demoHob).demoBanner(model)
                                } else {
                                    HobScreen(model: model)
                                }
                            }
                    }
                }
                Tab("Activity", systemImage: "clock.arrow.circlepath", value: AppModel.Tab.activity) {
                    if model.demo { DemoActivityView(model: model) } else { ActivityTab(model: model) }
                }
                Tab("Settings", systemImage: "gearshape", value: AppModel.Tab.settings) {
                    if model.demo { DemoSettingsView(model: model) } else { SettingsView(model: model) }
                }
                .badge(Self.settingsBadge(state: model.connection?.state, everConnected: model.connection?.everConnected ?? false, demo: model.demo))
            }
            .onChange(of: model.sheet) { _, sheet in
                if sheet == .settings {
                    model.tab = .settings
                    model.sheet = nil
                }
            }
            .sheet(item: sheet) { sheet in
                switch sheet {
                case .settings:
                    EmptyView()
                case .alarms:
                    NavigationStack {
                        AlarmsView(model: model)
                            .toolbar {
                                ToolbarItem(placement: .confirmationAction) {
                                    Button("Done") { model.sheet = nil }
                                }
                            }
                    }
                }
            }
            .alert(model.nfcNotice ?? "", isPresented: nfcNoticeShown) {
                Button("OK") {}
            }
            .signOutQuestion($model.confirmingSignOut, model: model)
            // With another host to fall back on, there is no pairing screen to say it on.
            .alert(model.notice ?? "", isPresented: noticeShown) {
                Button("OK") {}
            }
        #endif
    }

    #if os(iOS)
        /// "!" when the host can't be reached. Not during the first connect, which is not a problem yet.
        static func settingsBadge(state: DeviceConnection.State?, everConnected: Bool, demo: Bool) -> Text? {
            guard !demo, state != .connected, everConnected || state != .connecting else { return nil }
            return Text("!").accessibilityLabel("Not connected")
        }
    #endif

    private var content: some View {
        ZStack {
            WebView(webView: model.web.webView)
                .linkErrorAlert(model.web)
            if model.web.isBlank { BlankPageView(web: model.web) }
            if let error = model.web.loadError {
                ContentUnavailableView {
                    Label("Can't load Hobwork", systemImage: "wifi.exclamationmark")
                } description: {
                    Text(error)
                } actions: {
                    Button("Try Again") { model.web.refresh() }
                        .buttonStyle(.borderedProminent)
                }
                .background(.background)
            }
        }
    }

    #if os(iOS)
        private var sheet: Binding<AppModel.Sheet?> {
            Binding(get: { model.sheet }, set: { model.sheet = $0 })
        }

        private var noticeShown: Binding<Bool> {
            Binding(get: { model.pairing != nil && model.notice != nil }, set: { if !$0 { model.notice = nil } })
        }

        private var nfcNoticeShown: Binding<Bool> {
            Binding(get: { model.nfcNotice != nil && model.sheet == nil }, set: { if !$0 { model.nfcNotice = nil } })
        }
    #endif
}

/// Over a page that loaded and drew nothing.
struct BlankPageView: View {
    let web: WebController

    var body: some View {
        ContentUnavailableView {
            Label("This page did not start", systemImage: "exclamationmark.triangle")
        } description: {
            Text("It loaded with nothing to show.")
        } actions: {
            Button("Try Again") { Task { await web.tryAgain() } }
                .buttonStyle(.borderedProminent)
                .controlSize(.large)
        }
        .background(.background)
    }
}

/// The words of the Sign Out question, asked in Settings and for the web UI's Sign out.
enum SignOutQuestion {
    static let title = "Sign out of this host?"
    static let action = "Sign Out"
    static let consequence = "Removes this device from the host. To use it again, connect it again."
}

private extension View {
    func signOutQuestion(_ shown: Binding<Bool>, model: AppModel) -> some View {
        lightTap(onAsking: shown.wrappedValue)
            .alert(SignOutQuestion.title, isPresented: shown) {
            Button(SignOutQuestion.action, role: .destructive) { Task { await model.signOut() } }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text(SignOutQuestion.consequence)
        }
    }
}

private struct ConnectionDot: View {
    let state: DeviceConnection.State?

    var body: some View {
        Circle()
            .fill(state == .connected ? Color.green : Color.orange)
            .frame(width: 7, height: 7)
            .accessibilityHidden(true)
    }

    static func text(for state: DeviceConnection.State?) -> String {
        state == .connected ? "Connected to Hobwork" : "Not connected to Hobwork"
    }
}

#if os(macOS)
    struct WebView: NSViewRepresentable {
        let webView: WKWebView

        func makeNSView(context: Context) -> WKWebView { webView }

        func updateNSView(_ nsView: WKWebView, context: Context) {}
    }

    /// The View menu's items for the web view.
    struct WebCommands: Commands {
        let model: AppModel

        var body: some Commands {
            CommandGroup(before: .toolbar) {
                Button("Back") { model.web.goBack() }
                    .keyboardShortcut("[", modifiers: .command)
                    .disabled(model.pairing == nil || !model.web.canGoBack)
                Button("Home") { model.web.goHome() }
                    .keyboardShortcut("h", modifiers: [.command, .shift])
                    .disabled(model.pairing == nil)
                Button("Reload") { model.web.refresh() }
                    .keyboardShortcut("r", modifiers: .command)
                    .disabled(model.pairing == nil)
                Divider()
            }
        }
    }
#else
    struct WebView: UIViewRepresentable {
        let webView: WKWebView

        func makeUIView(context: Context) -> WKWebView { webView }

        func updateUIView(_ uiView: WKWebView, context: Context) {}
    }
#endif
