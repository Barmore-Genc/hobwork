import CryptoKit
import Foundation
import Security

/// Which app's push state this process keeps. A hob's own app (`HobApp`) and its
/// notification service extension name their hob in Info.plist (`HobworkHob`); they share
/// the app group and Keychain group with the Hobwork app, so their relay registration,
/// grants and files go under their own names.
enum PushSpace {
    /// The hob of a hob app, nil in the Hobwork app and its extensions.
    static let hob: String? = hob(info: Bundle.main.infoDictionary)

    static func hob(info: [String: Any]?) -> String? {
        (info?["HobworkHob"] as? String).flatMap { $0.isEmpty ? nil : $0 }
    }

    /// `relay-proof.json`, or `hob-spools-relay-proof.json` in the Spools app.
    static func name(_ base: String, hob: String? = PushSpace.hob) -> String {
        hob.map { "hob-\($0)-\(base)" } ?? base
    }

    /// The bundle ID a hob app registers with the relay as, nil for the Hobwork app.
    static var relayApp: String? {
        guard hob != nil, let id = Bundle.main.bundleIdentifier else { return nil }
        // The extension's ID is the app's with `.NotificationService` added.
        return id.hasSuffix(".NotificationService") ? String(id.dropLast(".NotificationService".count)) : id
    }
}

/// The push keys a host sends at pairing and after every `hello`.
struct HostPushKeys: Codable, Equatable, Sendable {
    var relay: String
    /// Ed25519, raw 32 bytes in standard base64.
    var signingKey: String
    /// X25519, raw 32 bytes in standard base64.
    var encryptionKey: String
    var keyId: String
}

/// What the host gets in `hello` and `PUT /api/devices/push`: the grant ID and this
/// pairing's X25519 public key.
struct HostPushGrant: Codable, Equatable, Sendable {
    var grant: String
    var key: String
}

/// This device's single registration with the relay, for all pairings.
struct StoredRelayRegistration: Codable, Equatable, Sendable {
    var id: String
    var secret: String
    /// Set for a registration App Attest vouched for.
    var attestKeyId: String?
    /// The APNs token last sent, in hex.
    var token: String
    var environment: PushEnvironment
    var status: RelayRegistrationStatus
    /// The hob app's bundle ID it was made for, nil for the Hobwork app. A relay older than
    /// hob apps ignored it and registered the hob app as the Hobwork app.
    var app: String?

    var auth: RelayAuth {
        RelayAuth(id: id, secret: secret, attestKeyId: attestKeyId)
    }
}

/// Push state for one pairing with a host.
struct PushPairing: Codable, Equatable, Sendable {
    struct Grant: Codable, Equatable, Sendable {
        var id: String
        var expiresAt: Date
        /// The host signing key the grant is for.
        var signingKey: String
    }

    var host: URL
    /// Random, so it says nothing about the host.
    var pairingId: String
    /// X25519, raw.
    var privateKey: Data
    var keys: HostPushKeys
    /// Encryption keys the host used before, by key ID, so pushes in flight while it
    /// changes keys still open.
    var previousKeys: [String: String] = [:]
    var grant: Grant?

    init(host: URL, keys: HostPushKeys) {
        self.host = host
        pairingId = Base64URL.encode(randomBytes(16))
        privateKey = Curve25519.KeyAgreement.PrivateKey().rawRepresentation
        self.keys = keys
    }

    var agreementKey: Curve25519.KeyAgreement.PrivateKey? {
        try? Curve25519.KeyAgreement.PrivateKey(rawRepresentation: privateKey)
    }

    /// The app's public key for this pairing, as the host gets it.
    var appKey: String {
        agreementKey?.publicKey.rawRepresentation.base64EncodedString() ?? ""
    }

    var hostGrant: HostPushGrant? {
        grant.map { HostPushGrant(grant: $0.id, key: appKey) }
    }

    func encryptionKey(for keyId: String) -> Data? {
        let key = keyId == keys.keyId ? keys.encryptionKey : previousKeys[keyId]
        return key.flatMap { Data(base64Encoded: $0) }
    }

    /// Takes keys the host sent. Returns whether the signing key changed, which needs a new grant.
    mutating func update(_ new: HostPushKeys) -> Bool {
        guard new != keys else { return false }
        if new.keyId != keys.keyId {
            previousKeys = [keys.keyId: keys.encryptionKey]
        }
        let signingChanged = new.signingKey != keys.signingKey
        keys = new
        return signingChanged
    }
}

/// What opens the sealed pushes of one pairing.
struct PushOpeningKeys: Codable, Equatable, Sendable {
    var grant: String
    /// The app's X25519 private key, raw.
    var privateKey: Data
    /// The host's encryption keys in standard base64, by key ID.
    var hostKeys: [String: String]

    init?(_ pairing: PushPairing) {
        guard let grant = pairing.grant?.id else { return nil }
        self.grant = grant
        privateKey = pairing.privateKey
        hostKeys = pairing.previousKeys.merging([pairing.keys.keyId: pairing.keys.encryptionKey]) { _, current in current }
    }

    var agreementKey: Curve25519.KeyAgreement.PrivateKey? {
        try? Curve25519.KeyAgreement.PrivateKey(rawRepresentation: privateKey)
    }

    func encryptionKey(for keyId: String) -> Data? {
        hostKeys[keyId].flatMap { Data(base64Encoded: $0) }
    }
}

/// Keychain items of one service, behind a protocol so tests keep them in memory.
protocol SecretItems: Sendable {
    func load(_ account: String) -> Data?
    func save(_ data: Data, account: String) throws
    func delete(_ account: String)
    func all() -> [(account: String, data: Data)]
}

struct KeychainItems: SecretItems {
    var service: String
    var accessGroup: String? = AppGroup.identifier

    func load(_ account: String) -> Data? {
        var query = baseQuery(account: account)
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        var result: AnyObject?
        guard SecItemCopyMatching(query as CFDictionary, &result) == errSecSuccess else { return nil }
        return result as? Data
    }

    func save(_ data: Data, account: String) throws {
        delete(account)
        var query = baseQuery(account: account)
        query[kSecValueData as String] = data
        // Pushes are opened while the phone is locked.
        query[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        let status = SecItemAdd(query as CFDictionary, nil)
        guard status == errSecSuccess else { throw KeychainError(status: status) }
    }

    func delete(_ account: String) {
        SecItemDelete(baseQuery(account: account) as CFDictionary)
    }

    func all() -> [(account: String, data: Data)] {
        var query = baseQuery(account: nil)
        query[kSecReturnData as String] = true
        query[kSecReturnAttributes as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitAll
        var result: AnyObject?
        guard SecItemCopyMatching(query as CFDictionary, &result) == errSecSuccess,
              let items = result as? [[String: Any]]
        else { return [] }
        return items.compactMap { item in
            guard let account = item[kSecAttrAccount as String] as? String, let data = item[kSecValueData as String] as? Data else { return nil }
            return (account, data)
        }
    }

    private func baseQuery(account: String?) -> [String: Any] {
        var query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecUseDataProtectionKeychain as String: true,
        ]
        if let account { query[kSecAttrAccount as String] = account }
        if let accessGroup { query[kSecAttrAccessGroup as String] = accessGroup }
        return query
    }
}

final class MemoryItems: SecretItems, @unchecked Sendable {
    private let lock = NSLock()
    private var items: [String: Data] = [:]

    func load(_ account: String) -> Data? { lock.withLock { items[account] } }
    func save(_ data: Data, account: String) throws { lock.withLock { items[account] = data } }
    func delete(_ account: String) { lock.withLock { _ = items.removeValue(forKey: account) } }
    func all() -> [(account: String, data: Data)] { lock.withLock { items.map { ($0.key, $0.value) } } }
}

/// The relay registration and the push state of each pairing, in the Keychain under the
/// app group's access group, since the notification service extension opens pushes
/// with the pairing keys.
struct PushStore: Sendable {
    private static let registrationAccount = "registration"
    private static let pairingPrefix = "pairing:"

    var items: any SecretItems
    /// A copy of each pairing's opening keys, by host, in the app group. iOS sandboxes the
    /// widget extension away from the Keychain while it decodes a Live Activity.
    var openingKeysFile: SharedFile<[String: PushOpeningKeys]>?

    init() {
        self.init(
            items: KeychainItems(service: PushSpace.hob.map { "dev.bgenc.hobwork.push.hob.\($0)" } ?? "dev.bgenc.hobwork.push"),
            openingKeysFile: SharedFile(name: PushSpace.name("push-opening-keys.json"), empty: [:])
        )
    }

    init(items: any SecretItems, openingKeysFile: SharedFile<[String: PushOpeningKeys]>? = nil) {
        self.items = items
        self.openingKeysFile = openingKeysFile
    }

    func registration() -> StoredRelayRegistration? {
        items.load(Self.registrationAccount).flatMap { try? JSONDecoder().decode(StoredRelayRegistration.self, from: $0) }
    }

    func save(_ registration: StoredRelayRegistration) throws {
        try items.save(JSONEncoder().encode(registration), account: Self.registrationAccount)
    }

    func removeRegistration() {
        items.delete(Self.registrationAccount)
    }

    func pairing(for host: URL) -> PushPairing? {
        items.load(Self.pairingPrefix + host.absoluteString).flatMap { try? JSONDecoder().decode(PushPairing.self, from: $0) }
    }

    func pairings() -> [PushPairing] {
        items.all()
            .filter { $0.account.hasPrefix(Self.pairingPrefix) }
            .compactMap { try? JSONDecoder().decode(PushPairing.self, from: $0.data) }
            .sorted { $0.host.absoluteString < $1.host.absoluteString }
    }

    func pairing(grant: String) -> PushPairing? {
        pairings().first { $0.grant?.id == grant }
    }

    func save(_ pairing: PushPairing) throws {
        try items.save(JSONEncoder().encode(pairing), account: Self.pairingPrefix + pairing.host.absoluteString)
        copyOpeningKeys(PushOpeningKeys(pairing), for: pairing.host)
    }

    func removePairing(for host: URL) {
        items.delete(Self.pairingPrefix + host.absoluteString)
        copyOpeningKeys(nil, for: host)
    }

    /// The keys for a grant, from the Keychain, else from the app group's copy.
    func openingKeys(grant: String) -> PushOpeningKeys? {
        pairing(grant: grant).flatMap(PushOpeningKeys.init)
            ?? openingKeysFile?.read().values.first { $0.grant == grant }
    }

    /// Copies the keys of pairings stored before there was a copy. It removes none, since
    /// a Keychain that can't be read looks like one without pairings.
    func copyAllOpeningKeys() {
        for pairing in pairings() {
            copyOpeningKeys(PushOpeningKeys(pairing), for: pairing.host)
        }
    }

    private func copyOpeningKeys(_ keys: PushOpeningKeys?, for host: URL) {
        guard let file = openingKeysFile else { return }
        file.update { $0[host.absoluteString] = keys }
        var url = file.url
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try? url.setResourceValues(values)
    }
}

/// The nonce of the last ownership proof push, which the extension writes and the app
/// sends when the extension could not.
struct ProofNotice: Codable, Equatable, Sendable {
    var nonce: String
    var receivedAt: Date
    /// The extension already sent it and the relay took it.
    var confirmed = false
}

enum ProofInbox {
    static let file = SharedFile<ProofNotice?>(name: PushSpace.name("relay-proof.json"), empty: nil)
}

/// IDs of notifications and commands this device already handled, so a push repeating
/// one is dropped.
struct HandledPushLog: Sendable {
    /// APNs keeps a push at most a day by default; commands expire after 10 minutes.
    static let retention: TimeInterval = 24 * 60 * 60

    let file: SharedFile<[String: Date]>

    init(file: SharedFile<[String: Date]> = SharedFile(name: PushSpace.name("handled-pushes.json"), empty: [:])) {
        self.file = file
    }

    /// Records the ID and returns whether it was new.
    @discardableResult
    func claim(_ id: String, now: Date = .now) -> Bool {
        file.update { entries in
            entries = entries.filter { now.timeIntervalSince($0.value) < Self.retention }
            guard entries[id] == nil else { return false }
            entries[id] = now
            return true
        }
    }

    func contains(_ id: String) -> Bool {
        file.read()[id] != nil
    }
}
