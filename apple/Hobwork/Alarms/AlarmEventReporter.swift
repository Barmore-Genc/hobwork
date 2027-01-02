import Foundation

/// Tells hobs when their alarms ring, are stopped or repeated. AlarmKit's updates only ever
/// report a ring: iOS can end an alert with nobody tapping anything, so an alarm that stops
/// alerting says nothing. Stop and repeat come from the buttons that did them: the alert's and
/// the Live Activity's intents, which iOS runs in the app even when it was not running, and
/// the alarms screen. Each ring is reported once, `fired` before `stopped` or `repeated`.
@MainActor
final class AlarmEventReporter {
    /// What was last seen per alarm ID: an `AlarmState` raw value, `rang` once a ring is over
    /// with no button heard from yet, or `answered` once Stop or repeat was reported for it.
    nonisolated static let statesFile = SharedFile<[String: String]>(name: PushSpace.name("alarm-states.json"), empty: [:])
    private static let answered = "answered"
    private static let rang = "rang"

    struct Report: Equatable {
        var kind: AlarmEventKind
        var hob: String
        var data: JSONValue
    }

    private let records: SharedFile<[AlarmRecord]>
    private let states: SharedFile<[String: String]>
    private let deliver: (Report) async -> Void
    private let shared: SharedFile<[AlarmRecord]>?

    init(
        records: SharedFile<[AlarmRecord]> = AlarmsCapability.recordsFile,
        states: SharedFile<[String: String]> = AlarmEventReporter.statesFile,
        shared: SharedFile<[AlarmRecord]>? = AlarmsCapability.sharedFile,
        deliver: @escaping (Report) async -> Void
    ) {
        self.records = records
        self.states = states
        self.shared = shared
        self.deliver = deliver
    }

    /// AlarmKit's current alarms.
    func observe(_ alarms: [ScheduledAlarm]) async {
        var rings: [UUID] = []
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
                    states[id] = Self.rang
                    continue
                } else if previous == Self.answered || previous == Self.rang {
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
        states.update { states in
            switch states[key] {
            case Self.answered?: return
            case AlarmState.alerting.rawValue?, Self.rang?: reports = [kind]
            default: reports = [.fired, kind]
            }
            states[key] = Self.answered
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
