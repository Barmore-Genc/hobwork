import AppIntents
import SwiftUI
import WidgetKit

/// A Control Center, Lock Screen or Action Button control that runs a hob's action.
struct HobActionControl: ControlWidget {
    var body: some ControlWidgetConfiguration {
        AppIntentControlConfiguration(kind: "dev.bgenc.hobwork.HobAction", intent: HobActionControlIntent.self) { configuration in
            ControlWidgetButton(action: RunHobIntent(action: configuration.action)) {
                Label(configuration.action?.title ?? "Hob Action", systemImage: "bolt.fill")
            }
        }
        .displayName("Hob Action")
        .description("Runs an action of one of your hobs.")
        .promptsForUserConfiguration()
    }
}

/// A control that shows what a hob's widget says, such as a conversion's percentage, and
/// opens the hob. It is asked again when the hob sends an alert or reloads its widgets.
struct HobStatusControl: ControlWidget {
    var body: some ControlWidgetConfiguration {
        AppIntentControlConfiguration(kind: "dev.bgenc.hobwork.HobStatus", provider: HobStatusProvider()) { value in
            ControlWidgetButton(action: OpenHobPageIntent(hob: value.hob, path: value.open)) {
                Label {
                    Text(value.hob.map { HobGrid.displayName($0.id) } ?? "Hob Status")
                    if let status = value.status { Text(status) }
                } icon: {
                    Image(systemName: value.hob.map { HobGrid.symbol($0.id) } ?? "gauge.with.dots.needle.50percent")
                }
            }
        }
        .displayName("Hob Status")
        .description("Shows one line from a hob, and opens it.")
        .promptsForUserConfiguration()
    }
}

struct HobStatusControlIntent: ControlConfigurationIntent {
    static let title: LocalizedStringResource = "Hob Status"

    @Parameter(title: "Hob")
    var hob: HobEntity?

    init() {}
}

struct HobStatusProvider: AppIntentControlValueProvider {
    struct Value {
        var hob: HobEntity?
        var status: String?
        var open: String?
    }

    func previewValue(configuration: HobStatusControlIntent) -> Value {
        Value(hob: configuration.hob, status: nil, open: nil)
    }

    func currentValue(configuration: HobStatusControlIntent) async throws -> Value {
        var value = previewValue(configuration: configuration)
        guard let hob = configuration.hob?.id, let api = HostAPI.stored else { return value }
        do {
            let content = try await api.widget(hob: hob)
            WidgetCache.save(content, as: "hob-\(hob)", host: api.host, now: .now)
            value.status = content.statusLine
            value.open = content.open
        } catch {
            let cached: Cached<WidgetContent>? = WidgetCache.load("hob-\(hob)", host: api.host)
            value.status = cached?.value.statusLine
            value.open = cached?.value.open
        }
        return value
    }
}

/// A control that opens a page of a hob.
struct HobPageControl: ControlWidget {
    var body: some ControlWidgetConfiguration {
        AppIntentControlConfiguration(kind: "dev.bgenc.hobwork.HobPage", intent: HobPageControlIntent.self) { configuration in
            ControlWidgetButton(action: OpenHobPageIntent(hob: configuration.hob, path: configuration.path)) {
                Label(configuration.hob.map { HobGrid.displayName($0.id) } ?? "Hob Page", systemImage: "rectangle.portrait.on.rectangle.portrait")
            }
        }
        .displayName("Hob Page")
        .description("Opens a hob in Hobwork.")
        .promptsForUserConfiguration()
    }
}
