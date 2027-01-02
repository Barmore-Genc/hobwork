#if os(iOS)
    import AlarmKit
    import HealthKit
    import UIKit
#endif
import Foundation
import Network
import Observation
import UserNotifications

@MainActor
@Observable
final class AppModel {
    struct Pairing: Equatable {
        var host: URL
        var credentials: DeviceCredentials
    }

    private(set) var pairing: Pairing?
    /// Every saved host. `pairing` is the selected one.
    private(set) var hosts: [URL] = []
    private(set) var connection: DeviceConnection?
    private(set) var capabilities = CapabilityStatus()
    /// Shown on the pairing screen, for example after the host removed this device.
    var notice: String?
    /// The app's Sign Out question, asked for the web UI's Sign out.
    var confirmingSignOut = false
    /// Asks the host to forget this device. Tests replace it.
    @ObservationIgnored var removeFromHost: (HostAPI) async throws -> Void = { try await $0.removeDevice() }
    /// A link opened before this device was paired, opened once it is.
    @ObservationIgnored private var pendingLink: URL?
    #if os(iOS)
        /// Redraws widgets and controls. Tests replace it.
        @ObservationIgnored var reloadWidgets: () -> Void = WidgetReloader.reloadAll
    #endif
    #if os(iOS)
        /// Shown over the web view after scanning a tag or opening a tag link.
        var nfcNotice: String?
        var sheet: Sheet?
        /// Shown on the alarms screen when a tapped alarms command failed.
        var alarmProblem: AlarmFollowUp.Problem?

        enum Sheet: String, Identifiable {
            case settings, alarms

            var id: String { rawValue }
        }

        enum Tab: Hashable {
            case hobs, activity, settings
        }

        /// One screen on the Hobs tab's stack: the hob or page in `web`.
        struct HobRoute: Hashable {
            let id = UUID()
        }

        var tab: Tab = .hobs
        /// Emptied by the back button, a swipe back or signing out, which all end full screen.
        var hobPath: [HobRoute] = [] {
            didSet { if hobPath.isEmpty { web.leaveFullScreen() } }
        }
        /// The Hobs tab's search field. It closes before a hob shows, since the system keeps
        /// the navigation bar up over a full screen hob while search is open.
        var hobSearching = false
        var keysOpen = false
        /// Demo mode: made-up hobs, no host, no network.
        var demo = false
        var demoHob = ""
        @ObservationIgnored let activityWeb = WebController()
        @ObservationIgnored let hobs = HobsModel()
        @ObservationIgnored let keys = KeysModel()

        private func showHobPage() {
            sheet = nil
            tab = .hobs
            hobSearching = false
            if hobPath.isEmpty { hobPath.append(HobRoute()) }
        }
    #endif

    @ObservationIgnored let web = WebController()
    @ObservationIgnored let notifier = Notifier()
    @ObservationIgnored let permissions: any PermissionSource = SystemPermissions()
    @ObservationIgnored let push = PushCoordinator(
        relay: RelayClient(asserter: SystemAppAttest()),
        attester: SystemAppAttest()
    )
    #if os(iOS)
        @ObservationIgnored let alarms = AlarmKitScheduler()
        @ObservationIgnored let nfc = CoreNFCTagSession()
        @ObservationIgnored private(set) lazy var alarmEvents = AlarmEventReporter { [weak self] report in
            await self?.deliver(report)
        }
        @ObservationIgnored let liveActivitySystem = ActivityKitSystem()
        @ObservationIgnored private(set) lazy var liveActivities = LiveActivities(system: liveActivitySystem)
        @ObservationIgnored private(set) lazy var liveActivityTokens = LiveActivityTokens(
            relay: RelayClient(asserter: SystemAppAttest()),
            host: { [weak self] in self?.pairing?.host },
            // `send` queues what it can't deliver.
            send: { [weak self] event in
                await self?.send(event)
                return self != nil
            }
        )
        @ObservationIgnored let healthStore = HKHealthStore()
        @ObservationIgnored private(set) lazy var health = HealthDelivery(store: healthStore) { [weak self] event in
            await self?.send(event)
        }
    #endif
    @ObservationIgnored private let events = StoredEventQueue()
    #if os(macOS)
        /// Opens the window again, which may be closed while the app keeps running.
        @ObservationIgnored var showWindow: (() -> Void)?
    #endif

    static var appVersion: String {
        AppInfoBridge.appVersion
    }

    init() {
        notifier.onResponse = { [weak self] response in await self?.handle(response) }
        notifier.onProof = { [weak self] nonce in self?.push.proofArrived(nonce: nonce) }
        push.onGrantChange = { [weak self] host, grant in await self?.sendGrant(grant, to: host) }
        EventSender.model = self
        registerBridge()
        watchNetwork()
        web.onWebSignOut = { [weak self] in self?.confirmingSignOut = true }
        #if os(iOS)
            activityWeb.onWebSignOut = { [weak self] in self?.confirmingSignOut = true }
        #endif
        #if os(iOS)
            web.hidesWebHeader = true
            activityWeb.hidesWebHeader = true
        #endif
        hosts = StoredPairing.hosts
        if let stored = StoredPairing.load() {
            activate(Pairing(host: stored.host, credentials: stored.credentials))
        }
        #if os(iOS)
            health.start()
            AlarmsCapability(scheduler: alarms).claim()
            watchAlarms()
            LiveActivityEvents.send = { [weak self] event in await self?.send(event) }
            web.onLink = { [weak self] in self?.showHobPage() }
            HobShortcuts.open = { [weak self] hob in self?.openHob(hob) }
            HobPageOpener.setHandler { [weak self] link in self?.open(link.url) }
            liveActivitySystem.watch(liveActivityTokens)
        #endif
        #if HOBWORK_DRIVER
            DriverHook.start(web: web)
        #endif
    }

    /// A link goes to the Activity tab or shows its page on the Hobs tab.
    func openLink(_ path: String) {
        #if os(iOS)
            switch HobGrid.destination(forPath: path) {
            case .activity:
                tab = .activity
                activityWeb.open(link: path)
            case .hobs:
                web.open(link: path)
            }
        #else
            web.open(link: path)
        #endif
    }

    // MARK: Coming back after being offline

    @ObservationIgnored private let monitor = NWPathMonitor()
    @ObservationIgnored private var wasOffline = false

    private var hasLoadError: Bool {
        #if os(iOS)
            web.loadError != nil || activityWeb.loadError != nil
        #else
            web.loadError != nil
        #endif
    }

    private func retryLoads() {
        if web.loadError != nil { web.refresh() }
        #if os(iOS)
            if activityWeb.loadError != nil { activityWeb.refresh() }
        #endif
    }

    private func watchNetwork() {
        monitor.pathUpdateHandler = { [weak self] path in
            let online = path.status == .satisfied
            Task { @MainActor in
                guard let self else { return }
                if AppRules.shouldRetry(wasOffline: self.wasOffline, isOnline: online, hasError: self.hasLoadError) { self.retryLoads() }
                self.wasOffline = !online
            }
        }
        monitor.start(queue: DispatchQueue(label: "dev.bgenc.hobwork.path"))
    }

    func openHob(_ hob: String) {
        #if os(iOS)
            if demo {
                demoHob = hob
                showHobPage()
                return
            }
        #endif
        openLink("/p/\(hob)/")
    }

    #if os(iOS)
        /// A tapped iPhone search result that a hob page put there.
        func openSearchResult(_ identifier: String, in pages: SpotlightPages = .shared) {
            guard pairing != nil, let target = pages.target(forIdentifier: identifier),
                  let link = HobLink(hob: target.hob, path: target.path)
            else { return }
            openLink(link.webPath)
        }

        func enterDemo() {
            demo = true
            hobs.showDemo(DemoData.hobs)
            hobPath = []
            tab = .hobs
        }

        func exitDemo() {
            demo = false
            hobs.clear()
            hobPath = []
            tab = .hobs
        }
    #endif

    var isDemo: Bool {
        #if os(iOS)
            return demo
        #else
            return false
        #endif
    }

    var api: HostAPI? {
        pairing.map { HostAPI(host: $0.host, token: $0.credentials.token) }
    }

    func completePairing(host: URL, exchange: PairingExchange) async throws {
        if let current = pairing?.host, current != host {
            try StoredPairing.add(host: host, credentials: exchange.credentials)
            hosts = StoredPairing.hosts
            notice = nil
            push.hostKeysChanged(host: host, keys: exchange.push)
            await switchHost(to: host)
            return
        }
        try StoredPairing.save(host: host, credentials: exchange.credentials)
        hosts = StoredPairing.hosts
        notice = nil
        push.hostKeysChanged(host: host, keys: exchange.push)
        activate(Pairing(host: host, credentials: exchange.credentials))
        #if os(iOS)
            if let link = pendingLink {
                pendingLink = nil
                open(link)
            }
        #endif
    }

    static let connectToOpenNotice = "Connect to your host to open that link."

    static let stillListedNotice = "This device is still listed on your host. Remove it there."

    /// Removes the device from the selected host and forgets it: the device token, the web
    /// view's session and queued events. Local state goes even when the host can't be
    /// reached. Another saved host is selected next.
    func signOut(notice: String? = nil) async {
        var stillListed = false
        if notice == nil, let api {
            do {
                try await removeFromHost(api)
            } catch HostError.unauthorized, HostError.failed(status: 404, _) {
                // The host no longer has it.
            } catch {
                stillListed = true
            }
        }
        let left = pairing?.host
        disconnect()
        StoredPairing.remove()
        hosts = StoredPairing.hosts
        events.removeAll()
        pairing = nil
        self.notice = stillListed ? Self.stillListedNotice : notice
        await clearLocalState(keepWebData: false)
        for host in hosts where host != left {
            guard let credentials = StoredPairing.select(host) else { continue }
            HostStash.swap(from: nil, to: host)
            events.reload()
            #if os(iOS)
                swapHealthSharing(from: nil, to: host)
            #endif
            activate(Pairing(host: host, credentials: credentials))
            break
        }
    }

    /// Selects another saved host. Nothing is removed from either host, and what waits for
    /// the one left behind is kept for the way back.
    func switchHost(to host: URL) async {
        guard !switching, let old = pairing?.host, old != host, hosts.contains(host) else { return }
        switching = true
        defer { switching = false }
        disconnect()
        // While the old host is still the selected one, so it hears its cards ended.
        #if os(iOS)
            await liveActivitySystem.endAll()
        #endif
        guard let credentials = StoredPairing.select(host) else {
            notice = "This device has no sign-in for \(HostURL.name(host)) any more. Add the host again."
            if let pairing { activate(pairing) }
            return
        }
        HostStash.swap(from: old, to: host)
        events.reload()
        #if os(iOS)
            swapHealthSharing(from: old, to: host)
        #endif
        let next = Pairing(host: host, credentials: credentials)
        pairing = next
        notice = nil
        // Tapping one would open its page on the new host.
        UNUserNotificationCenter.current().removeAllDeliveredNotifications()
        await clearLocalState(keepWebData: true)
        activate(next)
    }

    @ObservationIgnored private var switching = false

    /// Ends the socket and the pushes of the selected host.
    private func disconnect() {
        connection?.stop()
        connection = nil
        if let host = pairing?.host { push.forget(host: host) }
    }

    /// What the selected host left on this device outside the Keychain. Web storage is per
    /// host, so switching keeps it.
    private func clearLocalState(keepWebData: Bool) async {
        notifier.opened()
        owner = nil
        HobSender.clearIcons()
        #if os(iOS)
            homeKitCommands.removeAll()
            hobs.clear()
            keys.clear()
            hobPath = []
            if !keepWebData { tab = .hobs }
            await activityWeb.reset(keepData: keepWebData)
        #endif
        await web.reset(keepData: keepWebData)
        // After the pages are gone, so none can put an item back.
        #if os(iOS)
            _ = await SpotlightPages.shared.signedIn(to: nil).result
            await liveActivitySystem.endAll()
            WidgetCache.clear()
            reloadWidgets()
        #endif
    }

    #if os(iOS)
        /// Health was turned on for one host, so another gets nothing until it is turned on
        /// there too.
        private func swapHealthSharing(from old: URL?, to new: URL) {
            let defaults = UserDefaults.standard
            if let old, let data = try? JSONEncoder().encode(HealthSharing.file.read()) {
                defaults.set(data, forKey: HostStash.name("healthSharing", old))
            }
            let key = HostStash.name("healthSharing", new)
            let sharing = defaults.data(forKey: key).flatMap { try? JSONDecoder().decode(HealthSharing.self, from: $0) }
            defaults.removeObject(forKey: key)
            HealthSharing.file.update { $0 = sharing ?? HealthSharing() }
            health.start()
        }
    #endif

    func sceneBecameActive() {
        guard pairing != nil else { return }
        #if os(iOS)
            homeKitCommands.sceneBecameActive()
            AlarmsCapability(scheduler: alarms).prune()
            Task { await liveActivitySystem.refresh() }
            if scanWhenActive {
                scanWhenActive = false
                Task { await scanTag() }
            }
        #endif
        if connection?.state == .connected { connection?.sayHello() } else { connection?.reconnect() }
        push.refresh()
        if hasLoadError { retryLoads() }
        web.checkSession()
        Task { await web.retryIfBlank() }
        #if os(iOS)
            Task { await activityWeb.retryIfBlank() }
        #endif
        Task { await refreshCapabilities() }
    }

    func sceneEnteredBackground() {
        web.leaveFullScreen()
        connection?.stop()
    }

    /// Checks what is set up and allowed again, and reconnects so the host sees the change
    /// in `hello`.
    func refreshCapabilities() async {
        let status = await CapabilityStatus.current()
        guard status != capabilities else { return }
        capabilities = status
        if connection?.state == .connected { connection?.reconnect() }
    }

    func didRegisterForPush(token: Data) {
        push.tokenArrived(token.hex, environment: .current)
    }

    /// A background push from the relay: renewals, and hosts withdrawing notifications.
    func didReceiveBackgroundPush(_ userInfo: [AnyHashable: Any]) async {
        switch RelayPush(userInfo: userInfo) {
        case let .renew(grants)?:
            await push.renew(grants: grants).value
        case let .sealed(grant, keyId, ciphertext)?:
            guard let opened = try? PushOpener().open(grant: grant, keyId: keyId, ciphertext: ciphertext) else { return }
            if let ids = opened.withdrawn { Notifier.withdraw(ids) }
            #if os(iOS)
                if opened.hobwork["reloadWidgets"] == .bool(true) { WidgetReloader.reloadAll() }
            #endif
        default:
            break
        }
    }

    private func sendGrant(_ grant: HostPushGrant?, to host: URL) async {
        guard let api, pairing?.host == host else { return }
        do {
            try await api.updatePush(grant)
        } catch HostError.unauthorized {
            await revoked(by: host)
            return
        } catch {
            // The next hello carries the grant.
        }
        // After the grant: a host that gets a new grant forgets the tokens of the old one.
        #if os(iOS)
            await liveActivityTokens.reportStartToken()
            await liveActivitySystem.refresh()
        #endif
    }

    /// Over the socket when connected, otherwise straight to the host, queued when that fails.
    func send(_ event: DeviceEvent) async {
        if let connection, connection.state == .connected {
            connection.send(event)
            return
        }
        // iOS gives work in the background only a few seconds, too short to open a socket.
        guard let api, let host = pairing?.host else { return }
        do {
            try await api.send(event)
        } catch HostError.unauthorized {
            await revoked(by: host)
        } catch {
            if pairing?.host == host { events.append(event) } else if hosts.contains(host) { events.keep(event, for: host) }
        }
    }

    // MARK: Capabilities

    #if os(iOS)
        func requestAlarms() async {
            _ = await alarms.requestAuthorization()
            await refreshCapabilities()
        }

        func connectHealth() async throws {
            try await health.connect()
            await refreshCapabilities()
        }

        func disconnectHealth() async {
            health.disconnect()
            await refreshCapabilities()
        }

        /// The "Scan Tag" button and the Scan NFC Tag action: reads a tag and sends its link to the
        /// host, which runs the project that wrote it or the triggers for that link.
        func scanTag() async {
            guard pairing != nil else { return }
            do {
                let records = try await nfc.read(sheet: NFCSheet()).records
                guard let url = records.first(where: { $0.type == .url }).flatMap({ URL(string: $0.value) }) else {
                    nfcNotice = "This tag has no link, so there is nothing to send to your hobs."
                    return
                }
                await scanned(url, records: records)
            } catch .cancelled {
                return
            } catch {
                nfcNotice = NFCCapability.callError(error).message
            }
        }

        /// Scans once the app is on screen: Core NFC only starts a scan for the active app, and the
        /// Scan NFC Tag action can run while the app is still opening.
        func scanTagWhenActive() async {
            if UIApplication.shared.applicationState == .active {
                await scanTag()
            } else {
                scanWhenActive = true
            }
        }

        @ObservationIgnored private var scanWhenActive = false

        /// `hobwork://nfc/<tag>`, universal links to `<host>/nfc/<tag>`, and links to hob apps.
        /// A tag scanned in the background while a page of the hob that wrote it is open goes
        /// to that page (`nfc.scanned`), and the app stays where it is. A link to a hob page goes
        /// to an open page of that hob that listens for `link.opened` (or else `nfc.scanned`),
        /// loads in the web view otherwise, and opens in Safari when the hob keeps the path out
        /// of the app.
        func open(_ url: URL) {
            guard let pairing else {
                if HobLink(url: url) != nil || url.scheme?.lowercased() == "https" {
                    pendingLink = url
                    notice = Self.connectToOpenNotice
                }
                return
            }
            if let link = HobLink(url: url) {
                openLink(link.webPath)
                return
            }
            if NFCTagLink.tag(from: url, host: pairing.host) != nil {
                Task { await scanned(url, records: nil) }
                return
            }
            guard let origin = web.linkPolicy?.hobOrigin(of: url) else { return }
            Task { await openHobLink(url, origin: origin, host: pairing.host) }
        }

        private func openHobLink(_ url: URL, origin: HobOrigin, host: URL) async {
            let rules = await linkRules.rules(for: origin.hob, host: host, fetch: hobsForLinks)
            let router = web.bridge.router
            switch HobLinkRouter.action(for: url, origin: origin, rules: rules, listens: { router.listens($0, origin: origin) }) {
            case let .deliver(origin, data):
                web.enterFullScreen()
                router.emit("link.opened", data: data, to: origin)
            case .scanned:
                web.enterFullScreen()
                await scanned(url, records: nil)
            case let .load(url): openLink(url.absoluteString)
            case let .browser(url): web.openInSafari(url)
            }
        }

        @ObservationIgnored private let linkRules = HobLinkRulesCache()

        /// The link waits for this, so a host that does not answer soon gets the default rules.
        private func hobsForLinks() async throws -> [HostHob] {
            guard let api else { throw HostError.unreachable("This device isn't connected to a Hobwork host") }
            var request = api.hobsRequest
            request.timeoutInterval = 5
            struct Response: Decodable { var hobs: [HostHob] }
            return try await api.decode(Response.self, request).hobs
        }

        /// Sends a scanned link to the host's triggers and, when a page of the hob that wrote the
        /// tag (or of the hob the link points to) listens, to that page as `nfc.scanned`.
        private func scanned(_ url: URL, records: [NFCRecord]?) async {
            guard let pairing else { return }
            let router = web.bridge.router
            await send(NFCTagLink.event(url: url, records: records, host: pairing.host))
            var data: [String: JSONValue] = ["url": .string(url.absoluteString)]
            if let records { data["records"] = .array(records.map { .object(["type": .string($0.type.rawValue), "value": .string($0.value)]) }) }
            if let tag = NFCTagLink.tag(from: url, host: pairing.host) {
                let link = pairing.host.appending(path: "nfc/\(tag)")
                data["url"] = .string(link.absoluteString)
                data["tag"] = .string(tag)
                if let hob = try? await api?.nfcTagHob(url: link), router.listens("nfc.scanned", hob: hob) {
                    router.emit("nfc.scanned", data: .object(data), toHob: hob)
                    return
                }
            } else if let origin = web.linkPolicy?.hobOrigin(of: url), router.listens("nfc.scanned", origin: origin) {
                router.emit("nfc.scanned", data: .object(data), to: origin)
                return
            }
            nfcNotice = "Tag scanned."
        }

        /// Reports hobs' alarms: rings from AlarmKit's updates while the app runs, Stop and
        /// repeat only from their buttons.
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
            await send(DeviceEvent(capability: AlarmsCapability.capability, name: report.kind.rawValue, data: .object(data)))
        }

        /// Asks iOS the first time a hob sets an alarm from its page.
        func authorizeAlarms() async -> Bool {
            if alarms.isAuthorized { return true }
            await requestAlarms()
            return alarms.isAuthorized
        }
    #endif

    private func activate(_ pairing: Pairing) {
        #if os(iOS)
            SpotlightPages.shared.signedIn(to: pairing.host)
        #endif
        self.pairing = pairing
        let api = HostAPI(host: pairing.host, token: pairing.credentials.token)
        let runner = CommandRunner(log: FileCommandLog())
        runner.register(notifier, for: Notifier.capability)
        #if os(iOS)
            runner.register(NFCCapability(session: nfc, host: { [weak self] in self?.pairing?.host }), for: NFCCapability.capability)
            BackgroundCapabilities.register(on: runner, alarms: alarms, health: HealthKitReader(store: healthStore))
            runner.register(liveActivities, for: LiveActivities.capability)
            runner.register(WidgetsCapability(), for: WidgetsCapability.capability)
            runner.register(HomeKitCapability(store: homeKitStore) { [weak self] hob, method in
                await self?.approveHomeKit(hob: hob, method: method) ?? false
            }, for: HomeKitCapability.capability)
        #else
            BackgroundCapabilities.register(on: runner)
        #endif
        self.runner = runner
        let connection = DeviceConnection(
            request: api.webSocketRequest,
            hello: { [weak self] in self?.hello ?? Hello(appVersion: Self.appVersion, platform: Hello.platform, capabilities: []) },
            queue: events,
            runner: runner
        )
        connection.onUnauthorized = { [weak self] in Task { await self?.revoked(by: pairing.host) } }
        connection.isRemoved = {
            do {
                _ = try await api.describeSelf()
                return false
            } catch HostError.unauthorized {
                return true
            } catch {
                return false
            }
        }
        #if os(iOS)
            connection.onConnected = { [weak self] in Task { await self?.liveActivityTokens.reportStartToken(again: true) } }
        #endif
        connection.onPush = { [weak self] keys in self?.push.hostKeysChanged(host: pairing.host, keys: keys) }
        self.connection = connection
        web.configure(
            host: pairing.host,
            requestWebSession: { returnTo in try await api.webSession(returnTo: returnTo) },
            onUnauthorized: { [weak self] in Task { await self?.revoked(by: pairing.host) } }
        )
        #if os(iOS)
            activityWeb.configure(
                host: pairing.host,
                home: "/activity",
                requestWebSession: { returnTo in try await api.webSession(returnTo: returnTo) },
                onUnauthorized: { [weak self] in Task { await self?.revoked(by: pairing.host) } }
            )
        #endif
        Task {
            capabilities = await CapabilityStatus.current()
            connection.start()
            #if os(macOS)
                await notifier.requestAuthorization()
            #else
                // The Hobs tab says why before it asks for permission.
                notifier.register()
            #endif
            await refreshCapabilities()
            #if os(iOS)
                HobworkShortcuts.updateAppShortcutParameters()
            #endif
        }
    }

    @ObservationIgnored private var runner: CommandRunner?

    // MARK: Web bridge

    @ObservationIgnored let printers = PrinterMemory()
    @ObservationIgnored private var owner: (host: URL, person: AppInfoBridge.Person)?

    #if os(iOS)
        @ObservationIgnored private let homeKitStore = SystemHomeKitStore()
        @ObservationIgnored private var homeKitPrompting = false
        @ObservationIgnored private lazy var homeKitCommands = HomeKitCommandQueue(
            isActive: { UIApplication.shared.applicationState == .active },
            run: { [weak self] command in await self?.run(command) }
        )

        private func approveHomeKit(hob: String, method: String) async -> Bool {
            guard !homeKitPrompting else { return false }
            homeKitPrompting = true
            defer { homeKitPrompting = false }
            // Socket replay can race a notification tap and the web view mounting.
            for _ in 0 ..< 100 {
                if UIApplication.shared.applicationState == .active,
                   let presenter = web.bridgeViewController,
                   !(presenter is UIAlertController), !presenter.isBeingPresented,
                   !presenter.isBeingDismissed, presenter.presentedViewController == nil
                {
                    return await AlertPrompter().ask(
                        title: "Let “\(HobGrid.displayName(hob))” use your Home?",
                        message: HomeKitCapability.approvalMessage(for: method),
                        presenter: web
                    ) == true
                }
                do { try await Task.sleep(for: .milliseconds(100)) } catch { return false }
            }
            return false
        }
    #endif

    #if os(iOS)
        /// Selects Settings and pushes the Keys screen.
        func showKeys() {
            tab = .settings
            keysOpen = true
        }
    #endif

    private var openKeysAction: (() -> Void)? {
        #if os(iOS)
            return { [weak self] in self?.showKeys() }
        #else
            return nil
        #endif
    }

    private func registerBridge() {
        let router = web.bridge.router
        router.register(AppInfoBridge(
            deviceName: { [weak self] in self?.pairing?.credentials.name },
            person: { [weak self] in await self?.ownerOfDevice() },
            openKeys: openKeysAction
        ))
        router.register(PermissionsBridge(source: permissions))
        router.register(ClipboardBridge())
        router.register(ImageBridge())
        router.register(TextBridge())
        router.register(LocalNotificationsBridge())
        router.register(PrintBridge(memory: printers))
        router.register(ShareBridge())
        let handoff: NFCBridge.Handoff = { [weak self] hob, device, method, args in
            guard let api = self?.api else { throw HostError.unreachable("This device isn't connected to a Hobwork host") }
            return try await api.handoff(hob: hob, device: device, capability: "nfc", method: method, args: args)
        }
        let host: () -> URL? = { [weak self] in self?.pairing?.host }
        #if os(iOS)
            router.register(HapticsBridge())
            router.register(SpotlightBridge())
            router.register(HomeKitBridge(store: homeKitStore))
            router.register(CameraBridge(device: VisionKitCamera()))
            router.register(NFCBridge(session: nfc, host: host, handoff: handoff))
            router.register(AlarmsBridge(capability: AlarmsCapability(scheduler: alarms)) { [weak self] in
                await self?.authorizeAlarms() ?? false
            })
            router.register(LiveActivitiesBridge(activities: liveActivities) { [weak self] hob, op, id, args in
                guard let api = self?.api else { throw HostError.unreachable("This device isn't connected to a Hobwork host") }
                return try await api.liveActivity(hob: hob, op: op, id: id, args: args)
            })
        #else
            router.register(NFCBridge(host: host, handoff: handoff))
        #endif
    }

    /// Fetched once per pairing: owners do not change.
    private func ownerOfDevice() async -> AppInfoBridge.Person? {
        guard let pairing, let api else { return nil }
        if let owner, owner.host == pairing.host { return owner.person }
        guard let device = try? await api.describeSelf() else { return nil }
        let person = AppInfoBridge.Person(id: device.person.id, name: device.person.name)
        if self.pairing?.host == pairing.host { owner = (pairing.host, person) }
        return person
    }

    private var hello: Hello {
        Hello(
            appVersion: Self.appVersion,
            platform: Hello.platform,
            capabilities: capabilities.reported,
            push: pairing.flatMap { push.hostGrant(for: $0.host) },
            timeZone: TimeZone.current.identifier
        )
    }

    /// A late answer from a host that is no longer selected changes nothing; it is asked
    /// again when selected.
    private func revoked(by host: URL) async {
        guard pairing?.host == host else { return }
        await signOut(notice: "This device was removed from \(HostURL.name(host)). Connect again to keep using it.")
    }

    private func handle(_ response: Notifier.Response) async {
        if let path = response.path {
            #if os(macOS)
                showWindow?()
            #endif
            openLink(path)
        }
        if let command = response.command {
            #if os(iOS)
                if command.capability == HomeKitCapability.capability {
                    homeKitCommands.submit(command)
                } else {
                    await run(command)
                }
            #else
                await run(command)
            #endif
        }
        if let event = response.event { await send(event) }
    }

    /// A tapped command push. The extension already ran background commands; the command
    /// log answers those again, which is harmless since the host keeps the first result.
    private func run(_ command: DeviceCommand) async {
        guard let runner, let api else { return }
        #if os(iOS)
            // The person just tapped the prompt, so this is the moment to ask.
            if command.capability == AlarmsCapability.capability, !alarms.isAuthorized {
                await requestAlarms()
            }
        #endif
        let outcome = await runner.run(command)
        #if os(iOS)
            if let followUp = AlarmFollowUp.after(command, outcome: outcome, deviceName: DeviceModel.name) {
                alarmProblem = followUp.problem
                sheet = .alarms
            }
        #endif
        guard let outcome else { return }
        try? await api.send(DeviceCallResult(id: command.id, outcome: outcome.result))
    }
}
