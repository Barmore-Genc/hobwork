import Foundation

/// Events a hob app owes its host. Each is stored before it is sent and removed once the host
/// has it, so a button pressed offline is not lost. They go out in the order they happened.
@MainActor
final class EventOutbox {
    private let queue: any EventQueue
    private let deliver: @MainActor (DeviceEvent) async throws -> Void
    private let unauthorized: @MainActor () -> Void
    private var running: Task<Void, Never>?

    init(
        queue: any EventQueue,
        deliver: @escaping @MainActor (DeviceEvent) async throws -> Void,
        unauthorized: @escaping @MainActor () -> Void
    ) {
        self.queue = queue
        self.deliver = deliver
        self.unauthorized = unauthorized
    }

    func send(_ event: DeviceEvent) async {
        queue.append(event)
        await flush()
    }

    /// Sends what waits, for the app coming to the front.
    func flush() async {
        if let running { return await running.value }
        let task = Task {
            await drain()
            running = nil
        }
        running = task
        await task.value
    }

    /// For signing out: another host must not get these.
    func clear() {
        queue.removeAll()
    }

    private func drain() async {
        while let event = queue.events.first {
            do {
                try await deliver(event)
            } catch HostError.unauthorized {
                unauthorized()
                return
            } catch let HostError.failed(status, _) where (400 ..< 500).contains(status) && status != 408 && status != 429 {
                // The host will never take it, and it would hold back all the others.
            } catch {
                return
            }
            // Cleared while it was on its way.
            if queue.events.first == event { queue.removeFirst() }
        }
    }
}
