import Foundation

/// What fits in the narrow Dynamic Island, about a 28 pt circle.
enum HobIslandShape: Equatable {
    case short(String)
    case ring
    case icon

    init(value: String?, progress: Double?, start: Date?, end: Date?, stillRunning: Bool? = nil) {
        if let value, value.count <= 4 {
            self = .short(value)
        } else if Self.hasProgress(progress: progress, start: start, end: end, stillRunning: stillRunning) {
            self = .ring
        } else {
            self = .icon
        }
    }

    /// Past its end time but still running, there is no true progress to show.
    static func hasProgress(progress: Double?, start: Date?, end: Date?, stillRunning: Bool? = nil) -> Bool {
        if stillRunning == true { return false }
        if progress != nil { return true }
        guard let start, let end else { return false }
        return start < end
    }
}
