import Foundation

enum TestCredentials {
    private static func required(_ key: String) -> String {
        guard let value = ProcessInfo.processInfo.environment[key],
              !value.isEmpty else {
            fatalError("\(key) is required; export it before running UI tests")
        }
        return value
    }

    static var master: String { required("KEEL_TEST_PASSWORD") }
    static var changed: String { required("KEEL_TEST_NEW_PASSWORD") }
    static var duress: String { required("KEEL_TEST_DURESS") }
}
