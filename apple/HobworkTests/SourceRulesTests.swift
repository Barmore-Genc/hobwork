import Foundation
import Testing
@testable import Hobwork

/// Source greps from the quality plan: patterns that must not come back.
struct SourceRulesTests {
    private static let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()

    private static func swiftFiles() -> [URL] {
        var files: [URL] = []
        for folder in ["Hobwork", "HobApp", "Widgets"] {
            let base = root.appending(path: folder)
            guard let walker = FileManager.default.enumerator(at: base, includingPropertiesForKeys: nil) else { continue }
            for case let url as URL in walker where url.pathExtension == "swift" { files.append(url) }
        }
        return files
    }

    static func hits(_ pattern: String, excluding: [String] = []) -> [String] {
        let regex = try! NSRegularExpression(pattern: pattern)
        return swiftFiles().flatMap { url -> [String] in
            guard !excluding.contains(where: { url.path.contains($0) }), let text = try? String(contentsOf: url, encoding: .utf8) else { return [] }
            return text.components(separatedBy: "\n").enumerated().compactMap { number, line in
                regex.firstMatch(in: line, range: NSRange(line.startIndex..., in: line)) == nil ? nil : "\(url.lastPathComponent):\(number + 1)"
            }
        }
    }

    @Test func noOldOrFixedStyleCallsComeBack() {
        #expect(Self.hits(#"onTapGesture"#).isEmpty)
        #expect(Self.hits(#"NavigationView"#).isEmpty)
        #expect(Self.hits(#"UIScreen\.main"#).isEmpty)
        #expect(Self.hits(#"foregroundColor\("#).isEmpty)
        #expect(Self.hits(#"\.font\(\.system\(size:"#).isEmpty)
    }

    @Test func noPrintCallsInTheApp() {
        #expect(Self.hits(#"(^|[^.\w])print\("#, excluding: ["PrintBridge", "Tests"]).isEmpty)
    }

    @Test func theHobAppsCanShowLiveActivitiesAndHoldTheSharedGroup() throws {
        let project = try String(contentsOf: Self.root.appending(path: "project.yml"), encoding: .utf8)
        let hobApp = try #require(project.range(of: "  HobApp:\n    type: application"))
        let rest = String(project[hobApp.upperBound...])
        let end = rest.range(of: "\n  HobAppNotificationService:")?.lowerBound ?? rest.endIndex
        let section = String(rest[..<end])
        #expect(section.contains("NSSupportsLiveActivities: true"))
        #expect(section.contains("target: HobAppWidgets"))
        let groups = try String(contentsOf: Self.root.appending(path: "HobAppWidgets/HobAppWidgets.entitlements"), encoding: .utf8)
        #expect(groups.contains("group.dev.bgenc.hobwork"))
    }

    @Test func bothAppsExplainMicrophoneAndLocationSoPermissionRowsCanAsk() throws {
        let project = try String(contentsOf: Self.root.appending(path: "project.yml"), encoding: .utf8)
        for key in ["NSMicrophoneUsageDescription", "NSLocationWhenInUseUsageDescription", "NSCameraUsageDescription"] {
            #expect(project.components(separatedBy: "\(key):").count == 3)
            for plist in ["Hobwork/Info.plist", "HobApp/Info.plist"] {
                let text = try String(contentsOf: Self.root.appending(path: plist), encoding: .utf8)
                #expect(text.contains("<key>\(key)</key>"))
            }
        }
        #expect(!PermissionName.listed.contains(.photos))
    }

    @Test func bothAppsExplainFaceID() throws {
        let project = try String(contentsOf: Self.root.appending(path: "project.yml"), encoding: .utf8)
        #expect(project.components(separatedBy: "NSFaceIDUsageDescription:").count == 3)
        for plist in ["Hobwork/Info.plist", "HobApp/Info.plist"] {
            let text = try String(contentsOf: Self.root.appending(path: plist), encoding: .utf8)
            #expect(text.contains("<key>NSFaceIDUsageDescription</key>"))
        }
    }

    /// `.ignoresSafeArea(edges: .bottom)` also ignores the keyboard, which then covers a page's bottom buttons.
    @Test(arguments: ["HobApp/HobApp.swift", "Hobwork/Views/HobScreen.swift"])
    func theWebViewEndsAboveTheKeyboard(_ path: String) throws {
        let text = try String(contentsOf: Self.root.appending(path: path), encoding: .utf8)
        #expect(text.contains(".ignoresSafeArea(.container, edges: .bottom)"))
        #expect(!text.contains(".ignoresSafeArea(edges: .bottom)"))
    }

    @Test func theHobAppsMayPostTimeSensitiveNotifications() throws {
        let text = try String(contentsOf: Self.root.appending(path: "HobApp/HobApp.entitlements"), encoding: .utf8)
        #expect(text.contains("<key>com.apple.developer.usernotifications.time-sensitive</key>\n\t<true/>"))
    }

    @Test func everyExtensionHasAPrivacyManifest() {
        for folder in ["ShareExtension", "NotificationService", "HobAppWidgets", "Widgets", "Hobwork"] {
            let file = Self.root.appending(path: folder).appending(path: "PrivacyInfo.xcprivacy")
            let text = (try? String(contentsOf: file, encoding: .utf8)) ?? ""
            #expect(text.contains("<key>NSPrivacyTracking</key>\n\t<false/>"), "\(folder)")
            #expect(text.contains("NSPrivacyAccessedAPICategoryUserDefaults"), "\(folder)")
        }
    }

    /// Widget and Live Activity text wraps where there is room (`WidgetLines.swift`), so no
    /// widget source cuts it to one line.
    @Test func widgetTextIsNotCutToOneLine() throws {
        var files = [Self.root.appending(path: "Hobwork/Shared/WidgetLines.swift")]
        for folder in ["Widgets", "HobAppWidgets"] {
            let found = try FileManager.default.contentsOfDirectory(at: Self.root.appending(path: folder), includingPropertiesForKeys: nil)
            files += found.filter { $0.pathExtension == "swift" }
        }
        #expect(files.count > 5)
        for file in files {
            let text = try String(contentsOf: file, encoding: .utf8)
            #expect(!text.contains("lineLimit(1)"), "\(file.lastPathComponent)")
        }
    }

    /// `HobAppModel` is not in the test target, so its wiring of `HobAppLinks` is read.
    @Test func theHobAppKeepsItsOwnLinks() throws {
        let model = try String(contentsOf: Self.root.appending(path: "HobApp/HobAppModel.swift"), encoding: .utf8)
        #expect(model.contains("links.install()"))
        #expect(model.contains("links.take(url)"))
        #expect(model.contains("HobAppLinks.notificationPath("))
        // A new grant clears the token on the host, so it is told again after the grant.
        let send = try #require(model.range(of: "func sendGrant"))
        let after = try #require(model.range(of: "/// A tap on one of", range: send.upperBound ..< model.endIndex))
        #expect(model[send.upperBound ..< after.lowerBound].contains("reportStartToken(again: true)"))
    }

    /// Coming to the front sends the running cards' tokens again, in both apps.
    @Test(arguments: ["HobApp/HobAppModel.swift", "Hobwork/App/AppModel.swift"])
    func comingToTheFrontRefreshesLiveActivities(_ path: String) throws {
        let model = try String(contentsOf: Self.root.appending(path: path), encoding: .utf8)
        let active = try #require(model.range(of: "func sceneBecameActive()"))
        let end = try #require(model.range(of: "\n    }\n", range: active.upperBound ..< model.endIndex))
        #expect(model[active.upperBound ..< end.lowerBound].contains("liveActivitySystem.refresh()"))
    }

    /// Shown and spoken text is American English. A lowercase single word such as
    /// "cancelled" is a code value hobs read, and stays.
    static func britishWords(in source: String) -> [String] {
        let british = #"(?i)\b(favourite|colour|grey|organis|recognis|customis|minimis|maximis|optimis|synchronis|authoris|summaris|categoris|prioritis|personalis|initialis|finalis|apologis|realis|analyse|catalogue|centre|metre|litre|fibre|theatre|behaviour|neighbour|flavour|favour|honour|odour|vapour|humour|labour|rumour|licence|defence|offence|practise|programme|cheque|cancelled|cancelling|labelled|labelling|travelled|modelled|signalled|fuelled|dialled|jewellery|aluminium|mould|tyre|plough|sceptical|whilst|amongst|learnt|burnt|spelt|artefact|judgement|enrol\b|fulfil\b|skilful|ageing|storey|draught|kerb|cosy|tick|untick)"#
        guard let literal = try? NSRegularExpression(pattern: #""(?:\\.|[^"\\])*"|<string>[^<]*</string>"#),
              let word = try? NSRegularExpression(pattern: british)
        else { return ["the patterns do not compile"] }
        return source.components(separatedBy: "\n").filter { !$0.trimmingCharacters(in: .whitespaces).hasPrefix("//") }.flatMap { line in
            literal.matches(in: line, range: NSRange(line.startIndex..., in: line)).compactMap { match -> String? in
                guard let range = Range(match.range, in: line) else { return nil }
                let text = String(line[range])
                if text.range(of: #"^"[a-z0-9_.\-]*"$"#, options: .regularExpression) != nil { return nil }
                return word.firstMatch(in: text, range: NSRange(text.startIndex..., in: text)) == nil ? nil : text
            }
        }
    }

    @Test func shownTextIsAmericanEnglish() throws {
        var files = Self.swiftFiles() + [Self.root.appending(path: "project.yml")]
        for folder in ["Hobwork", "HobApp"] {
            files.append(Self.root.appending(path: folder).appending(path: "Info.plist"))
        }
        for file in files {
            let text = try String(contentsOf: file, encoding: .utf8)
            #expect(Self.britishWords(in: text) == [], "\(file.lastPathComponent)")
        }
        #expect(Self.britishWords(in: #"Text("Favourite colour")"#) == [#""Favourite colour""#])
        #expect(Self.britishWords(in: #"case "cancelled": "grey""#) == [])
    }

    /// Every link that leaves an app goes through `OutsideLinks`, which tries the installed
    /// app's universal link first.
    @Test func outsideLinksTryTheInstalledApp() throws {
        for path in ["Hobwork/Web/WebController.swift", "HobApp/HobAppModel.swift"] {
            let text = try String(contentsOf: Self.root.appending(path: path), encoding: .utf8)
            #expect(text.contains("outsideLinks.open("), "\(path)")
            #expect(!text.contains("UIApplication.shared.open("), "\(path)")
        }
    }

    @Test func theScanReadsTheSources() {
        #expect(Self.hits(#"^import Foundation"#).count > 20)
    }
}

/// The hob app is not part of the test build, so what it must wire up is read from its source.
struct HobAppWiringTests {
    private func source(_ path: String) throws -> String {
        let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
        return try String(contentsOf: root.appending(path: path), encoding: .utf8)
    }

    @Test func theAlarmsScreenReportsItsStopButton() throws {
        #expect(try source("Hobwork/Alarms/AlarmList.swift").contains("AlarmEventHook.report?(.stopped, item.id)"))
    }

    @Test func theHobAppReportsAlarmsRetriesAndQueues() throws {
        let model = try source("HobApp/HobAppModel.swift")
        for wired in ["AlarmEventHook.report =", "alarmUpdates", "outbox.send(event)", "outbox.flush()", "pushSetup.retry()", "hostMemory.update("] {
            #expect(model.contains(wired), "\(wired)")
        }
        #expect(!model.contains("try? await api?.send("))
        #expect(try source("HobApp/HobShortcuts+Intents.swift").contains("HobPageOpener.open(link)"))
        #expect(try source("HobApp/HobApp.swift").contains("linkErrorAlert"))
    }

    /// The app folders are not all in the tests, so their wiring is read from the source.
    @Test(arguments: ["HobApp/HobAppModel.swift", "Hobwork/App/AppModel.swift"])
    func alarmsAreTidiedWhenTheAppComesToTheFront(file: String) throws {
        let text = try source(file)
        let front = try #require(text.range(of: "func sceneBecameActive() {"))
        #expect(text[front.upperBound...].prefix(600).contains("AlarmsCapability(scheduler: alarms).prune()"))
        #expect(text.contains("AlarmEventHook.canceled = { AlarmsCapability.forget($0) }"))
    }
}
