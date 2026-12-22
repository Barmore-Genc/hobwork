import Foundation
import Testing
import WebKit
@testable import Hobwork

struct DownloadRulesTests {
    let policy: LinkPolicy
    let hob: URL
    let outside: URL

    init() throws {
        policy = try LinkPolicy(host: #require(URL(string: "https://hobwork.example.com")))
        hob = try #require(URL(string: "https://spools.apps.hobwork.example.com/export"))
        outside = try #require(URL(string: "https://example.org/export"))
    }

    @Test func attachmentsAndUnshowableTypesAreSaved() {
        func saves(_ url: URL, _ disposition: String?, canShow: Bool, main: Bool = true) -> Bool {
            policy.downloadsResponse(url, disposition: disposition, canShow: canShow, isMainFrame: main)
        }
        #expect(saves(hob, "attachment; filename=a.csv", canShow: true))
        #expect(saves(hob, " ATTACHMENT", canShow: true))
        #expect(saves(hob, nil, canShow: false))
        #expect(!saves(hob, nil, canShow: true))
        #expect(!saves(hob, "inline; filename=attachment.html", canShow: true))
        #expect(saves(outside, "attachment", canShow: true))
        #expect(!saves(outside, "attachment", canShow: true, main: false))
    }

    /// A download must not become a way around the link policy.
    @Test func onlyOurPagesAndPageMadeDataAreDownloadLinks() {
        func download(_ url: String, asked: Bool, newWindow: Bool = false) -> Bool {
            guard let url = URL(string: url) else { return false }
            return policy.isDownload(url, shouldPerformDownload: asked, linkToNewWindow: newWindow)
        }
        #expect(download("https://hobwork.example.com/file", asked: true))
        #expect(download(hob.absoluteString, asked: true))
        #expect(download("blob:https://spools.apps.hobwork.example.com/1", asked: true))
        #expect(download("data:text/csv,a", asked: true))
        #expect(!download(outside.absoluteString, asked: true))
        #expect(!download(hob.absoluteString, asked: false))
        #expect(download("blob:https://spools.apps.hobwork.example.com/1", asked: false, newWindow: true))
        #expect(!download(hob.absoluteString, asked: false, newWindow: true))
    }

    @Test func fileNamesAreMadeSafe() {
        #expect(DownloadFileName.safe("spools.csv") == "spools.csv")
        #expect(DownloadFileName.safe("../../etc/passwd") == "passwd")
        #expect(DownloadFileName.safe("a\\b\\c.txt") == "c.txt")
        #expect(DownloadFileName.safe(".hidden") == "hidden")
        #expect(DownloadFileName.safe("..") == "download")
        #expect(DownloadFileName.safe("  ") == "download")
        #expect(DownloadFileName.safe("") == "download")
        #expect(DownloadFileName.safe("a\u{0}b\nc:d.txt") == "abcd.txt")
        let long = DownloadFileName.safe(String(repeating: "é", count: 300) + ".zip")
        #expect(long.utf8.count <= DownloadFileName.limit)
        #expect(long.hasSuffix(".zip"))
        #expect(DownloadFileName.suggested("Unknown", mimeType: "text/plain") == "download.txt")
        #expect(DownloadFileName.suggested("Unknown", mimeType: nil) == "download")
        #expect(DownloadFileName.suggested("a.csv", mimeType: "text/plain") == "a.csv")
    }
}

@MainActor
@Suite(.serialized)
struct WebDownloadsTests {
    func response(_ status: Int) throws -> HTTPURLResponse {
        let url = try #require(URL(string: "https://hobwork.invalid/a"))
        return try #require(HTTPURLResponse(url: url, statusCode: status, httpVersion: nil, headerFields: nil))
    }

    final class Key {}

    @Test func aSavedFileIsOfferedThenDeletedOneAtATime() throws {
        let downloads = WebDownloads()
        var offered: [(URL, () -> Void)] = []
        downloads.offer = { offered.append(($0, $1)); return true }
        let keys = [Key(), Key()]
        var files: [URL] = []
        for key in keys {
            let file = try #require(downloads.decide(for: ObjectIdentifier(key), response: try response(200), suggestedFilename: "a.csv"))
            try Data("x".utf8).write(to: file)
            files.append(file)
        }
        let first = try #require(files.first)
        let second = try #require(files.last)
        #expect(first != second)
        for key in keys { downloads.finished(ObjectIdentifier(key)) }
        #expect(offered.map(\.0) == [first])
        try #require(offered.first).1()
        #expect(!FileManager.default.fileExists(atPath: first.path))
        #expect(offered.map(\.0) == [first, second])
        try #require(offered.count == 2)
        try #require(offered.last).1()
        #expect(!FileManager.default.fileExists(atPath: second.path))
    }

    @Test func failuresAreSaidOnceAndLeaveNoFile() throws {
        let downloads = WebDownloads()
        var said: [String] = []
        downloads.failed = { said.append("\($0): \($1)") }
        downloads.offer = { _, _ in false }

        let refused = Key()
        #expect(downloads.decide(for: ObjectIdentifier(refused), response: try response(500), suggestedFilename: "a.csv") == nil)
        downloads.failure(ObjectIdentifier(refused), error: URLError(.unknown))
        #expect(said == ["a.csv: The server answered with an error (500)."])

        let broken = Key()
        let file = try #require(downloads.decide(for: ObjectIdentifier(broken), response: try response(200), suggestedFilename: "b.csv"))
        try Data("x".utf8).write(to: file)
        downloads.failure(ObjectIdentifier(broken), error: URLError(.networkConnectionLost))
        #expect(said.count == 2)
        #expect(said.last?.hasPrefix("b.csv: ") == true)
        #expect(!FileManager.default.fileExists(atPath: file.path))

        downloads.failure(ObjectIdentifier(Key()), error: URLError(.cancelled))
        #expect(said.count == 2)

        let unseen = Key()
        let other = try #require(downloads.decide(for: ObjectIdentifier(unseen), response: try response(200), suggestedFilename: "c.csv"))
        try Data("x".utf8).write(to: other)
        downloads.finished(ObjectIdentifier(unseen))
        #expect(said.last == "c.csv: There was no screen to show it on.")
        #expect(!FileManager.default.fileExists(atPath: other.path))
    }

    /// Real pages in the app's web view, with a server on this machine.
    final class Saved {
        var files: [String: String] = [:]
        var failures: [String] = []
    }

    static let index = """
    <p id="kept">unsaved work</p>
    <a id="attachment" href="/export">export</a>
    <a id="zip" href="/archive.zip">zip</a>
    <a id="missing" href="/gone" download="gone.csv">gone</a>
    <script>
    function blob(revoke) {
      const a = document.createElement('a')
      a.href = URL.createObjectURL(new Blob(['from a blob'], { type: 'application/json' }))
      a.download = 'backup.json'
      a.click()
      if (revoke) URL.revokeObjectURL(a.href)
    }
    function data() {
      const a = document.createElement('a')
      a.href = 'data:text/csv,from%20data'
      a.download = 'rows.csv'
      a.click()
    }
    function popup() { window.open(URL.createObjectURL(new Blob(['popup'], { type: 'text/plain' }))) }
    function blank() {
      const a = document.createElement('a')
      a.href = URL.createObjectURL(new Blob(['new window'], { type: 'text/plain' }))
      a.target = '_blank'
      document.body.append(a)
      a.click()
    }
    </script>
    """

    /// Longer than the 512 bytes WebKit waits for before it answers for a binary type.
    static let zipped = String(repeating: "zipped ", count: 100)

    func run(_ script: String, expecting name: String) async throws -> (Saved, WebController, URL) {
        let server = try await LocalPages([
            "/": .init(body: Self.index),
            "/export": .init(headers: ["Content-Type": "text/plain", "Content-Disposition": "attachment; filename=\"export.txt\""], body: "attached"),
            "/archive.zip": .init(headers: ["Content-Type": "application/octet-stream"], body: Self.zipped),
        ])
        let web = try await connectedWebController(host: server.host)
        let window = try onScreen(web)
        let page = server.host.appending(path: "/")
        try await load(web, page)
        // The test has no finger, which `window.open` otherwise needs.
        web.webView.configuration.preferences.javaScriptCanOpenWindowsAutomatically = true
        let saved = Saved()
        web.downloads.offer = { file, done in
            saved.files[file.lastPathComponent] = try? String(contentsOf: file, encoding: .utf8)
            done()
            return true
        }
        web.downloads.failed = { name, _ in saved.failures.append(name) }
        _ = try await web.webView.evaluateJavaScript(script + "; 0")
        _ = try await eventually { saved.files[name] != nil || saved.failures.contains(name) }
        _ = (server, window)
        return (saved, web, page)
    }

    func expectStillThere(_ web: WebController, _ page: URL) async throws {
        #expect(web.webView.url == page)
        #expect(try await web.webView.evaluateJavaScript("document.getElementById('kept').textContent") as? String == "unsaved work")
        #expect(web.loadError == nil || web.loadError == URLError(.cannotFindHost).localizedDescription)
    }

    @Test(arguments: [
        ("blob(false)", "backup.json", "from a blob"),
        ("blob(true)", "backup.json", "from a blob"),
        ("data()", "rows.csv", "from data"),
        ("popup()", "download.txt", "popup"),
        ("blank()", "download.txt", "new window"),
        ("document.getElementById('attachment').click()", "export.txt", "attached"),
        ("document.getElementById('zip').click()", "archive.zip", String(repeating: "zipped ", count: 100)),
    ])
    func aDownloadIsSavedAndThePageStays(script: String, name: String, content: String) async throws {
        let (saved, web, page) = try await run(script, expecting: name)
        #expect(saved.files[name] == content, "\(saved.files) \(saved.failures)")
        try await expectStillThere(web, page)
    }

    @Test func anErrorIsSaidAndNotSaved() async throws {
        let (saved, web, page) = try await run("document.getElementById('missing').click()", expecting: "gone.csv")
        #expect(saved.failures == ["gone.csv"])
        #expect(saved.files.isEmpty)
        try await expectStillThere(web, page)
    }
}
