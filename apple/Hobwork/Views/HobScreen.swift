#if os(iOS)
    import SwiftUI

    /// A hob or Hobwork page in the shared web view, inside the app's own bar.
    struct HobScreen: View {
        let model: AppModel

        private var web: WebController { model.web }

        private var hob: String? {
            guard let url = web.currentURL else { return nil }
            return web.linkPolicy?.hobOrigin(of: url)?.hob ?? HobGrid.hob(inPath: url.path())
        }

        /// A hob opened by a notification, a Live Activity or a link fills the screen. Its bar
        /// goes, and a round back button stays at the top left.
        static func showsBar(fullScreen: Bool) -> Bool { !fullScreen }

        /// Big enough to hit.
        static let backButtonSize: CGFloat = 48
        /// The strip the back button has to itself above a full screen page, so it never
        /// covers the hob's own header.
        static let backBarHeight: CGFloat = backButtonSize + 8

        private var isFullScreen: Bool { !Self.showsBar(fullScreen: web.fullScreen) }

        /// Behind the status bar and the back button, the colour of the page below them.
        private var pageColor: Color {
            web.pageColor.map { Color(uiColor: $0) } ?? Color(.systemBackground)
        }

        var body: some View {
            WebScreen(web: web)
                .navigationTitle(hob.map(HobGrid.displayName) ?? web.title ?? "Hobwork")
                .navigationBarTitleDisplayMode(.inline)
                .toolbar(.hidden, for: .tabBar)
                .toolbar(Self.showsBar(fullScreen: web.fullScreen) ? .automatic : .hidden, for: .navigationBar)
                .safeAreaInset(edge: .top, spacing: 0) {
                    if isFullScreen { backBar }
                }
                .background {
                    if isFullScreen { pageColor.ignoresSafeArea() }
                }
                // The system turns its swipe back off with the bar, so turn it on again.
                .starProblemAlert(model.hobs)
                .background { SwipeBack(active: isFullScreen && !web.webSwipesBack, hidesBar: isFullScreen) }
                .toolbar {
                    ToolbarItem(placement: .primaryAction) {
                        Menu {
                            Button("Reload", systemImage: "arrow.clockwise") { web.refresh() }
                            if let hob {
                                let starred = model.hobs.isStarred(hob)
                                Button(HobGrid.favoriteTitle(starred: starred), systemImage: starred ? "star.slash" : "star") {
                                    Task { await model.hobs.toggleStar(hob, api: model.api) }
                                }
                            }
                            if let url = web.currentURL {
                                ShareLink("Share Link", item: url)
                            }
                            if let hob {
                                Button("Manage Hob", systemImage: "gearshape") { web.open(link: "/projects/\(hob)") }
                            }
                        } label: {
                            Label("Hob Menu", systemImage: "ellipsis.circle")
                                .labelStyle(.iconOnly)
                                .frame(width: Family.minTap, height: Family.minTap)
                        }
                        // The bar's shared glass holds its items to 36 points, so this one brings its own.
                        .menuStyle(.button)
                        .buttonStyle(.plain)
                        .glassEffect(.regular.interactive(), in: .circle)
                    }
                    .sharedBackgroundVisibility(.hidden)
                }
        }
    }

    extension HobScreen {
        private var backBar: some View {
            HStack {
                Button {
                    web.leaveFullScreen()
                    model.hobPath = []
                } label: {
                    Image(systemName: "chevron.backward")
                        .font(.body.weight(.semibold))
                        .frame(width: Self.backButtonSize, height: Self.backButtonSize)
                        .background(.regularMaterial, in: Circle())
                }
                .accessibilityLabel("Back")
                Spacer()
            }
            .padding(.horizontal, 12)
            .frame(height: Self.backBarHeight)
            .background(pageColor)
        }
    }

    /// Keeps the edge swipe back working while the navigation bar is hidden.
    struct SwipeBack: UIViewControllerRepresentable {
        let active: Bool
        let hidesBar: Bool

        func makeUIViewController(context: Context) -> SwipeBackController { SwipeBackController() }

        func updateUIViewController(_ controller: SwipeBackController, context: Context) {
            controller.active = active
            controller.hidesBar = hidesBar
        }

        static func dismantleUIViewController(_ controller: SwipeBackController, coordinator: ()) {
            controller.active = false
        }
    }

    final class SwipeBackController: UIViewController, UIGestureRecognizerDelegate {
        var active = false {
            didSet { apply() }
        }

        private weak var stack: UINavigationController?
        private weak var systemDelegate: (any UIGestureRecognizerDelegate)?

        /// A hob opened from search can arrive with the bar still up, on top of the back
        /// button, so it is put away again once the screen is in place.
        var hidesBar = false {
            didSet { hideBar() }
        }

        override func viewDidAppear(_ animated: Bool) {
            super.viewDidAppear(animated)
            apply()
            hideBar()
        }

        private func hideBar() {
            guard hidesBar, viewIfLoaded?.window != nil, let navigationController,
                  !navigationController.isNavigationBarHidden else { return }
            navigationController.setNavigationBarHidden(true, animated: false)
        }

        private func apply() {
            stack = navigationController ?? stack
            guard let recognizer = stack?.interactivePopGestureRecognizer else { return }
            if active {
                if recognizer.delegate !== self {
                    systemDelegate = recognizer.delegate
                    recognizer.delegate = self
                }
                recognizer.isEnabled = true
            } else if recognizer.delegate === self {
                recognizer.delegate = systemDelegate
            }
        }

        func gestureRecognizerShouldBegin(_ gestureRecognizer: UIGestureRecognizer) -> Bool {
            (stack?.viewControllers.count ?? 0) > 1
        }

        /// The page's own scrolling waits for the swipe to give up.
        func gestureRecognizer(
            _ gestureRecognizer: UIGestureRecognizer,
            shouldBeRequiredToFailBy other: UIGestureRecognizer
        ) -> Bool {
            other is UIPanGestureRecognizer
        }
    }

    /// A web view with the load error screen over it.
    struct WebScreen: View {
        let web: WebController

        var body: some View {
            ZStack {
                // Down to the bottom edge, as in the hob apps: the page keeps clear of the home
                // indicator itself. Still ends above the keyboard.
                WebView(webView: web.webView)
                    .ignoresSafeArea(.container, edges: .bottom)
                    .linkErrorAlert(web)
                if !web.hasLoaded, web.loadError == nil { PageLoadingView(web: web) }
                if web.isBlank { BlankPageView(web: web) }
                if let error = web.loadError {
                    ContentUnavailableView {
                        Label("Can't load Hobwork", systemImage: "wifi.exclamationmark")
                    } description: {
                        Text(error)
                    } actions: {
                        Button("Try Again") { web.refresh() }
                            .buttonStyle(FamilyPrimaryButton())
                    }
                    .background(.background)
                }
            }
        }
    }

    /// Covers the page until the first one loads, so a slow start is never a plain white
    /// screen, and offers a way on when it takes long.
    struct PageLoadingView: View {
        static let slowAfter: Duration = .seconds(15)

        let web: WebController
        var slowAfter = Self.slowAfter
        @State private var slow = false

        var body: some View {
            Group {
                if slow {
                    ContentUnavailableView {
                        Label("Still loading", systemImage: "hourglass")
                    } description: {
                        Text("Your Hobwork host is slow to answer.")
                    } actions: {
                        Button("Try Again") {
                            slow = false
                            web.loadAgain()
                        }
                        .buttonStyle(FamilyPrimaryButton())
                    }
                } else {
                    ProgressView("Loading")
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(.background)
            .task(id: slow) {
                guard !slow else { return }
                try? await Task.sleep(for: slowAfter)
                if !Task.isCancelled { slow = true }
            }
        }
    }

    /// The Activity tab: the web Activity page under a native title.
    struct ActivityTab: View {
        let model: AppModel

        var body: some View {
            NavigationStack {
                WebScreen(web: model.activityWeb)
                    .navigationTitle("Activity")
                    .navigationBarTitleDisplayMode(.inline)
            }
        }
    }
#endif
