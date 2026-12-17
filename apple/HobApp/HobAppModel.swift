import Foundation
import Observation
import UIKit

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

    @ObservationIgnored let web = WebController()
    @ObservationIgnored private let nfc = CoreNFCTagSession()
    @ObservationIgnored private let printers = PrinterMemory()
    @ObservationIgnored private var owner: AppInfoBridge.Person?

    init(bundle: Bundle = .main) {
        let info = bundle.infoDictionary ?? [:]
        hob = info["HobworkHob"] as? String ?? ""
        name = info["CFBundleDisplayName"] as? String ?? info["CFBundleName"] as? String ?? hob
        registerBridge()
        reload()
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
            if pairing != nil {
                pairing = nil
                Task { await web.reset() }
            }
            return
        }
        let next = Pairing(host: stored.host, credentials: stored.credentials)
        guard next != pairing else { return }
        pairing = next
        owner = nil
        let api = HostAPI(host: next.host, token: next.credentials.token, client: hob)
        web.configure(
            host: next.host,
            home: home,
            requestWebSession: { returnTo in try await api.webSession(returnTo: returnTo) },
            onUnauthorized: { [weak self] in self?.unauthorized() }
        )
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
    }

    /// A link to this hob's origin (a tag, a QR code, a link elsewhere) goes to an open page
    /// that listens for it, or loads. Links to anything else go to whatever app owns them.
    func open(_ url: URL) {
        guard pairing != nil, let policy = web.linkPolicy else { return }
        guard let origin = policy.hobOrigin(of: url), origin.hob == hob else {
            UIApplication.shared.open(url)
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

    /// The page's native features that work in an app without a socket or pushes. Alarms,
    /// Live Activities and Apple Home stay in the Hobwork app; pages already check
    /// `native.has(...)` and fall back.
    private func registerBridge() {
        let router = web.bridge.router
        router.register(AppInfoBridge(
            deviceName: { [weak self] in self?.pairing?.credentials.name },
            person: { [weak self] in await self?.ownerOfDevice() }
        ))
        router.register(ClipboardBridge())
        router.register(LocalNotificationsBridge())
        router.register(PrintBridge(memory: printers))
        router.register(ShareBridge())
        router.register(HapticsBridge())
        router.register(CameraBridge(device: VisionKitCamera()))
        let handoff: NFCBridge.Handoff = { [weak self] hob, device, method, args in
            guard let api = self?.api else { throw HostError.unreachable("This device isn't connected to a Hobwork host") }
            return try await api.handoff(hob: hob, device: device, capability: "nfc", method: method, args: args)
        }
        router.register(NFCBridge(session: nfc, host: { [weak self] in self?.pairing?.host }, handoff: handoff))
    }

    private func ownerOfDevice() async -> AppInfoBridge.Person? {
        if let owner { return owner }
        guard let device = try? await api?.describeSelf() else { return nil }
        let person = AppInfoBridge.Person(id: device.person.id, name: device.person.name)
        owner = person
        return person
    }
}
