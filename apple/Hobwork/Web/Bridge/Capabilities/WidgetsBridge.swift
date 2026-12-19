import Foundation

extension HobAppWidgetData {
    /// The page's `{ title, lines, url }`, checked: a title, up to 4 lines of label and value, and a path on the hob.
    static func parse(_ value: JSONValue, now: Date = .now) throws(BridgeError) -> HobAppWidgetData {
        let title = try value.requiredString("title")
        guard title.count <= maxText else { throw .failed("title must be at most \(maxText) characters") }
        guard let list = value["lines"]?.arrayValue else { throw .failed("lines must be a list") }
        guard list.count <= maxLines else { throw .failed("A widget shows at most \(maxLines) lines") }
        var lines: [Line] = []
        for item in list {
            let label = try item.string("label") ?? ""
            let text = try item.string("value") ?? ""
            guard label.count <= maxText, text.count <= maxText, !(label.isEmpty && text.isEmpty) else {
                throw .failed("Each line needs a label or a value of at most \(maxText) characters")
            }
            lines.append(Line(label: label, value: text))
        }
        var url: String?
        if let given = try value.string("url") {
            guard given.hasPrefix("/"), !given.hasPrefix("//"), given.count <= 200, !given.contains("\\"), !given.contains(where: { $0.isNewline }) else {
                throw .failed("url must be a path on the hob, like /#tonight")
            }
            url = given
        }
        return HobAppWidgetData(title: title, lines: lines, url: url, updatedAt: now)
    }
}

/// `widgets` for a hob app: the page says what its Home Screen and Lock Screen widget shows. A page can only set its own hob's widget.
@MainActor
final class WidgetsBridge: BridgeCapability {
    let name = "widgets"
    let methods = ["set", "clear"]
    private let hob: String
    private let file: SharedFile<HobAppWidgetData?>
    private let changed: () -> Void

    init(hob: String, file: SharedFile<HobAppWidgetData?>? = nil, changed: @escaping () -> Void) {
        self.hob = hob
        self.file = file ?? HobAppWidgetData.file(hob: hob)
        self.changed = changed
    }

    func call(_ method: String, args: JSONValue, context: BridgeContext) async throws -> JSONValue {
        guard context.origin.hob == hob else { throw BridgeError.failed("Another hob's widget cannot be changed") }
        let next: HobAppWidgetData? = method == "clear" ? nil : try HobAppWidgetData.parse(args)
        let previous = file.read()
        let same = previous?.title == next?.title && previous?.lines == next?.lines && previous?.url == next?.url
        if !same {
            file.update { $0 = next }
            changed()
        }
        return .null
    }
}
