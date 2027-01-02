import Foundation

enum HostURL {
    /// The address as a person reads it, without the `https://` every host has.
    static func name(_ host: URL) -> String {
        let address = host.absoluteString
        return address.hasPrefix("https://") ? String(address.dropFirst(8)) : address
    }

    enum Invalid: Error, Equatable, LocalizedError {
        case malformed
        case insecure

        var errorDescription: String? {
            switch self {
            case .malformed: "Enter the address of your Hobwork host, for example hobwork.example.com."
            case .insecure: "Use https. Plain http only works for local addresses such as localhost, .local names and IP addresses."
            }
        }
    }

    /// Turns what someone typed into the host's origin: https unless they wrote http,
    /// without path, query or trailing slash.
    static func normalize(_ input: String) throws(Invalid) -> URL {
        var text = input.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { throw .malformed }
        if !text.contains("://") { text = "https://" + text }
        guard var components = URLComponents(string: text),
              let scheme = components.scheme?.lowercased(), ["http", "https"].contains(scheme),
              let host = components.host?.lowercased(), !host.isEmpty
        else { throw .malformed }
        if scheme == "http", !isLocal(host) { throw .insecure }
        components.scheme = scheme
        components.host = host
        components.path = ""
        components.query = nil
        components.fragment = nil
        components.user = nil
        components.password = nil
        guard let url = components.url else { throw .malformed }
        return url
    }

    static func isLocal(_ host: String) -> Bool {
        let host = host.trimmingCharacters(in: CharacterSet(charactersIn: "[]")).lowercased()
        if host == "localhost" || host.hasSuffix(".localhost") || host.hasSuffix(".local") { return true }
        if host.contains(":") { return isPrivateIPv6(host) }
        if insecureHTTPDomains.contains(where: { host == $0 || host.hasSuffix("." + $0) }) { return true }
        let parts = host.split(separator: ".", omittingEmptySubsequences: false)
        let bytes = parts.compactMap { UInt8($0) }
        return parts.count == 4 && bytes.count == 4 && isPrivateIPv4(bytes)
    }

    /// Loopback, private, link-local, and the shared range that VPNs such as Tailscale use.
    private static func isPrivateIPv4(_ bytes: [UInt8]) -> Bool {
        switch (bytes[0], bytes[1]) {
        case (10, _), (127, _), (192, 168), (169, 254): true
        case (172, 16 ... 31), (100, 64 ... 127): true
        default: false
        }
    }

    /// Loopback, link-local (`fe80::/10`) and unique local (`fc00::/7`).
    private static func isPrivateIPv6(_ host: String) -> Bool {
        if host == "::1" { return true }
        guard let first = host.split(separator: ":").first, first.count == 4, let group = UInt16(first, radix: 16) else { return false }
        return group & 0xFFC0 == 0xFE80 || group & 0xFE00 == 0xFC00
    }

    /// Domains App Transport Security lets this build reach over plain http. Debug builds add
    /// development hosts here (HOBWORK_INSECURE_HTTP_DOMAINS); Release only has localhost.
    static let insecureHTTPDomains: [String] = {
        let ats = Bundle.main.object(forInfoDictionaryKey: "NSAppTransportSecurity") as? [String: Any]
        let domains = ats?["NSExceptionDomains"] as? [String: [String: Any]] ?? [:]
        return domains.compactMap { name, settings in
            settings["NSExceptionAllowsInsecureHTTPLoads"] as? Bool == true && settings["NSIncludesSubdomains"] as? Bool == true
                ? name.lowercased()
                : nil
        }
    }()

    static func webSocketURL(for host: URL, path: String) -> URL {
        var components = URLComponents(url: host.appending(path: path), resolvingAgainstBaseURL: false)!
        components.scheme = components.scheme == "http" ? "ws" : "wss"
        return components.url!
    }
}

enum HostError: Error, Equatable, LocalizedError {
    case notHobwork
    case unreachable(String)
    /// The device token was rejected: the device was removed on the host.
    case unauthorized
    /// The device's owner may not sign in to the host right now (403 `not_allowed`).
    /// The token works again once they are allowed back.
    case ownerNotAllowed
    case failed(status: Int, message: String?)

    var errorDescription: String? {
        switch self {
        case .notHobwork: "The host sent an answer this app does not understand."
        case let .unreachable(reason): reason
        case .unauthorized: "This device is no longer paired with the host."
        case .ownerNotAllowed: "Your account can't sign in to this host right now. Ask the person who runs it to add you back."
        case let .failed(status, message): message ?? "The host answered with HTTP \(status)."
        }
    }
}

struct DeviceCredentials: Codable, Equatable, Sendable {
    var deviceId: Int
    /// The name projects use for this device, as approved on the host.
    var name: String
    var token: String
}

struct DeviceSelf: Decodable, Equatable, Sendable {
    struct Person: Decodable, Equatable, Sendable {
        var id: Int
        var name: String
    }

    var id: Int
    var name: String
    var person: Person
}

/// The token exchange's answer: the credentials and the host's push keys.
struct PairingExchange: Decodable, Equatable, Sendable {
    var credentials: DeviceCredentials
    var push: HostPushKeys?

    private enum CodingKeys: String, CodingKey {
        case push
    }

    init(credentials: DeviceCredentials, push: HostPushKeys?) {
        self.credentials = credentials
        self.push = push
    }

    init(from decoder: Decoder) throws {
        credentials = try DeviceCredentials(from: decoder)
        push = try decoder.container(keyedBy: CodingKeys.self).decodeIfPresent(HostPushKeys.self, forKey: .push)
    }
}

/// The host's HTTP endpoints for devices.
struct HostAPI: Sendable {
    let host: URL
    var token: String?
    var session: URLSession = .shared
    /// The hob a hob app shows (see `HobApp/`). Its web session is kept apart from the
    /// Hobwork app's on the same device, so signing one in does not sign the other out.
    var client: String? = nil

    /// Checks that the address is a Hobwork host this app can talk to.
    func probe() async throws(HostProbeError) -> HostInfo {
        let data: Data
        let response: URLResponse
        do {
            (data, response) = try await session.data(for: request(method: "GET", path: ".well-known/hobwork"))
        } catch {
            throw HostProbeError(error)
        }
        return try HostInfo.parse(status: (response as? HTTPURLResponse)?.statusCode ?? 0, data: data)
    }

    func exchange(code: String, verifier: String) async throws -> PairingExchange {
        try await decode(PairingExchange.self, exchangeRequest(code: code, verifier: verifier))
    }

    /// A one-time URL that signs the web view in and then opens `returnTo`.
    func webSession(returnTo: String) async throws -> URL {
        struct Response: Decodable { var url: String }
        let response = try await decode(Response.self, webSessionRequest(returnTo: returnTo))
        guard let url = URL(string: response.url, relativeTo: host)?.absoluteURL else { throw HostError.notHobwork }
        return url
    }

    /// Tells the host this pairing's relay grant, or that there is none.
    func updatePush(_ grant: HostPushGrant?) async throws {
        _ = try await send(pushRequest(grant))
    }

    func send(_ event: DeviceEvent) async throws {
        _ = try await send(eventRequest(event))
    }

    /// Answers a command outside the socket. The host ignores all but the first result.
    func send(_ result: DeviceCallResult) async throws {
        _ = try await send(resultRequest(result))
    }

    /// This device and its owner, as the host knows them.
    func describeSelf() async throws -> DeviceSelf {
        try await decode(DeviceSelf.self, request(method: "GET", path: "api/devices/self"))
    }

    /// Runs a command on another device of the same person, such as an NFC write from an iPad
    /// on their iPhone, and returns `{ ok, device?, value? | error? }` once that device answered.
    func handoff(hob: String, device: String, capability: String, method: String, args: JSONValue) async throws -> JSONValue {
        try await decode(JSONValue.self, handoffRequest(hob: hob, device: device, capability: capability, method: method, args: args))
    }

    func handoffRequest(hob: String, device: String, capability: String, method: String, args: JSONValue) -> URLRequest {
        var request = request(method: "POST", path: "api/devices/handoff", body: JSONValue.object([
            "hob": .string(hob), "device": .string(device), "capability": .string(capability),
            "method": .string(method), "args": args,
        ]))
        // The host waits up to two minutes for the other device's person to tap and hold a tag.
        request.timeoutInterval = 150
        return request
    }

    /// The hob that wrote a Hobwork tag of this host, or nil for other links.
    func nfcTagHob(url: URL) async throws -> String? {
        struct Response: Decodable { var hob: String }
        do {
            return try await decode(Response.self, request(method: "POST", path: "api/devices/nfc/lookup", body: ["url": url.absoluteString])).hob
        } catch HostError.failed(status: 404, _) {
            return nil
        }
    }

    /// Removes this device from the host, as removing it in the web UI does.
    func removeDevice() async throws {
        _ = try await send(removeRequest)
    }

    var removeRequest: URLRequest {
        request(method: "DELETE", path: "api/devices/self")
    }

    func exchangeRequest(code: String, verifier: String) -> URLRequest {
        request(method: "POST", path: "api/devices/token", body: ["code": code, "codeVerifier": verifier])
    }

    func webSessionRequest(returnTo: String) -> URLRequest {
        var body = ["returnTo": returnTo]
        if let client { body["app"] = client }
        return request(method: "POST", path: "api/devices/web-session", body: body)
    }

    func pushRequest(_ grant: HostPushGrant?) -> URLRequest {
        var body: [String: JSONValue] = grant.map { ["grant": .string($0.grant), "key": .string($0.key)] } ?? ["grant": .null]
        // A hob app's grant gets that hob's notifications.
        if let client { body["app"] = .string(client) }
        return request(method: "PUT", path: "api/devices/push", body: JSONValue.object(body))
    }

    /// The host's push keys, for a hob app, which has no socket to get them on. Nil when the
    /// host sends no pushes.
    func pushKeys() async throws -> HostPushKeys? {
        struct Response: Decodable { var push: HostPushKeys? }
        let data = try await send(request(method: "GET", path: "api/devices/push"))
        return try JSONDecoder().decode(Response.self, from: data).push
    }

    func eventRequest(_ event: DeviceEvent) -> URLRequest {
        var body: [String: JSONValue] = ["capability": .string(event.capability), "name": .string(event.name), "data": event.data]
        // A hob app's Live Activity tokens are kept apart from the Hobwork app's.
        if let client { body["app"] = .string(client) }
        return request(method: "POST", path: "api/devices/events", body: JSONValue.object(body))
    }

    /// A hob's icon as PNG, which notifications show as the sender's picture. Nil when the
    /// hob has no rendered icon or the host does not answer within a few seconds.
    func hobIcon(_ hob: String) async -> Data? {
        var request = request(method: "GET", path: "api/devices/icons/\(hob)")
        // The largest rendered icon: the Watch and the expanded notification draw it big.
        request.url?.append(queryItems: [URLQueryItem(name: "size", value: "512")])
        request.timeoutInterval = 5
        request.setValue("image/png", forHTTPHeaderField: "Accept")
        guard let (data, response) = try? await session.data(for: request),
              (response as? HTTPURLResponse)?.statusCode == 200, !data.isEmpty
        else { return nil }
        return data
    }

    func resultRequest(_ result: DeviceCallResult) -> URLRequest {
        request(method: "POST", path: "api/devices/results", body: result)
    }

    var webSocketRequest: URLRequest {
        var request = URLRequest(url: HostURL.webSocketURL(for: host, path: "api/devices/ws"))
        if let token { request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization") }
        return request
    }

    func request(method: String, path: String, body: (any Encodable)? = nil) -> URLRequest {
        var request = URLRequest(url: host.appending(path: path))
        request.httpMethod = method
        request.timeoutInterval = 15
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        if let body {
            request.httpBody = try? JSONEncoder().encode(body)
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        }
        if let token { request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization") }
        return request
    }

    private func load(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        do {
            let (data, response) = try await session.data(for: request)
            guard let http = response as? HTTPURLResponse else { throw HostError.notHobwork }
            return (data, http)
        } catch let error as HostError {
            throw error
        } catch {
            throw HostError.unreachable(HostProbeError(error).errorDescription ?? error.localizedDescription)
        }
    }

    /// Only the host's own answer for a device it does not know. A proxy or sign-in page in
    /// front of the host also answers 401, and that must not wipe the pairing.
    static func refusesDevice(_ body: Data) -> Bool {
        (try? JSONDecoder().decode(JSONValue.self, from: body))?["error"]?.stringValue?.hasPrefix("Send a device token") == true
    }

    func send(_ request: URLRequest) async throws -> Data {
        let (data, response) = try await load(request)
        switch response.statusCode {
        case 200 ..< 300: return data
        case 401 where token != nil && Self.refusesDevice(data): throw HostError.unauthorized
        default:
            let message = (try? JSONDecoder().decode(JSONValue.self, from: data))?["error"]?.stringValue
            if response.statusCode == 403, message == "not_allowed" { throw HostError.ownerNotAllowed }
            throw HostError.failed(status: response.statusCode, message: message)
        }
    }

    func decode<T: Decodable>(_ type: T.Type, _ request: URLRequest) async throws -> T {
        let data = try await send(request)
        do {
            return try JSONDecoder().decode(type, from: data)
        } catch {
            throw HostError.notHobwork
        }
    }
}
