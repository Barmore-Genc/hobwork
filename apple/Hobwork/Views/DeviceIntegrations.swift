#if os(iOS)
    import CoreSpotlight
    import LocalAuthentication
    import SwiftUI
    import UIKit
    import UniformTypeIdentifiers

    /// The app icon's quick actions and the hobs in iPhone search, both set after each hob list load.
    @MainActor
    enum HobShortcuts {
        static let quickActionType = "dev.bgenc.hobwork.hob"
        static var open: ((String) -> Void)?

        static func update(_ hobs: [HostHob]) {
            UIApplication.shared.shortcutItems = HobGrid.quickActionHobs(hobs).map {
                UIApplicationShortcutItem(
                    type: quickActionType,
                    localizedTitle: HobGrid.displayName($0),
                    localizedSubtitle: nil,
                    icon: UIApplicationShortcutIcon(systemImageName: HobGrid.symbol($0)),
                    userInfo: ["hob": $0 as NSString]
                )
            }
            let items = hobs.map { hob -> CSSearchableItem in
                let attributes = CSSearchableItemAttributeSet(contentType: .content)
                attributes.title = HobGrid.displayName(hob.hob)
                let summary = HobGrid.summary(hob.hob)
                attributes.contentDescription = summary ?? "Hob in Hobwork"
                attributes.keywords = [hob.hob, "Hobwork"] + (summary.map { $0.components(separatedBy: CharacterSet.letters.inverted).filter { $0.count > 2 } } ?? [])
                return CSSearchableItem(uniqueIdentifier: HobGrid.spotlightIdentifier(hob.hob), domainIdentifier: "hobs", attributeSet: attributes)
            }
            let index = CSSearchableIndex.default()
            index.deleteSearchableItems(withDomainIdentifiers: ["hobs"]) { _ in
                index.indexSearchableItems(items)
            }
        }

        static func clear() {
            UIApplication.shared.shortcutItems = []
            CSSearchableIndex.default().deleteSearchableItems(withDomainIdentifiers: ["hobs"])
        }

        static func perform(_ item: UIApplicationShortcutItem) -> Bool {
            guard item.type == quickActionType, let hob = item.userInfo?["hob"] as? String else { return false }
            open?(hob)
            return true
        }
    }

    final class QuickActionSceneDelegate: NSObject, UIWindowSceneDelegate {
        func scene(_ scene: UIScene, willConnectTo session: UISceneSession, options: UIScene.ConnectionOptions) {
            if let item = options.shortcutItem { _ = MainActor.assumeIsolated { HobShortcuts.perform(item) } }
        }

        func windowScene(_ windowScene: UIWindowScene, performActionFor shortcutItem: UIApplicationShortcutItem, completionHandler: @escaping (Bool) -> Void) {
            completionHandler(MainActor.assumeIsolated { HobShortcuts.perform(shortcutItem) })
        }
    }

    /// Whether the app lock can be opened again, which needs a passcode on the device.
    enum LockRules {
        static let needsPasscode = "Set a passcode on this device first, in Settings under Face ID & Passcode."
        static let cannotUnlock = "This device has no passcode, so Hobwork can't be unlocked. Set a passcode, or sign out."

        static func canUnlock() -> Bool {
            LAContext().canEvaluatePolicy(.deviceOwnerAuthentication, error: nil)
        }

        /// What the switch ends up as, and why when it stays off.
        static func turned(on: Bool, canUnlock: Bool) -> (enabled: Bool, problem: String?) {
            guard on, !canUnlock else { return (on, nil) }
            return (false, needsPasscode)
        }
    }

    /// Covers the app after a minute away when Settings says so, and in the app switcher.
    /// The cover has a window of its own, so sheets and alerts are behind it too.
    struct LockCover: ViewModifier {
        let model: AppModel

        @AppStorage("requireFaceID") private var enabled = false
        @Environment(\.scenePhase) private var phase
        @State private var locked = UserDefaults.standard.bool(forKey: "requireFaceID")
        @State private var leftAt: Date?
        @State private var window = LockWindow()

        private var covered: Bool { enabled && (locked || phase != .active) }

        func body(content: Content) -> some View {
            content
                .onAppear { show() }
                .onChange(of: covered) { show() }
                .onChange(of: phase) { _, new in
                    if new == .background { leftAt = Date() }
                    if new == .active {
                        if AppRules.needsLock(enabled: enabled, secondsAway: leftAt.map { Date().timeIntervalSince($0) } ?? 0) { locked = true }
                        if enabled, locked { unlock() }
                    }
                    show()
                }
        }

        private func show() {
            guard covered else { return window.hide() }
            window.show(LockScreen(
                active: phase == .active,
                canUnlock: LockRules.canUnlock(),
                unlock: unlock,
                signOut: {
                    enabled = false
                    locked = false
                    window.hide()
                    Task { await model.signOut() }
                }
            ))
        }

        private func unlock() {
            let context = LAContext()
            context.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: "Unlock Hobwork") { ok, _ in
                if ok { DispatchQueue.main.async { locked = false } }
            }
        }
    }

    struct LockScreen: View {
        let active: Bool
        let canUnlock: Bool
        let unlock: () -> Void
        let signOut: () -> Void

        @State private var asking = false

        var body: some View {
            VStack(spacing: 16) {
                Image(systemName: "lock.fill").font(.largeTitle).accessibilityHidden(true)
                Text("Hobwork is locked").font(.title3.weight(.semibold))
                if active, canUnlock {
                    Button("Unlock", action: unlock)
                        .buttonStyle(FamilyPrimaryButton())
                } else if active {
                    Text(LockRules.cannotUnlock)
                        .multilineTextAlignment(.center)
                        .foregroundStyle(.secondary)
                    Button("Sign Out", role: .destructive) { asking = true }
                        .buttonStyle(.bordered)
                        .controlSize(.large)
                }
            }
            .padding(.horizontal, 32)
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(Color(.systemBackground))
            .appTextSize(TextSizeModel.shared.setting)
            .preferredColorScheme(HobAppearanceSetting.shared.mode.colorScheme)
            .alert(SignOutQuestion.title, isPresented: $asking) {
                Button(SignOutQuestion.action, role: .destructive, action: signOut)
                Button("Cancel", role: .cancel) {}
            } message: {
                Text(SignOutQuestion.consequence)
            }
        }
    }

    /// The window the lock screen is drawn in, above every sheet and alert.
    @MainActor
    final class LockWindow {
        private(set) var window: UIWindow?
        private var hidden: [UIWindow] = []

        func show(_ screen: LockScreen) {
            if let host = window?.rootViewController as? UIHostingController<LockScreen> {
                host.rootView = screen
                return
            }
            let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
            guard let scene = scenes.first(where: { $0.activationState == .foregroundActive }) ?? scenes.first else { return }
            // The keyboard sits above other windows, so it is put away first.
            hidden = scene.windows
            hidden.forEach {
                $0.endEditing(true)
                $0.accessibilityElementsHidden = true
            }
            let window = UIWindow(windowScene: scene)
            window.windowLevel = .alert + 1
            window.rootViewController = UIHostingController(rootView: screen)
            window.accessibilityViewIsModal = true
            window.isHidden = false
            self.window = window
        }

        func hide() {
            window?.isHidden = true
            window = nil
            hidden.forEach { $0.accessibilityElementsHidden = false }
            hidden = []
        }
    }
#endif
