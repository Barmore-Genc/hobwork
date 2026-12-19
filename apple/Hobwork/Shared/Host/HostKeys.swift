import Foundation

extension HostAPI {
    func keys() async throws -> [HostKey] {
        struct Response: Decodable { var secrets: [HostKey] }
        return try await decode(Response.self, request(method: "GET", path: "api/devices/secrets")).secrets
    }

    /// `nil` when the key has no check address.
    func testKey(_ id: Int) async throws -> HostKey? {
        struct Result: Decodable { var tested: Bool }
        let result = try await decode(Result.self, request(method: "POST", path: "api/devices/secrets/\(id)/test"))
        return result.tested ? try await keys().first { $0.id == id } : nil
    }

    func removeKey(_ id: Int, force: Bool) async throws {
        var removal = request(method: "DELETE", path: "api/devices/secrets/\(id)")
        if force, let url = removal.url { removal.url = URL(string: url.absoluteString + "?force=true") }
        _ = try await send(removal)
    }
}
