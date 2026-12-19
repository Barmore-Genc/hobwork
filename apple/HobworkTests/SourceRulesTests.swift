import Foundation
import Testing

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

    @Test func theScanReadsTheSources() {
        #expect(Self.hits(#"^import Foundation"#).count > 20)
    }
}
