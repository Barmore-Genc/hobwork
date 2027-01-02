import AlarmKit
import SwiftUI

/// Shared with the widget extension, whose Live Activity shows a timer's countdown.
struct HobworkAlarmMetadata: AlarmMetadata {
    var title: String
    var subtitle: String?
    /// The repeat button's text, such as "+2 h".
    var repeatTitle: String?
}

/// What happened to a ringing alarm, as hobs get it.
enum AlarmEventKind: String, Sendable {
    case fired, stopped, repeated
}

/// Lets the alarm intents, which the widget extension also builds, report to the app.
@MainActor
enum AlarmEventHook {
    /// A timer or alarm canceled on its card, set by the app like `report`.
    static var canceled: ((UUID) -> Void)?
    static var report: ((AlarmEventKind, UUID) async -> Void)?
}

extension Color {
    /// `#RRGGBB`, or nil.
    init?(hex: String?) {
        guard let hex, hex.count == 7, hex.first == "#", let value = UInt32(hex.dropFirst(), radix: 16) else { return nil }
        self.init(
            red: Double((value >> 16) & 0xFF) / 255,
            green: Double((value >> 8) & 0xFF) / 255,
            blue: Double(value & 0xFF) / 255
        )
    }
}

/// The range a countdown card counts down. The card can be drawn just after the end, and a
/// range that starts after it stops the widget extension.
func alarmCountdownRange(to end: Date, now: Date = Date()) -> ClosedRange<Date> {
    min(now, end) ... end
}
