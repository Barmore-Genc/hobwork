import Foundation
#if os(iOS)
    import UIKit
#endif

/// The person's answers to `BridgePermission` questions, per hob.
@MainActor
protocol BridgePermissionStore: AnyObject {
    func decision(hob: String, key: String) -> Bool?
    func set(_ allowed: Bool?, hob: String, key: String)
    func forget(hob: String)
    /// Hob key to permission key to answer.
    var all: [String: [String: Bool]] { get }
}

@MainActor
final class DefaultsPermissionStore: BridgePermissionStore {
    private let defaults: UserDefaults
    private let key = "bridgePermissions"

    init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
    }

    var all: [String: [String: Bool]] {
        defaults.dictionary(forKey: key) as? [String: [String: Bool]] ?? [:]
    }

    func decision(hob: String, key: String) -> Bool? {
        all[hob]?[key]
    }

    func set(_ allowed: Bool?, hob: String, key: String) {
        var all = all
        var answers = all[hob] ?? [:]
        answers[key] = allowed
        all[hob] = answers.isEmpty ? nil : answers
        defaults.set(all, forKey: self.key)
    }

    func forget(hob: String) {
        var all = all
        all[hob] = nil
        defaults.set(all, forKey: key)
    }
}

/// A hob app has no screen that lists answers, so "Don't Allow" is not kept there: it
/// holds until the app is opened again, and then the person is asked once more.
@MainActor
final class AskAgainPermissionStore: BridgePermissionStore {
    private let base: any BridgePermissionStore
    private var denied: Set<String> = []

    init(base: any BridgePermissionStore, center: NotificationCenter = .default) {
        self.base = base
        #if os(iOS)
            center.addObserver(self, selector: #selector(opened), name: UIApplication.willEnterForegroundNotification, object: nil)
        #endif
    }

    @objc func opened() {
        denied = []
    }

    var all: [String: [String: Bool]] {
        base.all.mapValues { $0.filter(\.value) }
    }

    func decision(hob: String, key: String) -> Bool? {
        if denied.contains("\(hob)\n\(key)") { return false }
        // A stored "no" is from a version that kept it for good.
        return base.decision(hob: hob, key: key) == true ? true : nil
    }

    func set(_ allowed: Bool?, hob: String, key: String) {
        if allowed == false { denied.insert("\(hob)\n\(key)") } else { denied.remove("\(hob)\n\(key)") }
        base.set(allowed == false ? nil : allowed, hob: hob, key: key)
    }

    func forget(hob: String) {
        denied = denied.filter { !$0.hasPrefix("\(hob)\n") }
        base.forget(hob: hob)
    }
}

/// Shows the native question and returns whether the person allowed it, or nil when it
/// could not be shown.
@MainActor
protocol BridgePrompter {
    func ask(title: String, message: String, presenter: any BridgePresenter) async -> Bool?
}

/// Asks each question once per hob, and once at a time when a page asks twice.
@MainActor
final class BridgeGatekeeper {
    let store: any BridgePermissionStore
    private let prompter: any BridgePrompter
    private var pending: [String: Task<Bool?, Never>] = [:]

    init(store: any BridgePermissionStore, prompter: any BridgePrompter) {
        self.store = store
        self.prompter = prompter
    }

    /// Nil when the question could not be shown, so nobody answered it.
    func allows(_ permission: BridgePermission, origin: HobOrigin, presenter: any BridgePresenter) async -> Bool? {
        let hob = origin.permissionKey
        if let decision = store.decision(hob: hob, key: permission.key) { return decision }
        let pendingKey = "\(hob)\n\(permission.key)"
        if let task = pending[pendingKey] { return await task.value }
        let task = Task {
            await prompter.ask(title: permission.title(HobGrid.displayName(origin.hob)), message: permission.message, presenter: presenter)
        }
        pending[pendingKey] = task
        let allowed = await task.value
        pending[pendingKey] = nil
        guard let allowed else { return nil }
        store.set(allowed, hob: hob, key: permission.key)
        return allowed
    }
}
