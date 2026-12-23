#if os(macOS)
    import AppKit
#else
    import UIKit
#endif
import Foundation
import Testing
import Network
import os
import WebKit
@testable import Hobwork

/// A tiny web server on this machine, for tests that need a real response with real headers.
/// `localhost` is the Hobwork host of the tests; `127.0.0.1` on the same port is another site.
final class LocalPages: @unchecked Sendable {
    struct Page {
        var status = 200
        var headers: [String: String] = ["Content-Type": "text/html"]
        var body: String
        /// Takes the request and never answers.
        var hangs = false
    }

    private let listener: NWListener
    private let pages: [String: Page]
    private(set) var port = 0
    /// Kept open so a request that hangs stays unanswered.
    private let held = OSAllocatedUnfairLock<[NWConnection]>(initialState: [])
    /// Each request as it arrived, oldest first.
    private let log = OSAllocatedUnfairLock<[String]>(initialState: [])

    init(_ pages: [String: Page]) async throws {
        self.pages = pages
        listener = try NWListener(using: .tcp, on: .any)
        listener.newConnectionHandler = { [weak self] in self?.serve($0) }
        await withCheckedContinuation { (ready: CheckedContinuation<Void, Never>) in
            listener.stateUpdateHandler = { [listener] state in
                if case .ready = state {
                    listener.stateUpdateHandler = nil
                    ready.resume()
                }
            }
            listener.start(queue: .global())
        }
        guard let number = listener.port?.rawValue else { throw URLError(.cannotFindHost) }
        port = Int(number)
    }

    deinit { listener.cancel() }

    func requests(for path: String) -> [String] {
        log.withLock { $0.filter { $0.hasPrefix("GET \(path) ") } }
    }

    var host: URL {
        URL(string: "http://localhost:\(port)") ?? URL(filePath: "/")
    }

    private func serve(_ connection: NWConnection) {
        connection.start(queue: .global())
        connection.receive(minimumIncompleteLength: 1, maximumLength: 65536) { [pages, log, held] data, _, _, _ in
            let request = data.flatMap { String(data: $0, encoding: .utf8) } ?? ""
            if !request.isEmpty { log.withLock { $0.append(request) } }
            let path = request.split(separator: " ").dropFirst().first.map(String.init) ?? "/"
            let page = pages[path] ?? Page(status: 404, body: "not found")
            if page.hangs { return held.withLock { $0.append(connection) } }
            var head = "HTTP/1.1 \(page.status) X\r\nContent-Length: \(page.body.utf8.count)\r\nConnection: close\r\n"
            head += "X-Content-Type-Options: nosniff\r\n"
            for (name, value) in page.headers { head += "\(name): \(value)\r\n" }
            // `.finalMessage` closes the sending side, so the other end sees the whole response.
            connection.send(
                content: Data((head + "\r\n" + page.body).utf8), contentContext: .finalMessage, isComplete: true,
                completion: .contentProcessed { _ in }
            )
        }
    }
}

/// Waits for something the web view does in its own time.
@MainActor
func eventually(_ condition: () -> Bool) async throws -> Bool {
    for _ in 0 ..< 200 {
        if condition() { return true }
        try await Task.sleep(for: .milliseconds(50))
    }
    return condition()
}

/// Puts the web view on screen, as in the app: WebKit slows a web view that is in no window.
@MainActor
func onScreen(_ web: WebController) throws -> AnyObject {
    #if os(macOS)
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 400, height: 600), styleMask: [.titled], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = web.webView
        window.orderFront(nil)
    #else
        let scene = try #require(UIApplication.shared.connectedScenes.first as? UIWindowScene)
        let window = UIWindow(windowScene: scene)
        window.rootViewController = UIViewController()
        web.webView.frame = window.bounds
        window.rootViewController?.view.addSubview(web.webView)
        window.isHidden = false
    #endif
    return window
}

/// A web controller whose Hobwork host is `host`, with its opening of the home page done.
@MainActor
func connectedWebController(host: URL) async throws -> WebController {
    let web = WebController()
    web.configure(host: host, requestWebSession: { _ in throw URLError(.cannotFindHost) }, onUnauthorized: {})
    _ = try await eventually { web.loadError != nil }
    return web
}

@MainActor
func load(_ web: WebController, _ url: URL) async throws {
    web.webView.load(URLRequest(url: url))
    _ = try await eventually { !web.webView.isLoading && web.webView.url == url }
}
