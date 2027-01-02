#if HOB_WICKULA
    import AppIntents

    /// Opens Wickula at the candle to light next. Runs in the app, which the app and its
    /// widget extension both have to compile for.
    struct LightCandleIntent: AppIntent {
        static let title: LocalizedStringResource = "Light a Candle"
        static let description = IntentDescription("Opens Wickula at the candle to light next.")
        static let supportedModes: IntentModes = .foreground(.immediate)

        @MainActor
        func perform() async throws -> some IntentResult {
            if let link = HobLink.lightCandle { HobPageOpener.open(link) }
            return .result()
        }
    }
#endif
