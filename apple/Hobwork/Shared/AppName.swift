import Foundation

/// The running app's name on the home screen, for messages that say what to allow: a hob
/// app's messages name that app, not Hobwork.
enum AppName {
    static let current = name(info: Bundle.main.infoDictionary)

    static func name(info: [String: Any]?) -> String {
        let name = (info?["CFBundleDisplayName"] ?? info?["CFBundleName"]) as? String
        return name.flatMap { $0.isEmpty ? nil : $0 } ?? "Hobwork"
    }
}
