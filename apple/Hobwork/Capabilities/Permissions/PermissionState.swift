import AVFoundation
import CoreLocation
import Photos
import UserNotifications

/// What the system lets Hobwork do, by the names hob pages and the Settings rows share.
enum PermissionName: String, CaseIterable, Sendable {
    case notifications, timeSensitive, camera, photos, microphone, faceID, location
    case nfc, liveActivities, backgroundRefresh, alarms

    /// Whether Hobwork can show the system question for this one. The others only report.
    var canAsk: Bool {
        switch self {
        case .nfc, .liveActivities, .backgroundRefresh: false
        default: true
        }
    }

    var title: String {
        switch self {
        case .notifications: "Notifications"
        case .timeSensitive: "Time-sensitive notifications"
        case .camera: "Camera"
        case .photos: "Photos"
        case .microphone: "Microphone"
        case .faceID: "Face ID"
        case .location: "Location"
        case .nfc: "NFC"
        case .liveActivities: "Live Activities"
        case .backgroundRefresh: "Background refresh"
        case .alarms: "Alarms and timers"
        }
    }

    var symbol: String {
        switch self {
        case .notifications: "bell"
        case .timeSensitive: "bell.badge"
        case .camera: "camera"
        case .photos: "photo"
        case .microphone: "mic"
        case .faceID: "faceid"
        case .location: "location"
        case .nfc: "wave.3.right"
        case .liveActivities: "platter.filled.top.iphone"
        case .backgroundRefresh: "arrow.triangle.2.circlepath"
        case .alarms: "alarm"
        }
    }

    /// Switches in the Settings app that the person turns on there, so "Off in Settings" is the honest word.
    var isSwitchInSettings: Bool {
        switch self {
        case .timeSensitive, .liveActivities, .backgroundRefresh: true
        default: false
        }
    }
}

enum PermissionState: String, Sendable, Equatable {
    case allowed, denied, notAsked, unavailable
}

/// What a Settings row shows for one permission and its state.
struct PermissionRowContent: Equatable {
    enum Action: Equatable {
        /// Asks right there.
        case allow
        case openSettings
        /// Already on: a plain mark, no button.
        case done
    }

    var status: String
    var action: Action?

    static func make(_ name: PermissionName, _ state: PermissionState) -> PermissionRowContent {
        switch state {
        case .allowed: PermissionRowContent(status: "Allowed", action: .done)
        case .denied:
            PermissionRowContent(status: name.isSwitchInSettings ? "Off in Settings" : "Not allowed", action: .openSettings)
        case .notAsked:
            PermissionRowContent(status: "Not asked yet", action: name.canAsk || name == .timeSensitive ? .allow : nil)
        case .unavailable: PermissionRowContent(status: "Not available", action: nil)
        }
    }

    static let openSettingsTitle: String = {
        #if os(iOS)
            "Open iPhone Settings"
        #else
            "Open System Settings"
        #endif
    }()
}

/// The system's answers mapped to ours. `hasPurpose` is whether Info.plist explains why the app
/// would ask: without it the system would end the app on asking, so a never-asked one is unavailable.
enum PermissionMapping {
    static func notifications(_ status: UNAuthorizationStatus) -> PermissionState {
        switch status {
        case .authorized, .provisional, .ephemeral: .allowed
        case .denied: .denied
        case .notDetermined: .notAsked
        @unknown default: .unavailable
        }
    }

    static func timeSensitive(_ setting: UNNotificationSetting, authorization: UNAuthorizationStatus) -> PermissionState {
        if notifications(authorization) == .notAsked { return .notAsked }
        switch setting {
        case .enabled: return .allowed
        case .disabled: return .denied
        case .notSupported: return .unavailable
        @unknown default: return .unavailable
        }
    }

    static func capture(_ status: AVAuthorizationStatus, hasPurpose: Bool = true) -> PermissionState {
        switch status {
        case .authorized: .allowed
        case .denied: .denied
        case .restricted: .unavailable
        case .notDetermined: hasPurpose ? .notAsked : .unavailable
        @unknown default: .unavailable
        }
    }

    static func photos(_ status: PHAuthorizationStatus, hasPurpose: Bool = true) -> PermissionState {
        switch status {
        case .authorized, .limited: .allowed
        case .denied: .denied
        case .restricted: .unavailable
        case .notDetermined: hasPurpose ? .notAsked : .unavailable
        @unknown default: .unavailable
        }
    }

    static func location(_ status: CLAuthorizationStatus, hasPurpose: Bool = true) -> PermissionState {
        switch status {
        case .authorizedAlways, .authorizedWhenInUse: .allowed
        case .denied: .denied
        case .restricted: .unavailable
        case .notDetermined: hasPurpose ? .notAsked : .unavailable
        @unknown default: .unavailable
        }
    }

    static func yesNo(_ on: Bool) -> PermissionState { on ? .allowed : .denied }
}

/// Where the states come from, so tests and Demo mode can answer without asking the system.
@MainActor
protocol PermissionSource: AnyObject {
    func state(_ name: PermissionName) async -> PermissionState
    /// Shows the system question when the state is `notAsked` and returns the state after.
    func request(_ name: PermissionName) async -> PermissionState
    func openSettings()
}

extension PermissionSource {
    func all() async -> [PermissionName: PermissionState] {
        var result: [PermissionName: PermissionState] = [:]
        for name in PermissionName.allCases { result[name] = await state(name) }
        return result
    }
}
