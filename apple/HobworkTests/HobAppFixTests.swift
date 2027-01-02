import Foundation
import Testing
#if os(iOS)
    import UIKit
#endif
@testable import Hobwork

@MainActor
struct EventOutboxTests {
    final class Host {
        var online = false
        var refusal: HostError?
        var got: [String] = []
    }

    let host = Host()
    let queue = MemoryEventQueue()
    let event = { (name: String) in DeviceEvent(capability: "alarms", name: name, data: .null) }

    func outbox() -> EventOutbox {
        EventOutbox(queue: queue, deliver: { [host] event in
            if let refusal = host.refusal, event.name == "fired" { throw refusal }
            guard host.online else { throw URLError(.notConnectedToInternet) }
            host.got.append(event.name)
        }, unauthorized: {})
    }

    @Test func keepsWhatWasPressedOfflineAndSendsItInOrderLater() async {
        let outbox = outbox()
        await outbox.send(event("fired"))
        await outbox.send(event("stopped"))
        #expect(host.got.isEmpty)
        #expect(queue.events.count == 2)
        host.online = true
        await outbox.flush()
        #expect(host.got == ["fired", "stopped"])
        #expect(queue.events.isEmpty)
        await outbox.flush()
        #expect(host.got.count == 2)
    }

    @Test func oneTheHostRefusesDoesNotHoldBackTheRest() async {
        host.online = true
        host.refusal = .failed(status: 400, message: nil)
        let outbox = outbox()
        await outbox.send(event("fired"))
        await outbox.send(event("stopped"))
        #expect(host.got == ["stopped"])
        #expect(queue.events.isEmpty)
    }

    @Test func signingOutDropsWhatWaits() async {
        let outbox = outbox()
        await outbox.send(event("fired"))
        outbox.clear()
        host.online = true
        await outbox.flush()
        #expect(host.got.isEmpty)
    }
}

@MainActor
struct RetryOnActiveTests {
    final class Count {
        var tries = 0
        var online = false
    }

    @Test func triesAgainUntilItWorksAndThenStops() async {
        let count = Count()
        let retry = RetryOnActive()
        await retry.start {
            count.tries += 1
            return count.online
        }
        #expect(count.tries == 1)
        await retry.retry()
        #expect(count.tries == 2)
        count.online = true
        await retry.retry()
        await retry.retry()
        #expect(count.tries == 3)
        retry.failed()
        await retry.retry()
        #expect(count.tries == 4)
        retry.cancel()
        retry.failed()
        await retry.retry()
        #expect(count.tries == 4)
    }
}

struct HostMemoryTests {
    let one = URL(string: "https://one.example.com")!
    let two = URL(string: "https://two.example.com")!

    func memory() -> HostMemory {
        HostMemory(defaults: UserDefaults(suiteName: "host-memory-\(UUID().uuidString)")!)
    }

    @Test func noticesSigningOutAndSwitchingAlsoAfterARelaunch() {
        let memory = memory()
        #expect(memory.update(one) == nil)
        #expect(memory.update(one) == nil)
        #expect(memory.update(nil) == .init(old: one))
        #expect(memory.update(nil) == nil)
        #expect(memory.update(one) == nil)
        #expect(memory.update(two) == .init(old: one))
    }

    @Test func anAppThatNeverStoredAHostClearsWhenSignedOut() {
        #expect(memory().update(nil) == .init(old: nil))
    }
}

@MainActor
struct AskAgainTests {
    @Test func dontAllowLastsOnlyUntilTheAppIsOpenedAgain() {
        let base = MemoryPermissionStore()
        base.set(false, hob: "spools", key: "camera")
        let store = AskAgainPermissionStore(base: base)
        // A "no" an older version kept is asked about again.
        #expect(store.decision(hob: "spools", key: "camera") == nil)
        store.set(false, hob: "spools", key: "camera")
        #expect(store.decision(hob: "spools", key: "camera") == false)
        #expect(base.decision(hob: "spools", key: "camera") == nil)
        store.opened()
        #expect(store.decision(hob: "spools", key: "camera") == nil)
        store.set(true, hob: "spools", key: "camera")
        store.opened()
        #expect(store.decision(hob: "spools", key: "camera") == true)
    }

    @Test func theMessageNamesTheRightPlace() {
        #expect(BridgeRouter.deniedMessage(hob: "spools", hobApp: nil, appName: "Hobwork").contains("Hobwork app's settings"))
        let message = BridgeRouter.deniedMessage(hob: "spools", hobApp: "spools", appName: "Spools")
        #expect(message.contains("Spools"))
        #expect(!message.contains("Hobwork"))
    }

    @Test func messagesUseTheAppsOwnName() {
        #expect(AppName.name(info: ["CFBundleDisplayName": "Spools", "CFBundleName": "HobApp"]) == "Spools")
        #expect(AppName.name(info: nil) == "Hobwork")
    }
}

#if os(iOS)
    @MainActor
    struct HobAlarmFileTests {
        let scheduler = FakeAlarmScheduler()
        let spoolsFile = temporaryFile([AlarmRecord]())
        let shared = temporaryFile([AlarmRecord]())
        let id = "6a1d3b3e-8a55-4f4c-9d6f-0a2f5b0c7e11"
        var uuid: UUID { UUID(uuidString: id)! }

        func spools(_ scheduler: FakeAlarmScheduler) -> AlarmsCapability {
            AlarmsCapability(scheduler: scheduler, records: spoolsFile, app: "hob:spools", others: { [shared] _ in [shared] })
        }

        func hobwork(_ scheduler: FakeAlarmScheduler) -> AlarmsCapability {
            AlarmsCapability(scheduler: scheduler, records: shared, app: "hobwork", others: { [spoolsFile] _ in [spoolsFile] })
        }

        func timer(_ seconds: Int) -> JSONValue {
            json(#"{"id":"\#(id)","title":"Dryer","seconds":\#(seconds),"hob":"spools"}"#)
        }

        @Test func copiesItsOwnRunningAlarmFromTheSharedFile() async throws {
            scheduler.states = [uuid: .countdown]
            shared.update { $0 = [AlarmRecord(id: id, title: "Dryer", seconds: 60, hob: "spools")] }
            let other = AlarmRecord(id: UUID().uuidString, title: "Theirs", seconds: 60, hob: "spools")
            shared.update { $0.append(other) }
            spools(scheduler).migrate(hob: "spools", from: shared)
            #expect(spoolsFile.read().map(\.title) == ["Dryer"])
            #expect(spoolsFile.read().first?.app == "hob:spools")
            #expect(shared.read().map(\.title) == ["Dryer", "Theirs"])
        }

        @Test func anotherAppListingKeepsTheRecord() async throws {
            shared.update { $0 = [AlarmRecord(id: id, title: "Dryer", seconds: 7200, hob: "spools")] }
            _ = try await hobwork(FakeAlarmScheduler()).handle(method: "list", args: nil)
            #expect(shared.read().count == 1)
        }

        @Test func doesNotSetAnotherAppsAlarmASecondTime() async throws {
            _ = try await spools(scheduler).handle(method: "timer", args: timer(7200))
            let theirs = FakeAlarmScheduler()
            _ = try await hobwork(theirs).handle(method: "timer", args: timer(7200))
            #expect(theirs.scheduled.isEmpty)
            #expect(shared.read().isEmpty)
            await #expect(throws: CallError.self) { try await hobwork(theirs).handle(method: "timer", args: timer(60)) }
            await #expect(throws: CallError.self) {
                try await hobwork(theirs).handle(method: "cancel", args: json(#"{"id":"\#(id)","hob":"spools"}"#))
            }
            #expect(theirs.scheduled.isEmpty)
        }

        @Test func eachAppCancelsItsOwnCopyWhenBothHaveTheAlarm() async throws {
            let theirs = FakeAlarmScheduler()
            theirs.states = [uuid: .countdown]
            scheduler.states = [uuid: .countdown]
            shared.update { $0 = [AlarmRecord(id: id, title: "Dryer", seconds: 7200, hob: "spools")] }
            spools(scheduler).migrate(hob: "spools", from: shared)
            let cancel = json(#"{"id":"\#(id)","hob":"spools"}"#)
            _ = try await hobwork(theirs).handle(method: "cancel", args: cancel)
            #expect(theirs.cancelled == [uuid])
            _ = try await spools(scheduler).handle(method: "cancel", args: cancel)
            #expect(scheduler.cancelled == [uuid])
        }

        @Test func cancelsItsOwnAlarmWhoseRecordIsGone() async throws {
            let theirs = FakeAlarmScheduler()
            theirs.states = [uuid: .countdown]
            spoolsFile.update { $0 = [record(app: "hob:spools")] }
            _ = try await hobwork(theirs).handle(method: "cancel", args: json(#"{"id":"\#(id)","hob":"spools"}"#))
            #expect(theirs.cancelled == [uuid])
        }

        @Test func anAlarmFromBeforeIsClaimedSoItIsNotSetTwice() async throws {
            let theirs = FakeAlarmScheduler()
            theirs.states = [uuid: .countdown]
            shared.update { $0 = [record(app: nil)] }
            hobwork(theirs).claim()
            // From before records said when they were set, so the time cannot be compared.
            await #expect(throws: CallError.self) { try await spools(scheduler).handle(method: "timer", args: timer(7200)) }
            #expect(scheduler.scheduled.isEmpty)
        }

        @Test func anAlarmCanceledOnItsCardCanBeSetElsewhere() async throws {
            _ = try await spools(scheduler).handle(method: "timer", args: timer(7200))
            scheduler.states = [:]
            AlarmsCapability.forget(uuid, in: spoolsFile)
            let theirs = FakeAlarmScheduler()
            _ = try await hobwork(theirs).handle(method: "timer", args: timer(7200))
            #expect(theirs.scheduled.count == 1)
        }

        @Test func comingToTheFrontDropsAlarmsThatAreGone() async throws {
            _ = try await spools(scheduler).handle(method: "timer", args: timer(7200))
            let waiting = AlarmRecord(id: UUID().uuidString, title: "Old", seconds: 60, hob: "spools")
            shared.update { $0 = [waiting] }
            spools(scheduler).prune()
            #expect(spoolsFile.read().count == 1)
            scheduler.states = [:]
            spools(scheduler).prune()
            #expect(spoolsFile.read().isEmpty)
            // A record with no app can be a hob app's, which the Hobwork app leaves.
            hobwork(FakeAlarmScheduler()).prune()
            #expect(shared.read() == [waiting])
        }

        func record(app: String?) -> AlarmRecord {
            var record = AlarmRecord(id: id, title: "Dryer", seconds: 7200, hob: "spools")
            record.app = app
            return record
        }

        @Test func aStopIsReportedForAnAlarmStillInTheSharedFile() async {
            shared.update { $0 = [AlarmRecord(id: id, title: "Dryer", seconds: 60, hob: "spools")] }
            var reports: [AlarmEventReporter.Report] = []
            let reporter = AlarmEventReporter(records: spoolsFile, states: temporaryFile([:]), shared: shared) { reports.append($0) }
            await reporter.answered(.stopped, id: uuid)
            #expect(reports.map(\.kind) == [.fired, .stopped])
        }
    }

    @MainActor
    struct NotShownTests {
        /// Not in a window, so UIKit presents nothing on it.
        final class Detached: BridgePresenter {
            let controller = UIViewController()
            var bridgeViewController: UIViewController? { controller }
            var bridgeView: UIView? { nil }
        }

        @Test func aQuestionThatCannotBeShownIsNotAnAnswer() async {
            let answer = await AlertPrompter().ask(title: "Camera?", message: "Scan.", presenter: Detached())
            #expect(answer == nil)
        }

        @Test func closingOverlaysClosesAndAnswers() {
            let sheet = UIViewController()
            var closed = 0
            Overlay.track(sheet) { closed += 1 }
            Overlay.closeAll()
            Overlay.closeAll()
            #expect(closed == 1)
        }
    }
#endif

@MainActor
struct LinkRetryTests {
    @Test func aLinkThatFailsKeepsThePageAndCanBeTriedAgain() async throws {
        let pages = try await LocalPages(["/": .init(body: "<h1>Spools</h1>")])
        let web = try await connectedWebController(host: pages.host)
        let window = try onScreen(web)
        try await load(web, pages.host)
        _ = try await eventually { web.hasLoaded }
        // Nothing listens on port 1.
        web.webView.load(URLRequest(url: URL(string: "http://localhost:1/spool/7")!))
        #expect(try await eventually { web.linkError != nil })
        #expect(web.loadError == nil)
        #expect(web.webView.url == pages.host.appending(path: "/"))
        web.linkError = nil
        web.retryRequested()
        #expect(try await eventually { web.linkError != nil })
        _ = window
    }

    @Test func textSizeSurvivesConfiguringAndIsNotDoubled() async throws {
        let pages = try await LocalPages(["/": .init(body: "<p>text</p>")])
        let web = try await connectedWebController(host: pages.host)
        #if os(iOS)
            #expect(web.webView.configuration.userContentController.userScripts.contains { $0.source.contains("webkitTextSizeAdjust") })
            let window = try onScreen(web)
            try await load(web, pages.host)
            _ = try await web.webView.evaluateJavaScript(WebController.textSizeScript(percent: 160))
            let read = "document.documentElement.style.webkitTextSizeAdjust"
            #expect(try await web.webView.evaluateJavaScript(read) as? String == "160%")
            // The page scales itself.
            _ = try await web.webView.evaluateJavaScript("document.documentElement.style.fontSize = '160%'")
            #expect(try await web.webView.evaluateJavaScript(read) as? String == "100%")
            _ = window
        #endif
    }
}

struct HuntFixTests {
    @Test func aSecondAlertKeepsTheButtonsOfOneStillOnItsWay() {
        func category(_ id: String) -> UNNotificationCategory {
            NotificationCategories.category(for: NotificationPayload(id: id, project: "spools", actions: [NotificationAction(id: "ok", title: "OK")]))
        }
        let file = temporaryFile([String: Date]())
        let first = category("a"), second = category("b")
        let start = Date()
        _ = NotificationCategories.remember(first.identifier, in: file, now: start)
        let soon = NotificationCategories.remember(second.identifier, in: file, now: start.addingTimeInterval(2))
        #expect(NotificationCategories.adding(second, to: [first], delivered: [], recent: soon).count == 2)
        // Long after, its alert is gone and so are its buttons.
        let later = NotificationCategories.remember(second.identifier, in: file, now: start.addingTimeInterval(3600))
        #expect(NotificationCategories.adding(second, to: [first], delivered: [], recent: later).count == 1)
    }

    @Test func aCountdownDrawnAfterItsEndDoesNotCrash() {
        let now = Date()
        #expect(alarmCountdownRange(to: now.addingTimeInterval(-5), now: now).lowerBound == now.addingTimeInterval(-5))
        #expect(alarmCountdownRange(to: now.addingTimeInterval(60), now: now).lowerBound == now)
    }

    @Test func namesWhatTheShareTargetLeavesOut() throws {
        func file(_ name: String, _ type: String) -> SharedFileItem {
            SharedFileItem(file: URL(filePath: "/tmp/\(name)"), name: name, contentType: type, size: 10)
        }
        let target = HostShareTarget(id: "queue", title: "Queue", accepts: .init(urls: false, text: false, files: [".3mf"]))
        let items = SharedItems(
            url: URL(string: "https://example.com/x"), files: [file("a.3mf", "model/3mf"), file("b.png", "image/png")],
            skipped: ["c.stl"]
        )
        #expect(ShareMatch.leftOut(for: target, items: items) == ["b.png", "example.com", "c.stl"])
        #expect(ShareMatch.leftOut(for: target, items: SharedItems(files: [file("a.3mf", "model/3mf")])).isEmpty)
    }

    @Test func theLastMessageCountsWhatWentAndNamesWhatDidNot() {
        #expect(ShareMatch.sentMessage(say: nil, title: "Queue", files: 1, leftOut: ["b.png"]) == "Sent to Queue.\n1 file sent.\nNot sent: b.png.")
        #expect(ShareMatch.sentMessage(say: "Queued.", title: "Queue", files: 0, leftOut: []) == "Queued.")
    }

    @MainActor
    @Test func theHobAppShowsTheTimerCard() throws {
        let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
        let bundle = try String(contentsOf: root.appending(path: "HobAppWidgets/HobAppWidgets.swift"), encoding: .utf8)
        #expect(bundle.contains("AlarmLiveActivity()"))
        let project = try String(contentsOf: root.appending(path: "project.yml"), encoding: .utf8)
        #expect(!project.contains("- Alarms/AlarmControlIntent.swift"))
    }
}

#if os(iOS)
    @MainActor
    struct PausedTimerTests {
        @Test func changingAPausedTimerDoesNotStartItOver() async throws {
            let scheduler = FakeAlarmScheduler()
            let capability = AlarmsCapability(scheduler: scheduler, records: temporaryFile([AlarmRecord]()), others: { _ in [] })
            let id = "6a1d3b3e-8a55-4f4c-9d6f-0a2f5b0c7e11"
            _ = try await capability.handle(method: "timer", args: json(#"{"title":"Oven","seconds":2700,"id":"\#(id)"}"#))
            scheduler.states[UUID(uuidString: id)!] = .paused
            await #expect(throws: CallError.self) {
                try await capability.handle(method: "reschedule", args: json(#"{"id":"\#(id)","subtitle":"Beads"}"#))
            }
            #expect(scheduler.scheduled.count == 1)
        }
    }

    @Suite(.serialized)
    @MainActor
    struct FavoriteTests {
        /// Fails every request that stars "pantry" and takes the rest.
        final class Stub: URLProtocol {
            override class func canInit(with request: URLRequest) -> Bool { true }
            override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
            override func startLoading() {
                let url = request.url!
                let status = url.path.contains("pantry") ? 500 : url.path.contains("star") ? 200 : 503
                let response = HTTPURLResponse(url: url, statusCode: status, httpVersion: nil, headerFields: nil)!
                client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
                client?.urlProtocol(self, didLoad: Data("{}".utf8))
                client?.urlProtocolDidFinishLoading(self)
            }

            override func stopLoading() {}
        }

        @Test func onlyTheStarThatFailedIsPutBack() async throws {
            let configuration = URLSessionConfiguration.ephemeral
            configuration.protocolClasses = [Stub.self]
            let api = HostAPI(host: URL(string: "https://hobwork.invalid")!, token: "t", session: URLSession(configuration: configuration))
            let name = "star-\(UUID().uuidString)"
            let cache = HobListCache(defaults: try #require(UserDefaults(suiteName: name)))
            cache.write(try JSONDecoder().decode([HostHob].self, from: Data(#"[{"hob":"pantry","widget":false,"intents":[]},{"hob":"lawn","widget":false,"intents":[]}]"#.utf8)))
            let model = HobsModel(cache: cache)
            await model.toggleStar("lawn", api: api)
            await model.toggleStar("pantry", api: api)
            #expect(model.isStarred("lawn"))
            #expect(!model.isStarred("pantry"))
            #expect(model.starProblem?.contains("Pantry") == true)
        }
    }
#endif
