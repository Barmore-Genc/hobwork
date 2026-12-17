// Gives a hob app the same TestFlight group as Hobwork: an internal group with access to every
// build, named like Hobwork's ("Household"), and tries to add Hobwork's testers to it. Testers
// it cannot add are named, to be invited on the website.
// Run once per hob app, after its App Store Connect record exists. Running it again is safe.
//
//   xcrun swift scripts/testflight-group.swift <bundle id>
//
// Signs in with the App Store Connect key in `.env` (see README, "TestFlight").

import CryptoKit
import Foundation

func fail(_ message: String) -> Never {
    FileHandle.standardError.write(Data("testflight: \(message)\n".utf8))
    exit(1)
}

let args = CommandLine.arguments
guard args.count == 2 else { fail("usage: testflight-group.swift <bundle id>") }
let bundleID = args[1]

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

func send(_ method: String, _ path: String, body: [String: Any]) async -> (Int, Data) {
    var request = URLRequest(url: URL(string: "https://api.appstoreconnect.apple.com" + path)!)
    request.httpMethod = method
    request.setValue("Bearer \(token())", forHTTPHeaderField: "Authorization")
    request.setValue("application/json", forHTTPHeaderField: "Content-Type")
    request.httpBody = try! JSONSerialization.data(withJSONObject: body)
    guard let (data, response) = try? await URLSession.shared.data(for: request) else { fail("\(method) \(path): no response") }
    return ((response as! HTTPURLResponse).statusCode, data)
}

func items(_ response: [String: Any]) -> [[String: Any]] { response["data"] as? [[String: Any]] ?? [] }
func attributes(_ item: [String: Any]) -> [String: Any] { item["attributes"] as? [String: Any] ?? [:] }

func appID(_ bundleID: String) async -> String {
    let query = bundleID.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed.subtracting(CharacterSet(charactersIn: "&=+")))!
    guard let id = items(await call("GET", "/v1/apps?filter[bundleId]=\(query)&fields[apps]=bundleId"))
        .first(where: { attributes($0)["bundleId"] as? String == bundleID })?["id"] as? String else {
        fail("no app with bundle id \(bundleID) on App Store Connect; make its record first")
    }
    return id
}

func allBuildsGroup(_ app: String) async -> [String: Any]? {
    items(await call("GET", "/v1/apps/\(app)/betaGroups?fields[betaGroups]=name,isInternalGroup,hasAccessToAllBuilds"))
        .first { attributes($0)["isInternalGroup"] as? Bool == true && attributes($0)["hasAccessToAllBuilds"] as? Bool == true }
}

guard let source = await allBuildsGroup(await appID("dev.bgenc.hobwork")) else {
    fail("Hobwork has no internal group with access to all builds to copy")
}
let name = attributes(source)["name"] as? String ?? "Household"
let testers = items(await call("GET", "/v1/betaGroups/\(source["id"]!)/betaTesters?fields[betaTesters]=firstName,lastName&limit=200"))

let app = await appID(bundleID)
var group = await allBuildsGroup(app)
if group == nil {
    group = (await call("POST", "/v1/betaGroups", body: ["data": [
        "type": "betaGroups",
        "attributes": ["name": name, "isInternalGroup": true, "hasAccessToAllBuilds": true],
        "relationships": ["app": ["data": ["type": "apps", "id": app]]]]]))["data"] as? [String: Any]
    print("Made the internal group \(name).")
}
guard let groupID = group?["id"] as? String else { fail("could not make the group") }
// One at a time, so one refusal does not stop the rest. App Store Connect has refused every
// internal tester through the API so far ("Tester(s) cannot be assigned"); the website works.
var added = 0
for tester in testers {
    let who = [attributes(tester)["firstName"], attributes(tester)["lastName"]].compactMap { $0 as? String }.joined(separator: " ")
    let (status, _) = await send("POST", "/v1/betaGroups/\(groupID)/relationships/betaTesters",
                                 body: ["data": [["type": "betaTesters", "id": tester["id"] as! String]]])
    if (200..<300).contains(status) {
        added += 1
    } else {
        print("Could not add \(who) here: App Store Connect only lets internal testers join on its website (TestFlight, \(name), Invite Testers). Someone not listed there needs access to this app in Users and Access.")
    }
}
print("\(bundleID): \(added) of \(testers.count) testers in \(attributes(group!)["name"] as? String ?? name), with every build.")
