#if os(iOS)
import Foundation
import Observation

/// The hob list on the Hobs tab: the last one kept on the phone, then the host's.
@MainActor
@Observable
final class HobsModel {
    private(set) var list: [HostHob]
    /// The host did not answer, so `list` is the last one kept on the phone.
    private(set) var offline = false
    private(set) var loaded = false
    private var demoMode = false
    @ObservationIgnored private let cache: HobListCache

    init(cache: HobListCache = HobListCache()) {
        self.cache = cache
        list = cache.read()
    }

    func load(api: HostAPI?) async {
        guard let api else { return }
        do {
            let fresh = try await api.hobs()
            list = fresh
            cache.write(fresh)
            HobShortcuts.update(fresh)
            SpotlightPages.shared.keep(hobs: Set(fresh.map(\.hob)))
            offline = false
        } catch is CancellationError {
            return
        } catch let error as URLError where error.code == .cancelled {
            return
        } catch {
            offline = true
        }
        loaded = true
    }

    /// The demo list: shown as is, never written to the cache.
    func showDemo(_ hobs: [HostHob]) {
        list = hobs
        offline = false
        loaded = true
        demoMode = true
    }

    func isStarred(_ hob: String) -> Bool {
        list.first { $0.hob == hob }?.starred == true
    }

    /// Shows the change at once and puts it back when the host refuses.
    func toggleStar(_ hob: String, api: HostAPI?) async {
        if demoMode, let index = list.firstIndex(where: { $0.hob == hob }) {
            list[index].starred = list[index].starred != true
            return
        }
        guard let api, let index = list.firstIndex(where: { $0.hob == hob }) else { return }
        let before = list
        let starred = list[index].starred != true
        list[index].starred = starred
        do {
            try await api.setStarred(hob: hob, starred: starred)
            await load(api: api)
        } catch {
            list = before
        }
    }

    func clear() {
        demoMode = false
        cache.clear()
        HobShortcuts.clear()
        list = []
        offline = false
        loaded = false
    }
}
#endif
