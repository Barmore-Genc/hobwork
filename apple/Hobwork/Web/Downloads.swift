#if os(macOS)
    import AppKit
#else
    import UIKit
#endif
import UniformTypeIdentifiers
import WebKit

/// Which navigations become downloads. Downloads are saved, never shown in the web view.
extension LinkPolicy {
    /// A download may come from the Hobwork host, a hob, or data the page made itself. Links
    /// elsewhere go to the browser as before.
    func mayDownload(_ url: URL) -> Bool {
        if let scheme = url.scheme?.lowercased(), scheme == "blob" || scheme == "data" { return true }
        return opensInApp(url)
    }

    /// A navigation the page asked to be a download (`<a download>`), or a link that opens
    /// data the page made in a new window.
    func isDownload(_ url: URL, shouldPerformDownload: Bool, linkToNewWindow: Bool) -> Bool {
        let madeByPage = ["blob", "data"].contains(url.scheme?.lowercased() ?? "")
        return mayDownload(url) && (shouldPerformDownload || (linkToNewWindow && madeByPage))
    }

    /// A response to save: sent as an attachment, or a type the web view cannot show. One in a
    /// frame is only saved when it comes from Hobwork or a hob.
    func downloadsResponse(_ url: URL, disposition: String?, canShow: Bool, isMainFrame: Bool) -> Bool {
        let kind = disposition?.split(separator: ";").first?.trimmingCharacters(in: .whitespaces).lowercased()
        guard kind == "attachment" || !canShow else { return false }
        return isMainFrame || mayDownload(url)
    }
}

enum DownloadFileName {
    static let limit = 200

    /// A name from a page or a server made safe to use as a file name: no folders, no control
    /// characters, not hidden, and short enough for the file system.
    static func safe(_ suggested: String) -> String {
        let last = suggested.split(whereSeparator: { $0 == "/" || $0 == "\\" }).last.map(String.init) ?? ""
        let banned = CharacterSet.controlCharacters.union(.illegalCharacters).union(CharacterSet(charactersIn: ":"))
        var name = String(String.UnicodeScalarView(last.unicodeScalars.filter { !banned.contains($0) }))
            .trimmingCharacters(in: .whitespacesAndNewlines)
        while name.hasPrefix(".") { name.removeFirst() }
        if name.isEmpty { return "download" }
        guard name.utf8.count > limit else { return name }
        let kind = (name as NSString).pathExtension
        let suffix = kind.isEmpty || kind.utf8.count > 16 ? "" : "." + kind
        var stem = suffix.isEmpty ? name : (name as NSString).deletingPathExtension
        while stem.utf8.count + suffix.utf8.count > limit { stem.removeLast() }
        return stem + suffix
    }

    /// WebKit calls a file with no name "Unknown", as for data a page made without naming it.
    /// Such a file gets the ending of its type, so it can be opened.
    static func suggested(_ name: String, mimeType: String?) -> String {
        guard name == "Unknown" || name.isEmpty else { return safe(name) }
        let ending = mimeType.flatMap { UTType(mimeType: $0)?.preferredFilenameExtension }
        return ending.map { "download.\($0)" } ?? "download"
    }
}

/// Saves the files pages download to a temporary folder, hands each to the person (the share
/// sheet, or a save panel on macOS), then deletes it.
@MainActor
final class WebDownloads: NSObject, WKDownloadDelegate {
    static let folder = FileManager.default.temporaryDirectory.appending(path: "WebDownloads", directoryHint: .isDirectory)
    /// Files an earlier run of the app left behind.
    private static let sweep: Void = { try? FileManager.default.removeItem(at: folder) }()

    /// Hands a saved file to the person, and calls `done` when they are finished with it.
    /// Returns false when there is nothing to show it on. Tests replace it.
    var offer: (URL, @escaping () -> Void) -> Bool = { _, _ in false }
    var failed: (_ name: String, _ reason: String) -> Void = { _, _ in }

    private var saving: [ObjectIdentifier: URL] = [:]
    private var refused: Set<ObjectIdentifier> = []
    private var waiting: [URL] = []
    private(set) var offering: URL?

    override init() {
        _ = Self.sweep
        super.init()
    }

    /// A new folder for one file, so two files with one name do not collide.
    static func destination(for suggested: String) throws -> URL {
        let directory = folder.appending(path: UUID().uuidString, directoryHint: .isDirectory)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        return directory.appending(path: DownloadFileName.safe(suggested))
    }

    static func remove(_ file: URL) {
        try? FileManager.default.removeItem(at: file.deletingLastPathComponent())
    }

    /// For signing out.
    func removeAll() {
        saving = [:]
        waiting = []
        offering = nil
        try? FileManager.default.removeItem(at: Self.folder)
    }

    func download(_ download: WKDownload, decideDestinationUsing response: URLResponse, suggestedFilename: String) async -> URL? {
        decide(for: ObjectIdentifier(download), response: response, suggestedFilename: suggestedFilename)
    }

    func decide(for id: ObjectIdentifier, response: URLResponse, suggestedFilename: String) -> URL? {
        let name = DownloadFileName.suggested(suggestedFilename, mimeType: response.mimeType)
        // An error page must not be saved as if it were the file.
        if let status = (response as? HTTPURLResponse)?.statusCode, status >= 400 {
            refused.insert(id)
            failed(name, "The server answered with an error (\(status)).")
            return nil
        }
        do {
            let file = try Self.destination(for: name)
            saving[id] = file
            return file
        } catch {
            refused.insert(id)
            failed(name, error.localizedDescription)
            return nil
        }
    }

    func downloadDidFinish(_ download: WKDownload) {
        finished(ObjectIdentifier(download))
    }

    func finished(_ id: ObjectIdentifier) {
        guard let file = saving.removeValue(forKey: id) else { return }
        waiting.append(file)
        offerNext()
    }

    func download(_ download: WKDownload, didFailWithError error: any Error, resumeData: Data?) {
        failure(ObjectIdentifier(download), error: error)
    }

    func failure(_ id: ObjectIdentifier, error: any Error) {
        let file = saving.removeValue(forKey: id)
        if let file { Self.remove(file) }
        if refused.remove(id) != nil || (error as NSError).code == NSURLErrorCancelled { return }
        failed(file?.lastPathComponent ?? "the file", error.localizedDescription)
    }

    /// One at a time: a share sheet cannot be put on top of another.
    private func offerNext() {
        guard offering == nil, !waiting.isEmpty else { return }
        let file = waiting.removeFirst()
        offering = file
        let shown = offer(file) { [weak self] in
            Self.remove(file)
            guard let self, offering == file else { return }
            offering = nil
            offerNext()
        }
        if !shown {
            Self.remove(file)
            offering = nil
            failed(file.lastPathComponent, "There was no screen to show it on.")
            offerNext()
        }
    }
}

#if os(macOS)
    extension WebDownloads {
        static func save(_ file: URL, in window: NSWindow?, failed: @escaping (String, String) -> Void, done: @escaping () -> Void) -> Bool {
            guard let window, window.isVisible else { return false }
            let panel = NSSavePanel()
            panel.nameFieldStringValue = file.lastPathComponent
            panel.directoryURL = FileManager.default.urls(for: .downloadsDirectory, in: .userDomainMask).first
            panel.beginSheetModal(for: window) { response in
                if response == .OK, let target = panel.url {
                    do {
                        // The panel has already asked about replacing.
                        try? FileManager.default.removeItem(at: target)
                        try FileManager.default.copyItem(at: file, to: target)
                    } catch {
                        failed(file.lastPathComponent, error.localizedDescription)
                    }
                }
                done()
            }
            return true
        }
    }
#else
    extension WebDownloads {
        static func share(_ file: URL, on parent: UIViewController?, from view: UIView, done: @escaping () -> Void) -> Bool {
            guard let parent, parent.viewIfLoaded?.window != nil else { return false }
            let sheet = UIActivityViewController(activityItems: [file], applicationActivities: nil)
            sheet.completionWithItemsHandler = { _, _, _, _ in done() }
            // An iPad shows it as a popover, which needs a place to point at.
            sheet.popoverPresentationController?.sourceView = view
            sheet.popoverPresentationController?.sourceRect = CGRect(x: view.bounds.midX, y: view.bounds.midY, width: 0, height: 0)
            sheet.popoverPresentationController?.permittedArrowDirections = []
            parent.present(sheet, animated: true)
            return sheet.presentingViewController != nil
        }
    }
#endif
