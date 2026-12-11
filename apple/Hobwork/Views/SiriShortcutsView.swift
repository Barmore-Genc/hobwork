import AppIntents
import SwiftUI

/// What to say to Siri for each hob, and the way to the app's shortcuts in the Shortcuts app.
struct SiriShortcutsView: View {
    @State private var phrases: SiriPhrases?
    @State private var error: String?

    var body: some View {
        Form {
            Section {
                ShortcutsLink()
                    .shortcutsLinkStyle(.automaticOutline)
                    .frame(maxWidth: .infinity)
                    .listRowBackground(Color.clear)
            } footer: {
                Text("Siri knows these already, with nothing to set up. In the Shortcuts app you can also put one on your home screen or the Action Button, or give it your own phrase.")
            }
            if let phrases {
                if !phrases.actions.isEmpty {
                    Section("Actions") { rows(phrases.actions) }
                }
                Section("Open a Hob") { rows(phrases.hobs) }
            } else if let error {
                Section {
                    Text(error)
                    Button("Try Again") { Task { await load() } }
                }
            } else {
                Section { ProgressView().frame(maxWidth: .infinity) }
            }
        }
        .navigationTitle("Siri Shortcuts")
        .navigationBarTitleDisplayMode(.inline)
        .task { await load() }
    }

    private func rows(_ phrases: [SiriPhrases.Phrase]) -> some View {
        ForEach(phrases) { phrase in
            VStack(alignment: .leading) {
                Text(phrase.title)
                Text("“Hey Siri, \(phrase.say)”")
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
            }
        }
    }

    private func load() async {
        error = nil
        do {
            phrases = try await SiriPhrases(hobs: HobDirectory.hobs())
            // Siri learns hobs and actions added since the app started.
            HobworkShortcuts.updateAppShortcutParameters()
        } catch let failure as HobIntentError {
            error = String(localized: failure.localizedStringResource)
        } catch {
            self.error = error.localizedDescription
        }
    }
}
