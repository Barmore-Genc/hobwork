import AVFoundation
import CoreLocation
import Foundation
import LocalAuthentication
import Photos
import UserNotifications
#if os(iOS)
    import ActivityKit
    import AlarmKit
    import CoreNFC
    import UIKit
#else
    import AppKit
#endif

/// Reads each permission from the system and shows the system question where there is one.
@MainActor
final class SystemPermissions: PermissionSource {
    private let center: UNUserNotificationCenter
    private let bundle: Bundle
    private var locationAsker: LocationAsker?

    init(center: UNUserNotificationCenter = .current(), bundle: Bundle = .main) {
        self.center = center
        self.bundle = bundle
    }

    private func hasPurpose(_ key: String) -> Bool {
        bundle.object(forInfoDictionaryKey: key) != nil
    }

    func state(_ name: PermissionName) async -> PermissionState {
        switch name {
        case .notifications:
            return PermissionMapping.notifications(await center.notificationSettings().authorizationStatus)
        case .timeSensitive:
            let settings = await center.notificationSettings()
            return PermissionMapping.timeSensitive(settings.timeSensitiveSetting, authorization: settings.authorizationStatus)
        case .camera:
            guard AVCaptureDevice.default(for: .video) != nil else { return .unavailable }
            return PermissionMapping.capture(AVCaptureDevice.authorizationStatus(for: .video), hasPurpose: hasPurpose("NSCameraUsageDescription"))
        case .microphone:
            return PermissionMapping.capture(AVCaptureDevice.authorizationStatus(for: .audio), hasPurpose: hasPurpose("NSMicrophoneUsageDescription"))
        case .photos:
            return PermissionMapping.photos(PHPhotoLibrary.authorizationStatus(for: .readWrite), hasPurpose: hasPurpose("NSPhotoLibraryUsageDescription"))
        case .location:
            return PermissionMapping.location(CLLocationManager().authorizationStatus, hasPurpose: hasPurpose("NSLocationWhenInUseUsageDescription"))
        case .faceID:
            return Self.biometrics()
        case .nfc, .liveActivities, .backgroundRefresh, .alarms:
            return platformState(name)
        }
    }

    func request(_ name: PermissionName) async -> PermissionState {
        guard await state(name) == .notAsked else { return await state(name) }
        switch name {
        case .notifications, .timeSensitive:
            _ = try? await center.requestAuthorization(options: [.alert, .sound, .badge])
            #if os(iOS)
                UIApplication.shared.registerForRemoteNotifications()
            #else
                NSApplication.shared.registerForRemoteNotifications()
            #endif
        case .camera:
            _ = await AVCaptureDevice.requestAccess(for: .video)
        case .microphone:
            _ = await AVCaptureDevice.requestAccess(for: .audio)
        case .photos:
            _ = await PHPhotoLibrary.requestAuthorization(for: .readWrite)
        case .location:
            let asker = LocationAsker()
            locationAsker = asker
            await asker.ask()
            locationAsker = nil
        case .faceID:
            _ = try? await LAContext().evaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, localizedReason: "Allow Hobwork to use Face ID")
        case .alarms:
            await requestAlarms()
        case .nfc, .liveActivities, .backgroundRefresh:
            break
        }
        return await state(name)
    }

    func openSettings() {
        #if os(iOS)
            if let url = URL(string: UIApplication.openSettingsURLString) { UIApplication.shared.open(url) }
        #else
            if let url = URL(string: "x-apple.systempreferences:com.apple.Notifications-Settings.extension?id=dev.bgenc.hobwork") { NSWorkspace.shared.open(url) }
        #endif
    }

    private static func biometrics() -> PermissionState {
        let context = LAContext()
        var error: NSError?
        if context.canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, error: &error) { return .allowed }
        // Hobwork turned off for Face ID in Settings reads as unavailable with a type present.
        if context.biometryType != .none, error?.code == LAError.biometryNotAvailable.rawValue { return .denied }
        return .unavailable
    }

    #if os(iOS)
        private func platformState(_ name: PermissionName) -> PermissionState {
            switch name {
            case .nfc: NFCNDEFReaderSession.readingAvailable ? .allowed : .unavailable
            case .liveActivities: PermissionMapping.yesNo(ActivityAuthorizationInfo().areActivitiesEnabled)
            case .backgroundRefresh:
                switch UIApplication.shared.backgroundRefreshStatus {
                case .available: .allowed
                case .denied: .denied
                default: .unavailable
                }
            case .alarms:
                switch AlarmManager.shared.authorizationState {
                case .authorized: .allowed
                case .denied: .denied
                case .notDetermined: .notAsked
                @unknown default: .unavailable
                }
            default: .unavailable
            }
        }

        private func requestAlarms() async {
            _ = try? await AlarmManager.shared.requestAuthorization()
        }
    #else
        private func platformState(_ name: PermissionName) -> PermissionState { .unavailable }
        private func requestAlarms() async {}
    #endif
}

/// Asks for location while the app is in use and waits for the answer.
@MainActor
private final class LocationAsker: NSObject, CLLocationManagerDelegate {
    private let manager = CLLocationManager()
    private var continuation: CheckedContinuation<Void, Never>?

    func ask() async {
        manager.delegate = self
        await withCheckedContinuation { continuation in
            self.continuation = continuation
            manager.requestWhenInUseAuthorization()
        }
    }

    nonisolated func locationManagerDidChangeAuthorization(_ manager: CLLocationManager) {
        let status = manager.authorizationStatus
        Task { @MainActor in
            if status != .notDetermined {
                continuation?.resume()
                continuation = nil
            }
        }
    }
}
