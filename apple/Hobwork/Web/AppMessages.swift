import WebKit

/// What the Hobwork web UI asks of the app around it. Its Sign out posts here, so that it signs
/// out of the whole app: signing out of the web page alone does nothing lasting, since the app
/// signs the page in again. An app without this handler leaves the web UI to sign out itself.
/// `web/src/appSignOut.ts` is the other end.
@MainActor
final class AppMessageHandler: NSObject, WKScriptMessageHandlerWithReply {
    static let signOutName = "hobworkSignOut"

    weak var controller: WebController?

    func userContentController(
        _ userContentController: WKUserContentController,
        didReceive message: WKScriptMessage
    ) async -> (Any?, String?) {
        let origin = message.frameInfo.securityOrigin
        let handled = controller?.handleWebSignOut(
            isMainFrame: message.frameInfo.isMainFrame,
            scheme: origin.protocol, host: origin.host, port: origin.port
        ) ?? false
        return (handled, nil)
    }
}

extension LinkPolicy {
    /// Whether this is the origin of the Hobwork web UI itself, not a hob's and not another
    /// site. A port of 0 means the scheme's usual one, as WebKit reports it.
    func isHostOrigin(scheme: String, host target: String, port: Int) -> Bool {
        let scheme = scheme.lowercased()
        guard scheme == host.scheme?.lowercased(), target.lowercased() == host.host?.lowercased() else { return false }
        let usual = scheme == "https" ? 443 : 80
        return (port == 0 ? usual : port) == (host.port ?? usual)
    }
}

extension WebController {
    /// True when the app takes over signing out: only for the Hobwork web UI's own page, and
    /// only in an app that can sign out (the Hobwork app, not a hob app).
    func handleWebSignOut(isMainFrame: Bool, scheme: String, host: String, port: Int) -> Bool {
        guard isMainFrame, let linkPolicy, let onWebSignOut,
              linkPolicy.isHostOrigin(scheme: scheme, host: host, port: port) else { return false }
        onWebSignOut()
        return true
    }
}
