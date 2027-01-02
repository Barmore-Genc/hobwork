import Foundation

/// An alarm or timer Hobwork made. AlarmKit does not return titles, so they are kept here.
struct AlarmRecord: Codable, Equatable, Sendable {
    /// As the handler sent it, or a new lowercase UUID.
    var id: String
    var title: String
    var at: Date?
    var time: TimeOfDay?
    var days: [Weekday]?
    var seconds: Int?
    var subtitle: String?
    /// `#RRGGBB`.
    var tint: String?
    /// The ringing timer's second button: a new countdown of this many seconds.
    var repeatSeconds: Int?
    var repeatTitle: String?
    /// The hob that set it, which gets its events.
    var hob: String?
    /// The app that set it (`AlarmsCapability.appID`), nil in records from before each app
    /// kept its own.
    var app: String?
    /// When it was set, to tell whether another app's timer is still running.
    var setAt: Date?

    init(
        id: String, title: String, at: Date? = nil, time: TimeOfDay? = nil, days: [Weekday]? = nil, seconds: Int? = nil,
        subtitle: String? = nil, tint: String? = nil, repeatSeconds: Int? = nil, repeatTitle: String? = nil, hob: String? = nil
    ) {
        self.id = id
        self.title = title
        self.at = at
        self.time = time
        self.days = days
        self.seconds = seconds
        self.subtitle = subtitle
        self.tint = tint
        self.repeatSeconds = repeatSeconds
        self.repeatTitle = repeatTitle
        self.hob = hob
    }

    var uuid: UUID? { UUID(uuidString: id) }

    /// The repeat button's text: the hob's, or the interval such as "+2 h" or "+15 min".
    var repeatLabel: String? {
        guard let repeatSeconds else { return nil }
        return repeatTitle ?? Self.interval(repeatSeconds)
    }

    static func interval(_ seconds: Int) -> String {
        let hours = seconds / 3600, minutes = seconds % 3600 / 60, rest = seconds % 60
        if seconds < 60 { return "+\(seconds) s" }
        if hours == 0 { return rest == 0 ? "+\(minutes) min" : "+\(minutes) min \(rest) s" }
        return minutes == 0 ? "+\(hours) h" : "+\(hours) h \(minutes) min"
    }

    func json(state: AlarmState, endsAt: Date? = nil) -> JSONValue {
        var object: [String: JSONValue] = ["id": .string(id), "title": .string(title), "state": .string(state.rawValue)]
        if let at { object["at"] = .string(ISODate.format(at)) }
        if let time { object["time"] = .string(time.text) }
        if let days { object["days"] = .array(days.map { .string($0.rawValue) }) }
        if let seconds { object["seconds"] = .number(Double(seconds)) }
        if let subtitle { object["subtitle"] = .string(subtitle) }
        if let tint { object["tint"] = .string(tint) }
        if let repeatSeconds {
            var button: [String: JSONValue] = ["seconds": .number(Double(repeatSeconds))]
            if let repeatTitle { button["title"] = .string(repeatTitle) }
            object["repeat"] = .object(button)
        }
        if let endsAt, state == .countdown { object["endsAt"] = .string(ISODate.format(endsAt)) }
        return .object(object)
    }
}

enum AlarmState: String, Sendable {
    case scheduled, countdown, paused, alerting
}

/// An alarm AlarmKit has, with when a running timer rings when its Live Activity says so.
struct ScheduledAlarm: Equatable, Sendable {
    var id: UUID
    var state: AlarmState
    var endsAt: Date?
}

enum AlarmSchedulingError: Error, Equatable {
    case notAuthorized
    case limitReached
}

/// AlarmKit, behind a protocol for tests.
@MainActor
protocol AlarmScheduling: AnyObject {
    var isAuthorized: Bool { get }
    func schedule(_ alarm: AlarmRecord) async throws
    func cancel(_ id: UUID)
    func alarms() throws -> [ScheduledAlarm]
}

/// The `alarms` capability.
@MainActor
final class AlarmsCapability: CapabilityHandler {
    nonisolated static let capability = "alarms"
    static let maxTimerSeconds = 24 * 60 * 60
    /// Each app has its own, since each has its own alarms in AlarmKit.
    nonisolated static let recordsFile = SharedFile<[AlarmRecord]>(name: PushSpace.name("alarms.json"), empty: [])
    /// The file every app wrote before: a hob app takes its records out of it once.
    nonisolated static let sharedFile = PushSpace.hob.map { _ in SharedFile<[AlarmRecord]>(name: "alarms.json", empty: []) }
    /// What was last seen per alarm ID, for `AlarmEventReporter`.
    nonisolated static let statesFile = SharedFile<[String: String]>(name: PushSpace.name("alarm-states.json"), empty: [:])
    nonisolated static let appID = PushSpace.hob.map { "hob:\($0)" } ?? "hobwork"

    private let scheduler: any AlarmScheduling
    private let records: SharedFile<[AlarmRecord]>
    private let now: () -> Date
    private let app: String
    private let states: SharedFile<[String: String]>
    /// The records of the other apps for an alarm of `hob`.
    private let others: (_ hob: String?) -> [SharedFile<[AlarmRecord]>]

    init(
        scheduler: any AlarmScheduling,
        records: SharedFile<[AlarmRecord]> = AlarmsCapability.recordsFile,
        now: @escaping () -> Date = { Date() },
        app: String = AlarmsCapability.appID,
        others: @escaping (_ hob: String?) -> [SharedFile<[AlarmRecord]>] = AlarmsCapability.otherFiles,
        states: SharedFile<[String: String]> = AlarmsCapability.statesFile
    ) {
        self.scheduler = scheduler
        self.records = records
        self.now = now
        self.app = app
        self.others = others
        self.states = states
    }

    /// For a hob app, the Hobwork app's file. For the Hobwork app, the alarm's hob app's.
    nonisolated static func otherFiles(hob: String?) -> [SharedFile<[AlarmRecord]>] {
        if let sharedFile { return [sharedFile] }
        guard let hob else { return [] }
        return [SharedFile(name: PushSpace.name("alarms.json", hob: hob), empty: [])]
    }

    /// Copies a hob app's alarms from the file all apps shared. Only those AlarmKit has for
    /// this app. The shared file keeps them: the Hobwork app may have the same alarm.
    func migrate(hob: String, from shared: SharedFile<[AlarmRecord]>) {
        guard let live = try? Set(scheduler.alarms().map(\.id)), !live.isEmpty else { return }
        let mine = shared.read().filter { $0.hob == hob && $0.uuid.map(live.contains) == true }
        guard !mine.isEmpty else { return }
        records.update { records in
            for var record in mine where !records.contains(where: { $0.uuid == record.uuid }) {
                record.app = app
                records.append(record)
            }
        }
    }

    /// Whether AlarmKit has this alarm for this app.
    func isLive(_ id: String) -> Bool {
        UUID(uuidString: id).map(isLive) ?? false
    }

    private func isLive(_ uuid: UUID) -> Bool {
        (try? scheduler.alarms().contains { $0.id == uuid }) ?? false
    }

    /// Marks records from before each app kept its own as this app's, when AlarmKit has the
    /// alarm here, so that other apps see it is set. For the app's launch.
    func claim() {
        guard let live = try? Set(scheduler.alarms().map(\.id)) else { return }
        records.update { claim(&$0, live: live) }
    }

    /// Claims, and drops the records of this app's alarms that no longer exist, so another
    /// app may set them again. For the app coming to the front, never for a launch in the
    /// background: a Stop being reported still needs its record.
    func prune() {
        guard let live = try? Set(scheduler.alarms().map(\.id)) else { return }
        records.update { sweep(&$0, live: live) }
    }

    /// Someone canceled this alarm on its card.
    nonisolated static func forget(_ uuid: UUID, in records: SharedFile<[AlarmRecord]> = AlarmsCapability.recordsFile) {
        records.update { $0.removeAll { $0.uuid == uuid } }
    }

    private func claim(_ records: inout [AlarmRecord], live: Set<UUID>) {
        for index in records.indices where records[index].app == nil && records[index].uuid.map(live.contains) == true {
            records[index].app = app
        }
    }

    /// A record with no app and a hob can be a hob app's from before each app had its own,
    /// which is not this app's to remove.
    private func sweep(_ records: inout [AlarmRecord], live: Set<UUID>) {
        claim(&records, live: live)
        records.removeAll { record in
            guard let uuid = record.uuid else { return true }
            return !live.contains(uuid) && (record.app == app || record.hob == nil)
        }
    }

    /// Whether another app has this alarm of `hob` and it can still ring.
    func isElsewhere(_ id: String, hob: String) -> Bool {
        guard let uuid = UUID(uuidString: id) else { return false }
        return elsewhere(uuid, hob: hob)?.hob == hob
    }

    /// Another app's record of an alarm that can still ring.
    private func elsewhere(_ uuid: UUID, hob: String?) -> AlarmRecord? {
        for file in others(hob) {
            if let record = file.read().first(where: { $0.uuid == uuid && $0.app != nil && $0.app != app }),
               mayStillRing(record)
            {
                return record
            }
        }
        return nil
    }

    private func mayStillRing(_ record: AlarmRecord) -> Bool {
        if let at = record.at { return at > now() }
        guard let setAt = record.setAt else { return true }
        if let seconds = record.seconds { return setAt.addingTimeInterval(TimeInterval(seconds)) > now() }
        return record.days != nil || setAt.addingTimeInterval(24 * 60 * 60) > now()
    }

    /// Whether setting `new` would ask for what the other app's alarm already does.
    private func same(_ new: AlarmRecord, as old: AlarmRecord) -> Bool {
        if let seconds = new.seconds {
            guard let oldSeconds = old.seconds, let setAt = old.setAt else { return false }
            return abs(setAt.addingTimeInterval(TimeInterval(oldSeconds)).timeIntervalSince(now().addingTimeInterval(TimeInterval(seconds)))) <= 60
        }
        return new.at.map { Int($0.timeIntervalSince1970) } == old.at.map { Int($0.timeIntervalSince1970) }
            && new.time == old.time && new.days == old.days
    }

    static let setElsewhere = CallError(
        code: "set_elsewhere", message: "Another app on this device set this alarm. Change it there."
    )

    func handle(method: String, args: JSONValue?) async throws -> JSONValue {
        let call = "alarms.\(method)"
        switch method {
        case "set": return try await schedule(Self.alarm(from: Arguments(args, call: call), now: now()))
        case "timer": return try await schedule(Self.timer(from: Arguments(args, call: call)))
        case "reschedule": return try await reschedule(Arguments(args, call: call))
        case "cancel": return try cancel(Arguments(args, call: call))
        case "list": return try list()
        default: throw CallError.unsupported(Self.capability, method)
        }
    }

    /// The hob's alarms only, for the web bridge.
    func list(hob: String) throws -> JSONValue {
        let all = try list()
        let ids = Set(records.read().filter { $0.hob == hob }.map(\.id))
        return .array((all.arrayValue ?? []).filter { $0["id"]?.stringValue.map(ids.contains) ?? false })
    }

    func record(_ id: String) -> AlarmRecord? {
        guard let uuid = UUID(uuidString: id) else { return nil }
        return records.read().first { $0.uuid == uuid }
    }

    static func alarm(from args: Arguments, now: Date) throws(CallError) -> AlarmRecord {
        let title = try args.nonEmptyString("title")
        let id = try alarmID(args)
        let at = try args.optionalDate("at")
        let time = try args.optionalTime("time")
        let days = try args.optionalDays("days")
        var record: AlarmRecord
        switch (at, time) {
        case let (at?, nil):
            guard days == nil else { throw .badRequest("days only works with time") }
            guard at > now else { throw .badRequest("at is in the past") }
            record = AlarmRecord(id: id, title: title, at: at)
        case let (nil, time?):
            record = AlarmRecord(id: id, title: title, time: time, days: days)
        default:
            throw .badRequest("alarms.set needs exactly one of at (a date-time) or time (HH:MM)")
        }
        try applyLooks(args, to: &record)
        return record
    }

    static func timer(from args: Arguments) throws(CallError) -> AlarmRecord {
        let title = try args.nonEmptyString("title")
        let seconds = try args.int("seconds", in: 1 ... maxTimerSeconds)
        var record = try AlarmRecord(id: alarmID(args), title: title, seconds: seconds)
        try applyLooks(args, to: &record)
        try applyRepeat(args, to: &record, allowNull: false)
        return record
    }

    private static func applyLooks(_ args: Arguments, to record: inout AlarmRecord) throws(CallError) {
        if args.has("subtitle") { record.subtitle = try args.nonEmptyString("subtitle") }
        if args.has("tint") { record.tint = try tint(args.string("tint")) }
        if args.has("hob") { record.hob = try args.string("hob") }
    }

    private static func applyRepeat(_ args: Arguments, to record: inout AlarmRecord, allowNull: Bool) throws(CallError) {
        guard args.has("repeat") else {
            if allowNull, case .null? = args.raw("repeat") {
                record.repeatSeconds = nil
                record.repeatTitle = nil
            }
            return
        }
        let button = try Arguments(args.raw("repeat"), call: "repeat")
        record.repeatSeconds = try button.int("seconds", in: 1 ... maxTimerSeconds)
        record.repeatTitle = button.has("title") ? try button.nonEmptyString("title", maxLength: 20) : nil
    }

    static func tint(_ text: String) throws(CallError) -> String {
        let hex = text.uppercased()
        guard hex.count == 7, hex.first == "#", hex.dropFirst().allSatisfy({ $0.isHexDigit }) else {
            throw .badRequest("tint must be a color like #FF9500")
        }
        return hex
    }

    private static func alarmID(_ args: Arguments) throws(CallError) -> String {
        guard let id = try args.optionalString("id") else { return UUID().uuidString.lowercased() }
        guard UUID(uuidString: id) != nil else { throw .badRequest("id must be a UUID") }
        return id
    }

    private func requireAuthorization() throws(CallError) {
        guard scheduler.isAuthorized else {
            throw .notAuthorized("Alarms are not allowed for \(AppName.current) on this device. Allow them in the Settings app.")
        }
    }

    private func schedule(_ alarm: AlarmRecord) async throws -> JSONValue {
        try requireAuthorization()
        guard let uuid = alarm.uuid else { throw CallError.badRequest("id must be a UUID") }
        var alarm = alarm
        alarm.app = app
        alarm.setAt = now()
        // A second copy in this app would ring twice.
        if !records.read().contains(where: { $0.uuid == uuid }), !isLive(uuid), let other = elsewhere(uuid, hob: alarm.hob) {
            guard same(alarm, as: other) else { throw Self.setElsewhere }
            return .object(["id": .string(alarm.id)])
        }
        // Scheduling a known ID again replaces that alarm.
        scheduler.cancel(uuid)
        do {
            try await scheduler.schedule(alarm)
        } catch AlarmSchedulingError.limitReached {
            throw CallError(code: "limit_reached", message: "This device has as many alarms from \(AppName.current) as iOS allows")
        } catch AlarmSchedulingError.notAuthorized {
            throw CallError.notAuthorized("Alarms are not allowed for \(AppName.current) on this device. Allow them in the Settings app.")
        }
        // A new ring under this ID: what was heard about the last one says nothing about it.
        states.update { $0[uuid.uuidString.lowercased()] = nil }
        let stored = alarm
        records.update { records in
            records.removeAll { $0.uuid == uuid }
            records.append(stored)
        }
        return .object(["id": .string(alarm.id)])
    }

    /// A timer again under its ID: the new time, or what was left, with the changed button and text.
    private func reschedule(_ args: Arguments) async throws -> JSONValue {
        try requireAuthorization()
        let id = try args.string("id")
        let live = try scheduler.alarms().first { $0.id == UUID(uuidString: id) }
        guard var record = record(id), record.seconds != nil, let live else {
            throw CallError(code: "unknown_alarm", message: "This device has no timer with this ID. It may have been stopped.")
        }
        if args.has("title") { record.title = try args.nonEmptyString("title") }
        try Self.applyLooks(args, to: &record)
        try Self.applyRepeat(args, to: &record, allowNull: true)
        if let seconds = try args.optionalInt("seconds", in: 1 ... Self.maxTimerSeconds) {
            record.seconds = seconds
        } else if live.state == .paused {
            // AlarmKit does not say what a paused timer has left, so setting it again would
            // start it over at its full length.
            throw CallError(code: "paused", message: "This timer is paused. Resume it to change it.")
        } else if let endsAt = live.endsAt {
            record.seconds = max(1, Int(endsAt.timeIntervalSince(now()).rounded()))
        }
        return try await schedule(record)
    }

    private func cancel(_ args: Arguments) throws -> JSONValue {
        let id = try args.string("id")
        if let uuid = UUID(uuidString: id) {
            if !isLive(uuid), !records.read().contains(where: { $0.uuid == uuid }), elsewhere(uuid, hob: try args.optionalString("hob")) != nil {
                throw Self.setElsewhere
            }
            scheduler.cancel(uuid)
            records.update { $0.removeAll { $0.uuid == uuid } }
        }
        return .object([:])
    }

    private func list() throws -> JSONValue {
        try requireAuthorization()
        let alarms = try scheduler.alarms()
        let live = Set(alarms.map(\.id))
        let records = records.update { records in
            sweep(&records, live: live)
            return records
        }
        return .array(alarms.map { alarm in
            let record = records.first { $0.uuid == alarm.id }
                ?? AlarmRecord(id: alarm.id.uuidString.lowercased(), title: "")
            return record.json(state: alarm.state, endsAt: alarm.endsAt)
        })
    }
}
