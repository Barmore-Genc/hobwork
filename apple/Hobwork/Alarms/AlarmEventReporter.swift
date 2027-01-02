import Foundation

/// Tells hobs when their alarms ring, are stopped or repeated. AlarmKit's updates only ever
/// report a ring: iOS can end an alert with nobody tapping anything, so an alarm that stops
/// alerting says nothing. Stop and repeat come from the buttons that did them: the alert's and
/// the Live Activity's intents, which iOS runs in the app even when it was not running, and
/// the alarms screen. Each ring is reported once, `fired` before `stopped` or `repeated`.
@MainActor
final class AlarmEventReporter {
    /// What was last seen per alarm ID: an `AlarmState` raw value, `rang:<time>` once a ring is
    /// over with no button heard from yet, or `answered:<kind>:<time>` once Stop or repeat was
    /// reported for it.
    private static let answered = "answered:"
    private static let rang = "rang:"
    /// How long after a ring or a button the same one can still be heard of again.
    static let duplicateWindow: TimeInterval = 15

    struct Report: Equatable {
        var kind: AlarmEventKind
        var hob: String
        var data: JSONValue
    }

    private let records: SharedFile<[AlarmRecord]>
    private let states: SharedFile<[String: String]>
    private let deliver: (Report) async -> Void
    private let shared: SharedFile<[AlarmRecord]>?
    private let now: () -> Date

    init(
        records: SharedFile<[AlarmRecord]> = AlarmsCapability.recordsFile,
        states: SharedFile<[String: String]> = AlarmsCapability.statesFile,
        shared: SharedFile<[AlarmRecord]>? = AlarmsCapability.sharedFile,
        now: @escaping () -> Date = { Date() },
        deliver: @escaping (Report) async -> Void
    ) {
        self.records = records
        self.states = states
        self.shared = shared
        self.deliver = deliver
        self.now = now
    }

    /// AlarmKit's current alarms.
    func observe(_ alarms: [ScheduledAlarm]) async {
        var rings: [UUID] = []
        let time = Int(now().timeIntervalSince1970)
        states.update { states in
            let current = Dictionary(alarms.map { ($0.id.uuidString.lowercased(), $0.state) }) { first, _ in first }
            for id in Set(states.keys).union(current.keys) {
                let previous = states[id]
                let now = current[id]
                guard let uuid = UUID(uuidString: id) else { continue }
                if now == .alerting {
                    if previous != AlarmState.alerting.rawValue { rings.append(uuid) }
                } else if previous == AlarmState.alerting.rawValue {
                    // A button's intent can still follow; it must not report the ring again.
                    states[id] = Self.rang + String(time)
                    continue
                } else if previous?.hasPrefix(Self.answered) == true || previous?.hasPrefix(Self.rang) == true {
                    // Kept until the next ring, so a late intent for this one is not reported again.
                    continue
                }
                states[id] = now?.rawValue
            }
        }
        for id in rings { await report(.fired, id) }
    }

    /// Someone tapped Stop or the repeat button.
    func answered(_ kind: AlarmEventKind, id: UUID) async {
        let key = id.uuidString.lowercased()
        var reports: [AlarmEventKind] = []
        let time = now().timeIntervalSince1970
        // The app can have been closed since, so what was heard long ago is another ring's.
        func recent(_ text: Substring) -> Bool {
            Double(text).map { abs(time - $0) <= Self.duplicateWindow } ?? false
        }
        states.update { states in
            let previous = states[key] ?? ""
            let heard = Self.answered + kind.rawValue + ":"
            if previous.hasPrefix(heard), recent(previous.dropFirst(heard.count)) { return }
            let ringing = previous == AlarmState.alerting.rawValue
                || previous.hasPrefix(Self.rang) && recent(previous.dropFirst(Self.rang.count))
            reports = ringing ? [kind] : [.fired, kind]
            states[key] = heard + String(Int(time))
        }
        for report in reports { await self.report(report, id) }
    }

    private func report(_ kind: AlarmEventKind, _ id: UUID) async {
        // The shared file holds an alarm this app set before it had its own file.
        guard let record = records.read().first(where: { $0.uuid == id }) ?? shared?.read().first(where: { $0.uuid == id }),
              let hob = record.hob
        else { return }
        var data: [String: JSONValue] = ["id": .string(record.id.lowercased()), "title": .string(record.title)]
        if kind == .repeated, let seconds = record.repeatSeconds { data["seconds"] = .number(Double(seconds)) }
        await deliver(Report(kind: kind, hob: hob, data: .object(data)))
    }
}
