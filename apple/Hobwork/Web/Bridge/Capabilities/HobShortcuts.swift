import Foundation

/// One quick action a hob page offers to Siri and the Shortcuts app: a title and the page it opens.
struct HobShortcut: Codable, Equatable, Sendable, Identifiable {
    var id: String
    var title: String
    /// A path on the hob's own origin, such as `/#light`.
    var url: String
}

enum HobShortcutList {
    static let maxCount = 10
    static let maxText = 40

    /// The pages' `native.shortcuts.set([...])` list, checked: up to 10, each with a unique id, a title and a path on the hob.
    static func parse(_ value: JSONValue?) throws(BridgeError) -> [HobShortcut] {
        guard let list = value?.arrayValue else { throw .failed("shortcuts must be a list") }
        guard list.count <= maxCount else { throw .failed("A hob can offer at most \(maxCount) shortcuts") }
        var seen = Set<String>()
        var out: [HobShortcut] = []
        for item in list {
            let id = try item.requiredString("id")
            let title = try item.requiredString("title")
            let url = try item.requiredString("url")
            guard (1 ... maxText).contains(id.count), (1 ... maxText).contains(title.count) else {
                throw .failed("A shortcut's id and title must be 1 to \(maxText) characters")
            }
            guard url.hasPrefix("/"), !url.hasPrefix("//"), url.count <= 200, !url.contains("\\"), !url.contains(where: { $0.isNewline }) else {
                throw .failed("A shortcut's url must be a path on the hob, like /#light")
            }
            guard seen.insert(id).inserted else { throw .failed("Two shortcuts have the id \(id)") }
            out.append(HobShortcut(id: id, title: title, url: url))
        }
        return out
    }

    /// The hob's list, in the app group so the app's Siri phrases and Shortcuts read what the page last set.
    static func file(hob: String) -> SharedFile<[HobShortcut]> {
        SharedFile(name: "shortcuts-\(hob).json", empty: [])
    }
}
