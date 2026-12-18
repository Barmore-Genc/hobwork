/// Which build this is: the household build, or the public build made by passing
/// `HOBWORK_EDITION_CONDITIONS=PUBLIC` to `xcodebuild`. Later tasks hide household-only
/// features in the public build.
enum Edition {
    #if PUBLIC
        static let isPublic = true
    #else
        static let isPublic = false
    #endif
}
