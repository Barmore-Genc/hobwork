import UserNotifications

/// The sounds a hob can pick for an alert: the system's, none, or one of the files in
/// `apple/Sounds`. A push names the file itself (`chime.wav`); the socket names the sound.
enum AlertSound {
    static let names = ["chime", "bell", "pulse"]

    static func fileName(_ name: String) -> String? {
        names.contains(name) ? "\(name).wav" : nil
    }

    /// Nil for `none`. A name this build does not have plays the system sound.
    static func sound(_ name: String?) -> UNNotificationSound? {
        if name == "none" { return nil }
        guard let file = name.flatMap(fileName) else { return .default }
        return UNNotificationSound(named: UNNotificationSoundName(file))
    }
}
