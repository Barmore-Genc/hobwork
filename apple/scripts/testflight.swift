// After an upload: waits until App Store Connect has processed the build, then sets its
// "What to Test" notes. Groups with access to all builds (Household) get it on their own.
//
//   xcrun swift scripts/testflight.swift <bundle id> <build number> [notes]
//
// Signs in with an App Store Connect API key from ASC_KEY_ID, ASC_ISSUER_ID and
// ASC_PRIVATE_KEY_PATH (see README, "TestFlight").

import CryptoKit
import Foundation

func fail(_ message: String) -> Never {
    FileHandle.standardError.write(Data("testflight: \(message)\n".utf8))
    exit(1)
}

let args = CommandLine.arguments
guard args.count >= 3 else { fail("usage: testflight.swift <bundle id> <build number> [notes]") }
let bundleID = args[1]
let buildNumber = args[2]
let notes = args.count > 3 ? args[3] : ""

let env = ProcessInfo.processInfo.environment
guard let keyID = env["ASC_KEY_ID"], let issuerID = env["ASC_ISSUER_ID"],
      let keyPath = env["ASC_PRIVATE_KEY_PATH"] else {
    fail("set ASC_KEY_ID, ASC_ISSUER_ID and ASC_PRIVATE_KEY_PATH")
}
guard let pem = try? String(contentsOfFile: keyPath, encoding: .utf8),
      let key = try? P256.Signing.PrivateKey(pemRepresentation: pem) else {
    fail("can't read the key at \(keyPath)")
}

func base64URL(_ data: Data) -> String {
    data.base64EncodedString().replacingOccurrences(of: "+", with: "-")
        .replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
}

// Tokens last at most 20 minutes, so make a new one for each request.
func token() -> String {
    let now = Int(Date().timeIntervalSince1970)
    let header = #"{"alg":"ES256","kid":"\#(keyID)","typ":"JWT"}"#
    let claims = #"{"iss":"\#(issuerID)","iat":\#(now),"exp":\#(now + 600),"aud":"appstoreconnect-v1"}"#
    let input = base64URL(Data(header.utf8)) + "." + base64URL(Data(claims.utf8))
    let signature = try! key.signature(for: Data(input.utf8)).rawRepresentation
    return input + "." + base64URL(signature)
}

func call(_ method: String, _ path: String, body: [String: Any]? = nil) async -> [String: Any] {
    var request = URLRequest(url: URL(string: "https://api.appstoreconnect.apple.com" + path)!)
    request.httpMethod = method
    request.setValue("Bearer \(token())", forHTTPHeaderField: "Authorization")
    if let body {
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try! JSONSerialization.data(withJSONObject: body)
    }
    guard let (data, response) = try? await URLSession.shared.data(for: request) else {
        fail("\(method) \(path): no response")
    }
    let status = (response as! HTTPURLResponse).statusCode
    guard (200..<300).contains(status) else {
        fail("\(method) \(path): HTTP \(status) \(String(decoding: data, as: UTF8.self))")
    }
    return (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] ?? [:]
}

func items(_ response: [String: Any]) -> [[String: Any]] { response["data"] as? [[String: Any]] ?? [] }
func attributes(_ item: [String: Any]) -> [String: Any] { item["attributes"] as? [String: Any] ?? [:] }

// Bundle ids are letters, digits, dots and hyphens; App Store Connect doesn't match an encoded dot.
let query = bundleID.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed.subtracting(CharacterSet(charactersIn: "&=+")))!
guard let appID = items(await call("GET", "/v1/apps?filter[bundleId]=\(query)&fields[apps]=bundleId"))
    .first(where: { attributes($0)["bundleId"] as? String == bundleID })?["id"] as? String else {
    fail("no app with bundle id \(bundleID) on App Store Connect")
}

// The build shows up a few minutes after the upload and takes a while longer to process.
print("Waiting for App Store Connect to process build \(buildNumber)...")
let deadline = Date().addingTimeInterval(45 * 60)
var buildID = ""
var lastState = ""
while true {
    let builds = items(await call("GET", "/v1/builds?filter[app]=\(appID)&filter[version]=\(buildNumber)"
        + "&fields[builds]=processingState"))
    if let build = builds.first {
        buildID = build["id"] as! String
        let state = attributes(build)["processingState"] as? String ?? ""
        if state != lastState { print("  \(state)"); lastState = state }
        if state == "VALID" { break }
        if state == "FAILED" || state == "INVALID" { fail("App Store Connect marked build \(buildNumber) \(state)") }
    }
    // An upload App Store Connect rejects never becomes a build; its upload record says why.
    if buildID.isEmpty {
        let uploads = items(await call("GET", "/v1/apps/\(appID)/buildUploads?limit=20"))
        if let upload = uploads.first(where: { attributes($0)["cfBundleVersion"] as? String == buildNumber }),
           let state = attributes(upload)["state"] as? [String: Any], state["state"] as? String == "FAILED" {
            let errors = (state["errors"] as? [[String: Any]] ?? []).compactMap { $0["description"] as? String }
            fail("App Store Connect rejected build \(buildNumber):\n- " + errors.joined(separator: "\n- "))
        }
    }
    if Date() > deadline { fail("build \(buildNumber) is still not processed after 45 minutes; check App Store Connect") }
    try await Task.sleep(for: .seconds(30))
}

if !notes.isEmpty {
    let localizations = items(await call("GET", "/v1/builds/\(buildID)/betaBuildLocalizations"))
    if let existing = localizations.first(where: { attributes($0)["locale"] as? String == "en-US" }) ?? localizations.first {
        let id = existing["id"] as! String
        _ = await call("PATCH", "/v1/betaBuildLocalizations/\(id)", body: ["data": [
            "type": "betaBuildLocalizations", "id": id, "attributes": ["whatsNew": notes]]])
    } else {
        _ = await call("POST", "/v1/betaBuildLocalizations", body: ["data": [
            "type": "betaBuildLocalizations", "attributes": ["locale": "en-US", "whatsNew": notes],
            "relationships": ["build": ["data": ["type": "builds", "id": buildID]]]]])
    }
    print("Set the What to Test notes.")
}

let groups = items(await call("GET", "/v1/apps/\(appID)/betaGroups?fields[betaGroups]=name,hasAccessToAllBuilds"))
    .filter { attributes($0)["hasAccessToAllBuilds"] as? Bool == true }
    .compactMap { attributes($0)["name"] as? String }
print("Build \(buildNumber) is ready in TestFlight" + (groups.isEmpty ? "." : " for \(groups.joined(separator: ", "))."))
