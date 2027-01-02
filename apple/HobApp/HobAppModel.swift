import AlarmKit
import AppIntents
import Foundation
import WidgetKit
import Observation
import os
import UIKit

private let log = Logger(subsystem: "dev.bgenc.hobwork", category: "push")

@MainActor
@Observable
final class HobAppModel {
    struct Pairing: Equatable {
        var host: URL
        var credentials: DeviceCredentials
    }

    /// The hob this app shows, from `HobworkHob` in its Info.plist.
    let hob: String
    /// The app's name on the home screen.
    let name: String
    private(set) var pairing: Pairing?
    /// Shown over the page, for example after a scanned tag no page took.
    var notice: String?
    /// The hob's appearance, applied at the root view; `app.setAppearance` changes it.
    let appearance = HobAppearanceSetting()
    /// The page's `<meta name="theme-color">`, behind the status bar and Dynamic Island.
    private(set) var themeColor: UIColor?

    @ObservationIgnored let web = WebController()
    @ObservationIgnored private let nfc = CoreNFCTagSession()
    @ObservationIgnored private let permissions: any PermissionSource = SystemPermissions()
    @ObservationIgnored private let alarms = AlarmKitScheduler()
    @ObservationIgnored private let printers = PrinterMemory()
    @ObservationIgnored private var owner: AppInfoBridge.Person?
    /// This hob's notifications, which the host sends here instead of to the Hobwork app once
    /// this app has a relay grant (see `PushSpace`).
    @ObservationIgnored let notifier = Notifier()
    @ObservationIgnored let push = PushCoordinator(
        relay: RelayClient(asserter: SystemAppAttest()),
        attester: SystemAppAttest()
    )
    @ObservationIgnored private let liveActivitySystem = ActivityKitSystem()
    @ObservationIgnored private lazy var liveActivities = LiveActivities(system: liveActivitySystem)
    /// Registers the activity tokens with the relay under this app's own grant.
    @ObservationIgnored private lazy var liveActivityTokens = LiveActivityTokens(
        relay: RelayClient(asserter: SystemAppAttest()),
        host: { [weak self] in self?.pairing?.host },
        send: { [weak self] event in
            guard let api = await self?.api else { return false }
            return (try? await api.send(event)) != nil
        }
    )
    @ObservationIgnored private let events = StoredEventQueue()
    /// Button presses, alarm answers and scans, kept until the host has them.
    @ObservationIgnored private lazy var outbox: EventOutbox = makeOutbox()
    @ObservationIgnored private let pushSetup = RetryOnActive()
    @ObservationIgnored private let hostMemory = HostMemory()
    @ObservationIgnored private lazy var alarmEvents = AlarmEventReporter { [weak self] report in
        await self?.deliver(report)
    }
    @ObservationIgnored private var themeObservation: NSKeyValueObservation?

    init(bundle: Bundle = .main) {
        let info = bundle.infoDictionary ?? [:]
        hob = info["HobworkHob"] as? String ?? ""
        name = info["CFBundleDisplayName"] as? String ?? info["CFBundleName"] as? String ?? hob
        notifier.onResponse = { [weak self] response in await self?.handle(response) }
        notifier.onProof = { [weak self] nonce in self?.push.proofArrived(nonce: nonce) }
        push.onGrantChange = { [weak self] host, grant in await self?.sendGrant(grant, to: host) }
        // The hob's background behind the page, not white, while it draws.
        if let background = UIColor(named: "LaunchBackground") {
            web.webView.isOpaque = false
            web.webView.backgroundColor = background
            web.webView.scrollView.backgroundColor = background
        }
        // The page's theme-color can change as it loads and navigates.
        themeObservation = web.webView.observe(\.themeColor) { [weak self] webView, _ in
            MainActor.assumeIsolated { self?.themeColor = webView.themeColor }
        }
        registerBridge()
        LiveActivityEvents.send = { [weak self] event in await self?.outbox.send(event) }
        liveActivitySystem.watch(liveActivityTokens)
        migrateAlarms()
        watchAlarms()
        reload()
        // After the web view has its host, so a page asked for while launching loads.
        links.install()
    }

    /// Widgets, Live Activities and their buttons link to hob pages with `hobwork://open`.
    private var links: HobAppLinks {
        HobAppLinks(
            hob: hob,
            openPage: { [weak self] path in self?.openShortcut(path) },
            openElsewhere: { [web] url in Task { await web.outsideLinks.open(url) } }
        )
    }

    var api: HostAPI? {
        pairing.map { HostAPI(host: $0.host, token: $0.credentials.token, client: hob) }
    }

    /// The pages of this hob: `/p/<hob>/` on the host sends the web view to the hob's own
    /// origin, signed in.
    var home: String {
        "/p/\(hob)/"
    }

    /// Picks up the pairing the Hobwork app saved, which can appear or go while this app is
    /// in the background or closed.
    func reload() {
        let next = StoredPairing.load().map { Pairing(host: $0.host, credentials: $0.credentials) }
        if let next, next == pairing { return }
        let left = hostMemory.update(next?.host)
        if next == nil, pairing == nil, left == nil { return }
        pairing = next
        owner = nil
        guard let left else {
            if let next { connect(next) }
            return
        }
        // Signed out or on another host: no card or widget keeps the old one's content.
        pushSetup.cancel()
        // A host the Hobwork app still has is one it only switched away from.
        let kept = left.old.flatMap { StoredPairing.hosts.contains($0) ? $0 : nil }
        if let next {
            if kept == nil { outbox.clear() }
            if left.old != nil {
                HostStash.swap(from: kept, to: next.host)
                events.reload()
            }
        } else {
            outbox.clear()
        }
        if let old = left.old { push.forget(host: old) }
        Task {
            await web.reset(keepData: kept != nil)
            _ = await SpotlightPages.shared.signedIn(to: nil).result
            await liveActivitySystem.endAll()
            HobAppWidgetData.file(hob: hob).update { $0 = nil }
            WidgetCenter.shared.reloadAllTimelines()
            if let next, next == pairing { connect(next) }
        }
    }

    private func connect(_ next: Pairing) {
        SpotlightPages.shared.signedIn(to: next.host)
        let api = HostAPI(host: next.host, token: next.credentials.token, client: hob)
        web.configure(
            host: next.host,
            home: home,
            requestWebSession: { returnTo in try await api.webSession(returnTo: returnTo) },
            onUnauthorized: { [weak self] in self?.unauthorized() }
        )
        Task {
            await pushSetup.start { [weak self] in await self?.setUpPush(api: api, host: next.host) ?? true }
            await outbox.flush()
        }
    }

    /// Asks once to show notifications, then signs up with the relay and gives the host a
    /// grant, so this hob's notifications come here. The host's keys come over HTTP, since
    /// this app has no socket. False when it must be tried again.
    private func setUpPush(api: HostAPI, host: URL) async -> Bool {
        await notifier.requestAuthorization()
        let keys: HostPushKeys?
        do {
            keys = try await api.pushKeys()
        } catch {
            log.error("Reading the host's push keys failed: \(error, privacy: .public)")
            return false
        }
        if keys == nil { log.error("The host sends no pushes") }
        await push.hostKeysChanged(host: host, keys: keys).value
        // The host forgets a grant it never heard of, for example after the relay said it
        // was gone, so it is sent again on every launch.
        if let grant = push.hostGrant(for: host) { return await sendGrant(grant, to: host) }
        return true
    }

    func didRegisterForPush(token: Data) {
        push.tokenArrived(token.hex, environment: .current)
    }

    /// A background push: relay renewals, and notifications the hob withdrew.
    func didReceiveBackgroundPush(_ userInfo: [AnyHashable: Any]) async {
        switch RelayPush(userInfo: userInfo) {
        case let .renew(grants)?:
            await push.renew(grants: grants).value
        case let .sealed(grant, keyId, ciphertext)?:
            guard let opened = try? PushOpener().open(grant: grant, keyId: keyId, ciphertext: ciphertext) else { return }
            if let ids = opened.withdrawn { Notifier.withdraw(ids) }
        default:
            break
        }
    }

    @discardableResult
    private func sendGrant(_ grant: HostPushGrant?, to host: URL) async -> Bool {
        guard let api, pairing?.host == host else { return true }
        do {
            try await api.updatePush(grant)
            log.notice("Sent the host this app's grant")
            // The host drops the token with a grant it replaces, so it is told again.
            await liveActivityTokens.reportStartToken(again: true)
            // The running cards' tokens belong to a grant too.
            await liveActivitySystem.refresh()
        } catch HostError.unauthorized {
            unauthorized()
        } catch {
            // Sent again the next time the app comes to the front.
            log.error("Sending the host this app's grant failed: \(error, privacy: .public)")
            pushSetup.failed()
            return false
        }
        return true
    }

    /// A tap on one of this hob's notifications or on one of its buttons.
    private func handle(_ response: Notifier.Response) async {
        if let path = response.path { web.open(link: HobAppLinks.notificationPath(path, hob: hob)) }
        if let event = response.event { await outbox.send(event) }
    }

    /// The host refused the device token. The Hobwork app may already have signed in again
    /// (a new token in the shared Keychain); otherwise only the Hobwork app can fix it.
    private func unauthorized() {
        let before = pairing
        reload()
        guard pairing == before, pairing != nil else { return }
        notice = "This iPhone is signed out of Hobwork. Open the Hobwork app to sign in again, then come back to \(name)."
    }

    func sceneBecameActive() {
        reload()
        web.checkSession()
        Task { await web.retryIfBlank() }
        if web.loadError != nil { web.refresh() }
        migrateAlarms()
        AlarmsCapability(scheduler: alarms).prune()
        if pairing != nil {
            Task {
                await pushSetup.retry()
                await outbox.flush()
            }
            push.refresh()
            Task { await liveActivityTokens.reportStartToken(again: true) }
            Task { await liveActivitySystem.refresh() }
        }
    }

    /// A page asked for by Siri, the Shortcuts app, a widget or a Live Activity: a path on
    /// this hob's own origin.
    private func openShortcut(_ path: String) {
        guard pairing != nil, let policy = web.linkPolicy else { return }
        if let current = web.webView.url, policy.hobOrigin(of: current)?.hob == hob, let scheme = current.scheme, let host = current.host() {
            let port = current.port.map { ":\($0)" } ?? ""
            web.open(link: "\(scheme)://\(host)\(port)\(path)")
        } else {
            web.open(link: "/p/\(hob)\(path)")
        }
    }

    /// A tapped iPhone search result that this hob's page put there.
    func openSearchResult(_ identifier: String, in pages: SpotlightPages = .shared) {
        guard let target = pages.target(forIdentifier: identifier), target.hob == hob else { return }
        openShortcut(target.path)
    }

    /// A link to this hob's origin (a tag, a QR code, a link elsewhere) goes to an open page
    /// that listens for it, or loads. Links to anything else go to whatever app owns them.
    func open(_ url: URL) {
        if links.take(url) { return }
        guard pairing != nil, let policy = web.linkPolicy else { return }
        guard let origin = policy.hobOrigin(of: url), origin.hob == hob else {
            Task { await web.outsideLinks.open(url) }
            return
        }
        let router = web.bridge.router
        // iOS only hands this app the links its association file lets it open, so the hob's
        // own rules have already been applied.
        switch HobLinkRouter.action(for: url, origin: origin, rules: .default, listens: { router.listens($0, origin: origin) }) {
        case let .deliver(origin, data):
            router.emit("link.opened", data: data, to: origin)
        case .scanned:
            Task { await scanned(url, origin: origin) }
        case let .load(url):
            web.open(link: url.absoluteString)
        case let .browser(url):
            web.openInSafari(url)
        }
    }

    /// Sends the scanned link to the host's triggers and to the page that listens for it.
    private func scanned(_ url: URL, origin: HobOrigin) async {
        guard let pairing else { return }
        await outbox.send(NFCTagLink.event(url: url, records: nil, host: pairing.host))
        web.bridge.router.emit("nfc.scanned", data: .object(["url": .string(url.absoluteString)]), to: origin)
    }

    private func makeOutbox() -> EventOutbox {
        EventOutbox(
            queue: events,
            deliver: { [weak self] event in
                guard let api = self?.api else { throw HostError.unreachable("Signed out") }
                try await api.send(event)
            },
            unauthorized: { [weak self] in self?.unauthorized() }
        )
    }

    /// Reports this hob's alarms: rings from AlarmKit's updates, Stop and repeat only from
    /// their buttons' intents, which iOS runs in this app even when it was closed.
    private func watchAlarms() {
        AlarmEventHook.canceled = { AlarmsCapability.forget($0) }
        AlarmEventHook.report = { [weak self] kind, id in await self?.alarmEvents.answered(kind, id: id) }
        Task { [weak self] in
            for await alarms in AlarmManager.shared.alarmUpdates {
                let scheduled = alarms.map { ScheduledAlarm(id: $0.id, state: AlarmKitScheduler.state($0.state)) }
                await self?.alarmEvents.observe(scheduled)
            }
        }
    }

    private func deliver(_ report: AlarmEventReporter.Report) async {
        web.bridge.router.emit("alarms.\(report.kind.rawValue)", data: report.data, toHob: report.hob)
        var data = report.data.objectValue ?? [:]
        data["hob"] = .string(report.hob)
        await outbox.send(DeviceEvent(capability: AlarmsCapability.capability, name: report.kind.rawValue, data: .object(data)))
    }

    private func migrateAlarms() {
        guard let shared = AlarmsCapability.sharedFile else { return }
        AlarmsCapability(scheduler: alarms).migrate(hob: hob, from: shared)
    }

    /// The page's native features that work in an app without a socket. Apple Home stays in
    /// the Hobwork app; pages already check
    /// `native.has(...)` and fall back.
    private func registerBridge() {
        let router = web.bridge.router
        router.register(AppInfoBridge(
            deviceName: { [weak self] in self?.pairing?.credentials.name },
            person: { [weak self] in await self?.ownerOfDevice() },
            appearance: appearance
        ))
        router.register(PermissionsBridge(source: permissions))
        router.register(ClipboardBridge())
        router.register(ImageBridge())
        router.register(TextBridge())
        router.register(WidgetsBridge(hob: hob) { WidgetCenter.shared.reloadAllTimelines() })
        router.register(LocalNotificationsBridge())
        router.register(PrintBridge(memory: printers))
        router.register(ShareBridge())
        router.register(HapticsBridge())
        router.register(SpotlightBridge(hob: hob))
        router.register(CameraBridge(device: VisionKitCamera()))
        let handoff: NFCBridge.Handoff = { [weak self] hob, device, method, args in
            guard let api = self?.api else { throw HostError.unreachable("This device isn't connected to a Hobwork host") }
            return try await api.handoff(hob: hob, device: device, capability: "nfc", method: method, args: args)
        }
        router.register(NFCBridge(session: nfc, host: { [weak self] in self?.pairing?.host }, handoff: handoff))
        router.register(ShortcutsBridge(hob: hob) { HobAppShortcuts.updateAppShortcutParameters() })
        router.register(AlarmsBridge(capability: AlarmsCapability(scheduler: alarms)) { [weak self] in
            await self?.authorizeAlarms() ?? false
        })
        router.register(LiveActivitiesBridge(activities: liveActivities) { [weak self] hob, op, id, args in
            guard let api = self?.api else { throw HostError.unreachable("This device isn't connected to a Hobwork host") }
            return try await api.liveActivity(hob: hob, op: op, id: id, args: args)
        })
    }

    private func authorizeAlarms() async -> Bool {
        if alarms.isAuthorized { return true }
        _ = await alarms.requestAuthorization()
        return alarms.isAuthorized
    }

    private func ownerOfDevice() async -> AppInfoBridge.Person? {
        if let owner { return owner }
        guard let device = try? await api?.describeSelf() else { return nil }
        let person = AppInfoBridge.Person(id: device.person.id, name: device.person.name)
        owner = person
        return person
    }
}
