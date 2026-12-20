import SwiftUI
#if canImport(AppKit)
    import AppKit
#endif
import UserNotifications

struct SettingsView: View {
    let model: AppModel

    @Environment(\.dismiss) private var dismiss
    @Environment(\.openURL) private var openURL
    @Environment(\.scenePhase) private var scenePhase
    @State private var notifications: UNAuthorizationStatus?
    @State private var confirmingSignOut = false
    @State private var query = ""
    @State private var copied = false
    @AppStorage("requireFaceID") private var requireFaceID = false

    var body: some View {
        NavigationStack {
            Form {
                let items = SettingsItem.visible(query: query, paired: model.pairing != nil)
                if items.isEmpty {
                    Section { Text("No settings match") }
                }
                ForEach(items, id: \.self) { item in row(item) }
            }
            .formStyle(.grouped)
            .searchable(text: $query, prompt: "Search settings")
            #if os(iOS)
                .navigationDestination(isPresented: Bindable(model).keysOpen) {
                    KeysView(model: model)
                }
                .navigationTitle("This \(DeviceModel.name)")
                .navigationBarTitleDisplayMode(.inline)
            #endif
            #if os(macOS)
                .navigationTitle("Settings")
            #endif
            .task {
                #if os(iOS)
                    await model.keys.load(api: model.api)
                #endif
                notifications = await model.notifier.authorizationStatus()
                await model.refreshCapabilities()
            }
            .onChange(of: scenePhase) { _, phase in
                if phase == .active { Task { notifications = await model.notifier.authorizationStatus() } }
            }
            #if os(iOS)
                .alert(model.nfcNotice ?? "", isPresented: nfcNoticeShown) {
                    Button("OK") {}
                }
            #endif
        }
        #if os(macOS)
            .frame(minWidth: 420, idealWidth: 480, minHeight: 360, idealHeight: 520)
        #endif
    }

    @ViewBuilder private func row(_ item: SettingsItem) -> some View {
        switch item {
        case .appearance:
            AppearanceSection()
        case .textSize:
            #if os(iOS)
                Section {
                    TextSizeControl()
                } header: {
                    Text("Text size")
                } footer: {
                    Text("Text also follows the text size you set on your \(DeviceModel.name).")
                }
            #endif
        case .notifications:
            Section {
                LabeledContent("Notifications", value: Self.notificationsText(notifications))
                if notifications == .denied {
                    Button(Self.openSettingsTitle) {
                        if let url = Self.notificationSettingsURL { openURL(url) }
                    }
                }
            }
        case .alarms:
            #if os(iOS)
                AlarmsSection(model: model)
            #endif
        case .focus:
            FocusSection(model: model)
        case .nfc:
            #if os(iOS)
                NFCSection(model: model)
            #endif
        case .health:
            #if os(iOS)
                HealthSection(model: model)
            #endif
        case .faceID:
            #if os(iOS)
                Section {
                    Toggle("Require Face ID", isOn: $requireFaceID)
                } footer: {
                    Text("Widgets, Siri and notification buttons still work without it.")
                }
            #endif
        case .hobPermissions:
            Section {
                NavigationLink {
                    HobPermissionsView(router: model.web.bridge.router)
                } label: {
                    Label("Hob Permissions", systemImage: "hand.raised")
                }
            } footer: {
                Text("Hobs ask before they use the camera, read your clipboard, write NFC tags or set alarms and timers.")
            }
        case .connection:
            if let pairing = model.pairing {
                Section("Connection") {
                    LabeledContent("Address", value: pairing.host.absoluteString)
                    LabeledContent("Device name", value: pairing.credentials.name)
                    LabeledContent("Connection") {
                        HStack(spacing: 6) {
                            Circle()
                                .fill(model.connection?.state == .connected ? Color.green : Color.orange)
                                .frame(width: 8, height: 8)
                                .accessibilityHidden(true)
                            Text(connectionText)
                        }
                    }
                    if model.connection?.state != .connected {
                        Button("Reconnect") { model.connection?.reconnect() }
                    }
                }
            }
        case .keys:
            #if os(iOS)
                Section {
                    NavigationLink {
                        KeysView(model: model)
                    } label: {
                        LabeledContent {
                            Text(model.keys.keys.isEmpty ? "" : "\(model.keys.keys.count)")
                        } label: {
                            Label("Keys", systemImage: "key")
                        }
                    }
                }
            #endif
        case .siri:
            #if os(iOS)
                Section("Shortcuts") {
                    NavigationLink {
                        SiriShortcutsView()
                    } label: {
                        Label("Siri Shortcuts", systemImage: "mic")
                    }
                }
            #endif
        case .support:
            Section("Help") {
                helpLink("Support", AppLinks.support)
                if SettingsItem.privacy.matches(query) { helpLink("Privacy policy", AppLinks.privacyPolicy) }
            }
        case .privacy:
            if !SettingsItem.support.matches(query) {
                Section("Help") { helpLink("Privacy policy", AppLinks.privacyPolicy) }
            }
        case .version:
            Section {
                Button {
                    SettingsView.copy(AppModel.appVersion)
                    copied = true
                    Task {
                        try? await Task.sleep(for: .seconds(2))
                        copied = false
                    }
                } label: {
                    LabeledContent("Version", value: copied ? "Copied" : AppModel.appVersion)
                        .frame(minHeight: 44)
                }
                .foregroundStyle(.primary)
                .accessibilityHint("Copies the version and build number")
            } header: {
                Text("About")
            }
        case .signOut:
            Section {
                // On the button, so the iPad popover points at it inside the sheet.
                Button("Sign Out", role: .destructive) { confirmingSignOut = true }
                    .confirmationDialog("Sign out of this host?", isPresented: $confirmingSignOut, titleVisibility: .visible) {
                        Button("Sign Out", role: .destructive) {
                            Task {
                                dismiss()
                                await model.signOut()
                            }
                        }
                    }
            } header: {
                Text("Danger zone")
            } footer: {
                Text("Removes this device from the host. To use it again, connect it again.")
            }
        }
    }

    private func helpLink(_ title: String, _ url: URL) -> some View {
        Link(destination: url) {
            LabeledContent {
                Image(systemName: "arrow.up.right").foregroundStyle(.secondary).accessibilityHidden(true)
            } label: {
                Text(title)
            }
            .frame(minHeight: 44)
        }
    }

    static func copy(_ text: String) {
        #if os(iOS)
            UIPasteboard.general.string = text
        #else
            NSPasteboard.general.clearContents()
            NSPasteboard.general.setString(text, forType: .string)
        #endif
    }

    #if os(iOS)
        private var nfcNoticeShown: Binding<Bool> {
            Binding(get: { model.nfcNotice != nil }, set: { if !$0 { model.nfcNotice = nil } })
        }

        private static let openSettingsTitle = "Open Settings"
        private static let notificationSettingsURL = URL(string: UIApplication.openNotificationSettingsURLString)
    #else
        private static let openSettingsTitle = "Open System Settings"
        private static let notificationSettingsURL = URL(string: "x-apple.systempreferences:com.apple.Notifications-Settings.extension?id=dev.bgenc.hobwork")
    #endif

    private var connectionText: String {
        switch model.connection?.state {
        case .connected: "Connected"
        case .connecting: "Connecting"
        case .waiting: "Waiting to reconnect"
        case .ownerNotAllowed: "Your account can't sign in to this host"
        case .unauthorized: "Removed by the host"
        case .stopped, nil: "Not connected"
        }
    }

    static func notificationsText(_ status: UNAuthorizationStatus?) -> String {
        guard let status else { return "" }
        if status.allowsNotifications { return "On" }
        switch status {
        case .denied: return "Off"
        case .notDetermined: return "Not set up"
        default: return ""
        }
    }
}

#if os(iOS)
private struct AlarmsSection: View {
    let model: AppModel

    var body: some View {
        Section {
            if model.capabilities.alarms {
                NavigationLink {
                    AlarmsView(model: model)
                } label: {
                    LabeledContent("Alarms and timers", value: "Allowed")
                }
            } else {
                LabeledContent("Alarms and timers", value: "Not allowed")
                Button("Allow Alarms") { Task { await model.requestAlarms() } }
            }
        } footer: {
            Text("Hobs can set alarms and timers that ring on this \(DeviceModel.name), even in silent mode and Focus. A hob's page asks before it sets its first one. If you declined before, allow alarms for Hobwork in the Settings app.")
        }
    }
}

#endif

private struct FocusSection: View {
    let model: AppModel

    @State private var labels = FocusLabels()

    var body: some View {
        Section {
            LabeledContent("Focus", value: labels.setUp ? "Set up" : "Not set up")
            if !labels.active.isEmpty {
                LabeledContent("Active", value: labels.active.joined(separator: ", "))
            }
        } footer: {
            #if os(macOS)
                Text("To let hobs know when a Focus turns on or off, open System Settings, go to Focus, choose a Focus, click Add Filter, choose Hobwork and enter a label such as work.")
            #else
                Text("To let hobs know when a Focus turns on or off, open Settings, go to Focus, choose a Focus, tap Add Filter, choose Hobwork and enter a label such as work.")
            #endif
        }
        .task { labels = FocusLabels.file.read() }
    }
}

#if os(iOS)

private struct NFCSection: View {
    let model: AppModel

    var body: some View {
        Section {
            if model.capabilities.nfc {
                Button("Scan Tag") { Task { await model.scanTag() } }
            } else {
                LabeledContent("NFC", value: "Not available")
            }
        } footer: {
            if !model.capabilities.nfc {
                Text("This device has no NFC reader.")
            }
            Text("Scanning a tag written by a hob runs that hob's handler for it. Tags with other links go to the hobs that handle those links. To use a tag without opening Hobwork, create a personal automation for it in the Shortcuts app and add Send Tag to Hobwork with the tag's link.")
        }
    }
}
#endif


/// Dark, Light or Match phone, kept in `UserDefaults` and applied to the app and its hob pages.
struct AppearanceSection: View {
    @Bindable private var appearance = HobAppearanceSetting.shared

    var body: some View {
        Section {
            Picker("Appearance", selection: $appearance.mode) {
                ForEach(HobAppearance.choices, id: \.self) { Text($0.title).tag($0) }
            }
            #if os(iOS)
                .pickerStyle(.segmented)
            #endif
        } header: {
            Text("Appearance")
        } footer: {
            Text("Dark is the default. Match phone follows your \(DeviceModel.name)'s Light and Dark setting.")
        }
    }
}
