import SwiftUI
#if canImport(AppKit)
    import AppKit
#endif
import UserNotifications

struct SettingsView: View {
    let model: AppModel

    init(model: AppModel) {
        self.model = model
        _permissions = State(initialValue: PermissionsModel(source: model.permissions))
    }

    @Environment(\.dismiss) private var dismiss
    @Environment(\.scenePhase) private var scenePhase
    @State private var permissions: PermissionsModel
    @State private var confirmingSignOut = false
    @State private var query = ""
    @State private var copied = false
    @AppStorage("requireFaceID") private var requireFaceID = false
    @State private var lockProblem: String?
    @State private var addingHost = false

    var body: some View {
        NavigationStack {
            Form {
                let items = SettingsItem.visible(query: query, paired: model.pairing != nil)
                if items.isEmpty {
                    Section { Text("No settings match") }
                }
                #if os(iOS)
                    // Unless searching, everything a permission governs sits on its own page.
                    let grouped = query.trimmingCharacters(in: .whitespaces).isEmpty
                    ForEach(items.filter { !grouped || !SettingsItem.permissionPage.contains($0) || $0 == .notifications }, id: \.self) { item in
                        if grouped, item == .notifications { permissionsLink } else { row(item) }
                    }
                #else
                    ForEach(items, id: \.self) { item in row(item) }
                #endif
            }
            .environment(\.defaultMinListRowHeight, 52)
            .formStyle(.grouped)
            .searchable(text: $query, prompt: "Search settings")
            .onChange(of: permissions.states) { Task { await model.refreshCapabilities() } }
            #if os(iOS)
                .navigationDestination(isPresented: Bindable(model).keysOpen) {
                    KeysView(model: model)
                }
                .navigationTitle("Settings")
                .navigationBarTitleDisplayMode(.inline)
            #endif
            #if os(macOS)
                .navigationTitle("Settings")
            #endif
            .sheet(isPresented: $addingHost) {
                OnboardingView(model: model, addingHost: true)
                #if os(macOS)
                    .frame(minWidth: 420, minHeight: 360)
                #endif
            }
            .task(id: model.pairing?.host) {
                #if os(iOS)
                    await model.keys.load(api: model.api)
                #endif
                await permissions.refresh()
                await model.refreshCapabilities()
            }
            .onChange(of: scenePhase) { _, phase in
                if phase == .active {
                    Task {
                        await permissions.refresh()
                        await model.refreshCapabilities()
                    }
                }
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

    #if os(iOS)
        private var permissionsLink: some View {
            Section {
                NavigationLink {
                    Form {
                        ForEach(SettingsItem.visible(query: "", paired: model.pairing != nil).filter(SettingsItem.permissionPage.contains), id: \.self) { row($0) }
                    }
                    .formStyle(.grouped)
                    .navigationTitle("Permissions")
                    .alert(model.nfcNotice ?? "", isPresented: nfcNoticeShown) {
                        Button("OK") {}
                    }
                } label: {
                    LabeledContent {
                        let count = permissions.needingAttention
                        Text(count == 0 ? "" : "\(count) need\(count == 1 ? "s" : "") attention")
                    } label: {
                        Label("Permissions", systemImage: "hand.raised")
                    }
                }
            }
        }
    #endif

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
                PermissionRow(name: .notifications, model: permissions)
                PermissionRow(name: .timeSensitive, model: permissions)
            }
        case .permissions:
            Section {
                ForEach(PermissionName.listed.filter(\.isOnThisPlatform), id: \.self) { PermissionRow(name: $0, model: permissions) }
            } header: {
                Text("Permissions")
            } footer: {
                Text("Hobs use these through Hobwork. Allow asks right here. A permission you turned off can only be turned back on in the Settings app.")
            }
        case .alarms:
            #if os(iOS)
                AlarmsSection(model: model, permissions: permissions)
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
                    Toggle("Require Face ID", isOn: Binding(
                        get: { requireFaceID },
                        set: { on in
                            let result = LockRules.turned(on: on, canUnlock: LockRules.canUnlock())
                            requireFaceID = result.enabled
                            lockProblem = result.problem
                        }
                    ))
                    .lightTap(onChangeOf: requireFaceID)
                } footer: {
                    Text(lockProblem ?? "Widgets, Siri and notification buttons still work without it.")
                }
            #endif
        case .hobPermissions:
            Section {
                NavigationLink {
                    HobPermissionsView(router: model.web.bridge.router)
                } label: {
                    Label("Hob Permissions", systemImage: "checklist")
                }
            } footer: {
                Text("Hobs ask before they use the camera, read your clipboard, write NFC tags or set alarms and timers.")
            }
        case .connection:
            if let pairing = model.pairing {
                Section {
                    ForEach(model.hosts, id: \.self) { host in
                        hostRow(host, selected: host == pairing.host)
                    }
                    Button("Add Host", systemImage: "plus") { addingHost = true }
                } header: {
                    Text("Host")
                } footer: {
                    if model.hosts.count > 1 {
                        Text("Notifications, widgets and hob apps use the selected host.")
                    }
                }
                Section("Connection") {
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
        case .whatsNew, .licenses, .exportData, .version:
            let about = SettingsItem.visible(query: query, paired: model.pairing != nil).filter(SettingsItem.about.contains)
            if item == about.first {
                Section("About") {
                    ForEach(about, id: \.self) { aboutRow($0) }
                }
            }
        case .signOut:
            signOutSection
        }
    }

    private func hostRow(_ host: URL, selected: Bool) -> some View {
        Button {
            Task { await model.switchHost(to: host) }
        } label: {
            HStack {
                Text(HostURL.name(host))
                    .foregroundStyle(Color.primary)
                    .frame(maxWidth: .infinity, alignment: .leading)
                Image(systemName: "checkmark")
                    .fontWeight(.semibold)
                    .opacity(selected ? 1 : 0)
                    .accessibilityHidden(true)
            }
            .contentShape(Rectangle())
        }
        .accessibilityAddTraits(selected ? .isSelected : [])
        .lightTap(onChangeOf: selected)
    }

    @ViewBuilder private func aboutRow(_ item: SettingsItem) -> some View {
        switch item {
        case .whatsNew:
            NavigationLink { WhatsNewView() } label: { Label("What's New", systemImage: "sparkles") }
        case .licenses:
            NavigationLink { LicensesView() } label: { Label("Licenses", systemImage: "doc.text") }
        case .exportData:
            ExportDataRow(model: model)
        default:
            Button {
                SettingsView.copy(AppModel.appVersion)
                copied = true
                Task {
                    try? await Task.sleep(for: .seconds(2))
                    copied = false
                }
            } label: {
                LabeledContent("Version", value: copied ? "Copied" : AppModel.appVersion)
            }
            .foregroundStyle(.primary)
            .accessibilityHint("Copies the version and build number")
        }
    }

    private var signOutSection: some View {
        Section {
            // On the button, so the iPad popover points at it inside the sheet.
            Button(SignOutQuestion.action, role: .destructive) { confirmingSignOut = true }
                .lightTap(onAsking: confirmingSignOut)
                .confirmationDialog(SignOutQuestion.title, isPresented: $confirmingSignOut, titleVisibility: .visible) {
                    Button(SignOutQuestion.action, role: .destructive) {
                        Task {
                            dismiss()
                            await model.signOut()
                        }
                    }
                }
        } footer: {
            if let host = model.pairing?.host, model.hosts.count > 1 {
                Text("Removes this device from \(HostURL.name(host)). Your other hosts stay.")
            } else {
                Text(SignOutQuestion.consequence)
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
}

#if os(iOS)
private struct AlarmsSection: View {
    let model: AppModel
    let permissions: PermissionsModel

    var body: some View {
        Section {
            if model.capabilities.alarms {
                NavigationLink {
                    AlarmsView(model: model)
                } label: {
                    LabeledContent("Alarms and timers", value: "Allowed")
                }
            } else {
                PermissionRow(name: .alarms, model: permissions)
            }
        } footer: {
            Text("Hobs can set alarms and timers that ring on this \(DeviceModel.name), even in silent mode and Focus. A hob's page asks before it sets its first one.")
        }
    }
}

#endif

private struct FocusSection: View {
    let model: AppModel

    @State private var labels = FocusLabels()

    var body: some View {
        Section {
            LabeledContent("Focus filter", value: labels.setUp ? "Added" : "None")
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
                // One full-height row per choice: a segmented control is too short to tap well.
                .pickerStyle(.inline)
                .labelsHidden()
            #endif
        } header: {
            Text("Appearance")
        } footer: {
            Text("Dark is the default. Match phone follows your \(DeviceModel.name)'s Light and Dark setting.")
        }
    }
}
