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
        LiveActivityEvents.send = { [weak self] event in try? await self?.api?.send(event) }
        liveActivitySystem.watch(liveActivityTokens)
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
    /// in the background.
    func reload() {
        guard let stored = StoredPairing.load() else {
            if let old = pairing {
                pairing = nil
                push.forget(host: old.host)
                Task {
                    await web.reset()
                    SpotlightPages.shared.signedIn(to: nil)
                    // Signed out: no card or widget keeps the old host's content.
                    await liveActivitySystem.endAll()
                    HobAppWidgetData.file(hob: hob).update { $0 = nil }
                    WidgetCenter.shared.reloadAllTimelines()
                }
            } else {
                // Signed out while this app was closed.
                SpotlightPages.shared.signedIn(to: nil)
            }
            return
        }
        let next = Pairing(host: stored.host, credentials: stored.credentials)
        guard next != pairing else { return }
        if let old = pairing, old.host != next.host { push.forget(host: old.host) }
        pairing = next
        owner = nil
        SpotlightPages.shared.signedIn(to: next.host)
        let api = HostAPI(host: next.host, token: next.credentials.token, client: hob)
        web.configure(
            host: next.host,
            home: home,
            requestWebSession: { returnTo in try await api.webSession(returnTo: returnTo) },
            onUnauthorized: { [weak self] in self?.unauthorized() }
        )
        Task { await setUpPush(api: api, host: next.host) }
    }

    /// Asks once to show notifications, then signs up with the relay and gives the host a
    /// grant, so this hob's notifications come here. The host's keys come over HTTP, since
    /// this app has no socket.
    private func setUpPush(api: HostAPI, host: URL) async {
        await notifier.requestAuthorization()
        let keys: HostPushKeys?
        do {
            keys = try await api.pushKeys()
        } catch {
            log.error("Reading the host's push keys failed: \(error, privacy: .public)")
            return
        }
        if keys == nil { log.error("The host sends no pushes") }
        await push.hostKeysChanged(host: host, keys: keys).value
        // The host forgets a grant it never heard of, for example after the relay said it
        // was gone, so it is sent again on every launch.
        if let grant = push.hostGrant(for: host) { await sendGrant(grant, to: host) }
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

    private func sendGrant(_ grant: HostPushGrant?, to host: URL) async {
        guard let api, pairing?.host == host else { return }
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
            // Sent again on the next launch.
            log.error("Sending the host this app's grant failed: \(error, privacy: .public)")
        }
    }

    /// A tap on one of this hob's notifications or on one of its buttons.
    private func handle(_ response: Notifier.Response) async {
        if let path = response.path { web.open(link: HobAppLinks.notificationPath(path, hob: hob)) }
        if let event = response.event { try? await api?.send(event) }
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
        if pairing != nil {
            push.refresh()
            Task { await liveActivityTokens.reportStartToken(again: true) }
            Task { await liveActivitySystem.refresh() }
        }
        if let path = HobShortcutHandoff.pending {
            HobShortcutHandoff.pending = nil
            openShortcut(path)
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
        try? await api?.send(NFCTagLink.event(url: url, records: nil, host: pairing.host))
        web.bridge.router.emit("nfc.scanned", data: .object(["url": .string(url.absoluteString)]), to: origin)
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
