import SwiftUI

extension View {
    /// Says that a page did not open, over the one that stays.
    func linkErrorAlert(_ web: WebController) -> some View {
        alert(
            "Couldn't Open That Page",
            isPresented: Binding(get: { web.linkError != nil }, set: { if !$0 { web.linkError = nil } })
        ) {
            Button("Try Again") { web.retryRequested() }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text(web.linkError ?? "")
        }
    }
}
