import XCTest
import UIKit

/// Drives the in-app BIP-39 keyboard the import screen renders. The shared UI
/// draws its own keys and never mounts an input, so entries are letter taps
/// plus candidate picks; Paste is an explicit button. Kept as an extension so
/// every import-dependent test class uses the same interaction.
extension XCUIApplication {
    /// Commits one word: types letters until the exact candidate appears and
    /// taps it, falling back to typing the whole word and pressing Space.
    func enterMnemonicWord(_ word: String) {
        for (index, character) in word.enumerated() {
            let key = buttons[String(character)]
            XCTAssertTrue(
                key.waitForExistence(timeout: 10),
                "missing keyboard key \(character)\n\(debugDescription)"
            )
            key.tap()
            guard index >= 1 else { continue }
            let candidate = buttons[word]
            if candidate.waitForExistence(timeout: 2) {
                candidate.tap()
                return
            }
        }
        let space = buttons["Space"]
        XCTAssertTrue(space.waitForExistence(timeout: 5), "Space key missing\n\(debugDescription)")
        space.tap()
    }

    func enterMnemonicPhrase(_ words: [String]) {
        for word in words {
            enterMnemonicWord(word)
        }
    }

    /// Types the whole word letter by letter and commits it with the Space
    /// key, exercising the no-candidate path.
    func typeMnemonicWordWithSpace(_ word: String) {
        for character in word {
            let key = buttons[String(character)]
            XCTAssertTrue(
                key.waitForExistence(timeout: 10),
                "missing keyboard key \(character)\n\(debugDescription)"
            )
            key.tap()
        }
        let space = buttons["Space"]
        XCTAssertTrue(space.waitForExistence(timeout: 5), "Space key missing\n\(debugDescription)")
        space.tap()
    }

    /// The import page renders no input, so the system keyboard must stay
    /// closed: its first QuickType use is what pulls the cellular-data prompt.
    func assertNoSystemKeyboard(file: StaticString = #filePath, line: UInt = #line) {
        XCTAssertEqual(
            keyboards.count, 0,
            "system keyboard appeared during import", file: file, line: line
        )
        XCTAssertEqual(
            textFields.count, 0,
            "a text field is present on the import page", file: file, line: line
        )
        XCTAssertEqual(
            textViews.count, 0,
            "a text view is present on the import page", file: file, line: line
        )
    }

    /// Writes `text` and reads it back immediately, so a refused write fails
    /// here instead of surfacing later as a wrong word count.
    ///
    /// iOS only lets the frontmost app write the pasteboard, and terminating
    /// the app under test hands focus to SpringBoard rather than to the
    /// runner, so the runner is explicitly activated first. Callers must
    /// terminate the app first and launch it afterwards.
    func writePasteboardFromRunner(
        _ text: String,
        file: StaticString = #filePath,
        line: UInt = #line
    ) {
        let runnerIsForeground = activateRunner()
        UIPasteboard.general.string = text
        let readBack = UIPasteboard.general.string
        let emptyWrite = text.isEmpty && (readBack ?? "").isEmpty
        guard readBack == text || emptyWrite else {
            let activation = runnerIsForeground
                ? "runner 已在前台，写入仍被拒"
                : "runner.activate() 后仍无法取得前台"
            XCTFail(
                "runner 无法在 App 启动前取得前台剪贴板写权限（\(activation)）：wrote " +
                    "\(text.count) chars, " +
                    "read back \(readBack.map { "\($0.count) chars" } ?? "nil")",
                file: file, line: line
            )
            return
        }
    }

    /// Brings the test runner itself to the foreground and reports whether it
    /// got there within `timeout`.
    @discardableResult
    private func activateRunner(timeout: TimeInterval = 5) -> Bool {
        guard let bundleId = Bundle.main.bundleIdentifier else {
            return false
        }
        let runner = XCUIApplication(bundleIdentifier: bundleId)
        runner.activate()
        let deadline = Date().addingTimeInterval(timeout)
        while Date() < deadline {
            if runner.state == .runningForeground {
                return true
            }
            Thread.sleep(forTimeInterval: 0.1)
        }
        return runner.state == .runningForeground
    }

    /// Uses the explicit Paste button and waits for the word count, answering
    /// the system "Allow Paste" consent when it is shown.
    func tapPaste(expectingWordCount count: Int, timeout: TimeInterval = 30) {
        tap("Paste")
        let expected = staticTexts["\(count) words"]
        XCTAssertTrue(
            waitForPasteOutcome(timeout: timeout) { expected.exists },
            "paste did not reach \(count) words\n\(debugDescription)"
        )
    }

    /// Taps Paste after the caller has prepared the pasteboard and waits for
    /// the shared failure notice (refused read, empty clipboard, …).
    func pasteExpectingNotice(_ notice: String, timeout: TimeInterval = 30) {
        tap("Paste")
        XCTAssertTrue(
            waitForPasteOutcome(timeout: timeout) { self.staticTexts[notice].exists },
            "missing paste notice: \(notice)\n\(debugDescription)"
        )
    }

    /// Answers the system "Allow Paste" alert whenever it appears while the
    /// outcome is pending; the alert can surface in the app's layer or in
    /// SpringBoard depending on the OS build.
    private func waitForPasteOutcome(
        timeout: TimeInterval,
        _ outcome: () -> Bool
    ) -> Bool {
        let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        let deadline = Date().addingTimeInterval(timeout)
        while Date() < deadline {
            let alerts = self.alerts.allElementsBoundByIndex
                + springboard.alerts.allElementsBoundByIndex
            for alert in alerts {
                for label in ["允许粘贴", "Allow Paste", "Allow", "允许"] {
                    let allow = alert.buttons[label]
                    if allow.exists, allow.isHittable {
                        allow.tap()
                        break
                    }
                }
            }
            if outcome() {
                return true
            }
            Thread.sleep(forTimeInterval: 0.5)
        }
        return outcome()
    }

    private func tap(_ label: String) {
        let button = buttons[label]
        XCTAssertTrue(
            button.waitForExistence(timeout: 10),
            "missing control: \(label)\n\(debugDescription)"
        )
        button.tap()
    }
}
