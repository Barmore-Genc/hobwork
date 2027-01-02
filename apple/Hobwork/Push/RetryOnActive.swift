import Foundation

/// Work that needs the network, such as setting up pushes: tried at once, and again each
/// time the app comes to the front until it succeeds.
@MainActor
final class RetryOnActive {
    private var work: (() async -> Bool)?
    private(set) var pending = false
    private var running = false

    /// New work replaces the old, for example for another host.
    func start(_ work: @escaping () async -> Bool) async {
        self.work = work
        pending = true
        await retry()
    }

    /// A later step of the work failed.
    func failed() {
        if work != nil { pending = true }
    }

    func cancel() {
        work = nil
        pending = false
    }

    func retry() async {
        guard !running else { return }
        running = true
        defer { running = false }
        while pending, let work {
            pending = false
            if await !work() {
                pending = self.work != nil
                return
            }
        }
    }
}
