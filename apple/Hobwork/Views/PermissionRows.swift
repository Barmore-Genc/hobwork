import SwiftUI

/// The states the Settings rows show, kept fresh by reading the system again whenever the
/// screen appears or the app comes back from the Settings app.
@MainActor
@Observable
final class PermissionsModel {
    private(set) var states: [PermissionName: PermissionState] = [:]
    @ObservationIgnored private let source: any PermissionSource

    init(source: any PermissionSource) {
        self.source = source
    }

    func refresh() async {
        let latest = await source.all()
        if latest != states { states = latest }
    }

    func allow(_ name: PermissionName) async {
        _ = await source.request(name)
        await refresh()
    }

    func openSettings() {
        source.openSettings()
    }

    /// Rows on the Permissions page that still have a button to press.
    var needingAttention: Int {
        ([.notifications, .timeSensitive, .alarms] + PermissionName.listed)
            .filter(\.isOnThisPlatform)
            .filter { name in
                guard let state = states[name] else { return false }
                let action = PermissionRowContent.make(name, state).action
                return action == .allow || action == .openSettings
            }
            .count
    }
}

extension PermissionName {
    /// Macs have no NFC, Live Activities, alarms or background refresh.
    var isOnThisPlatform: Bool {
        #if os(iOS)
            true
        #else
            switch self {
            case .nfc, .liveActivities, .backgroundRefresh, .alarms: false
            default: true
            }
        #endif
    }

    /// Rows that sit in Settings under their own heading rather than in the Permissions list.
    static let listed: [PermissionName] = [.camera, .microphone, .location, .faceID, .liveActivities, .backgroundRefresh]
}

/// One permission: its name, its real state, and the one button that fixes it.
struct PermissionRow: View {
    let name: PermissionName
    let model: PermissionsModel

    var body: some View {
        if let state = model.states[name] {
            let content = PermissionRowContent.make(name, state)
            VStack(alignment: .leading, spacing: 8) {
                LabeledContent {
                    HStack(spacing: 6) {
                        if content.action == .done {
                            Image(systemName: "checkmark.circle.fill").foregroundStyle(.green).accessibilityHidden(true)
                        }
                        Text(content.status).multilineTextAlignment(.trailing)
                    }
                } label: {
                    Label(name.title, systemImage: name.symbol)
                }
                switch content.action {
                case .allow:
                    fix("Allow") { Task { await model.allow(name) } }
                        .accessibilityLabel("Allow \(name.title)")
                case .openSettings:
                    fix(PermissionRowContent.openSettingsTitle) { model.openSettings() }
                        .accessibilityLabel("\(PermissionRowContent.openSettingsTitle) for \(name.title)")
                case .done, nil:
                    EmptyView()
                }
            }
            .accessibilityElement(children: .contain)
        }
    }

    /// The row's one button: full width, a real button and at least 44 points high.
    private func fix(_ title: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Text(title).frame(maxWidth: .infinity, minHeight: 30)
        }
        .buttonStyle(.bordered)
        .controlSize(.large)
    }
}
