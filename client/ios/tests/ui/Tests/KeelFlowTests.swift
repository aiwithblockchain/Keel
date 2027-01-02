import XCTest

final class KeelFlowTests: XCTestCase {
    private var app: XCUIApplication!
    private let password = TestCredentials.master
    private let appBundleId = "com.huaxia.keel"

    override func setUpWithError() throws {
        guard TestCredentials.createAccountAllowed else {
            throw XCTSkip(
                "requires a fresh onboarding account: set KEEL_TEST_CREATE_ACCOUNT=1 "
                    + "with a clean install (KEEL_TEST_CLEAN_INSTALL=1 in ios-ui-test.sh); "
                    + "default runs reuse this device's existing account"
            )
        }
        continueAfterFailure = false
        // The app persists a real vault on disk. This specialized flow only
        // runs with the explicit new-account opt-in and a clean install
        // (KEEL_TEST_CLEAN_INSTALL=1 in ios-ui-test.sh); a fresh launch must
        // land on onboarding. Default reuse runs skip instead of clearing data
        // or creating an account.
        app = XCUIApplication(bundleIdentifier: appBundleId)
        // The physical test device runs a zh-Hans system, while every locator
        // below matches the English (fallback) strings. Force the app's
        // preferred language so the WebView renders English regardless of the
        // phone's OS language.
        app.launchArguments += ["-AppleLanguages", "(en)", "-AppleLocale", "en_US"]
        app.launch()
        let create = app.buttons.matching(
            NSPredicate(format: "label CONTAINS %@", "Create new identity")
        ).firstMatch
        XCTAssertTrue(
            create.waitForExistence(timeout: 30),
            "expected a clean install to reach onboarding"
        )
    }

    private func shot(_ name: String) {
        let attachment = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
    }

    private func tap(_ label: String, timeout: TimeInterval = 15) {
        let exact = app.buttons[label]
        if exact.waitForExistence(timeout: 3) {
            exact.tap()
            return
        }
        // WebKit sometimes concatenates a button's child text into one label,
        // so fall back to a contains match.
        let any = app.buttons.matching(
            NSPredicate(format: "label CONTAINS %@", label)
        ).firstMatch
        if any.waitForExistence(timeout: timeout) {
            any.tap()
            return
        }
        XCTFail("missing control: \(label)")
    }

    private func waitForStaticText(_ label: String, timeout: TimeInterval = 15) {
        XCTAssertTrue(
            app.staticTexts[label].waitForExistence(timeout: timeout),
            "missing text: \(label)"
        )
    }

    /// Home-screen anchor: the old "Unlocked" label is gone, and the Chats
    /// root's header lock button (aria-label "Lock now", or 立即锁定 on a zh
    /// system) is the stable signal that the vault is unlocked.
    /// The predicate covers only the en and zh literals; a new language must
    /// add its literal here.
    private var homeLockButton: XCUIElement {
        app.buttons.matching(
            NSPredicate(format: "label == %@ OR label == %@", "Lock now", "立即锁定")
        ).firstMatch
    }

    private func waitForHome(timeout: TimeInterval = 20) {
        XCTAssertTrue(
            homeLockButton.waitForExistence(timeout: timeout),
            "home screen (Lock now) did not appear"
        )
    }

    private func dismissKeyboard() {
        // The WKWebView keyboard accessory offers Done; without dismissing it
        // the keyboard overlays the form's buttons and swallows their taps.
        let done = app.buttons["Done"]
        if done.waitForExistence(timeout: 2), done.isHittable {
            done.tap()
        } else {
            // The accessory bar belongs to the system keyboard, so its label
            // follows the device language rather than the app's: a zh-Hans
            // phone shows 完成 instead of Done.
            let localizedDone = app.buttons["完成"]
            if localizedDone.waitForExistence(timeout: 2), localizedDone.isHittable {
                localizedDone.tap()
            }
        }
        let keyboard = app.keyboards.firstMatch
        let gone = XCTNSPredicateExpectation(
            predicate: NSPredicate(format: "exists == false"),
            object: keyboard
        )
        _ = XCTWaiter.wait(for: [gone], timeout: 5)
    }

    private func typePassword(_ field: XCUIElement, _ text: String) {
        for _ in 0..<3 {
            field.tap()
            let focus = XCTNSPredicateExpectation(
                predicate: NSPredicate(format: "hasKeyboardFocus == true"),
                object: field
            )
            if XCTWaiter.wait(for: [focus], timeout: 3) == .completed {
                field.typeText(text)
                return
            }
        }
        XCTFail("password field did not take keyboard focus")
    }

    /// Parses a mnemonic cell label such as "1 anchor" or "1\nanchor".
    private func numberedWord(_ label: String) -> (position: Int, word: String)? {
        let trimmed = label.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let regex = try? NSRegularExpression(
            pattern: "^([0-9]{1,2})[^A-Za-z0-9]*([A-Za-z]+)$"
        ) else {
            return nil
        }
        let range = NSRange(trimmed.startIndex..<trimmed.endIndex, in: trimmed)
        guard let match = regex.firstMatch(in: trimmed, range: range),
              let positionRange = Range(match.range(at: 1), in: trimmed),
              let wordRange = Range(match.range(at: 2), in: trimmed),
              let position = Int(trimmed[positionRange]) else {
            return nil
        }
        return (position, trimmed[wordRange].lowercased())
    }

    private func isSingleWord(_ label: String) -> Bool {
        label.range(of: "^[a-z]+$", options: .regularExpression) != nil
    }

    /// Reads the 12 words rendered on the recovery-phrase page. WebKit may
    /// expose each cell as one static text ("1 anchor"), as separate number and
    /// word nodes, or as generic elements, so try the labelled forms first and
    /// fall back to the grid's reading order.
    private func extractWordsOnce() -> [String] {
        var scopes: [XCUIElementQuery] = [app.staticTexts]
        scopes.append(app.otherElements)

        for query in scopes {
            let elements = query.allElementsBoundByIndex.filter { $0.exists }

            var byPosition: [Int: String] = [:]
            for element in elements {
                if let parsed = numberedWord(element.label) {
                    byPosition[parsed.position] = parsed.word
                }
            }
            if byPosition.count == 12 {
                return (1...12).compactMap { byPosition[$0] }
            }

            // Fallback: number nodes and word nodes are separate. The word
            // cells are the only single lowercase tokens on this page; sort
            // them by the grid's reading order.
            let words = elements
                .filter { isSingleWord($0.label) && $0.elementType != .button }
                .sorted {
                    if abs($0.frame.minY - $1.frame.minY) > 4 {
                        return $0.frame.minY < $1.frame.minY
                    }
                    return $0.frame.minX < $1.frame.minX
                }
                .map { $0.label.lowercased() }
            if words.count >= 12 {
                return Array(words.prefix(12))
            }
        }
        return []
    }

    private func readMnemonicWords(timeout: TimeInterval = 20) -> [String] {
        // Never print the words or the app hierarchy here: this page displays
        // the app-generated recovery phrase, which is answered only from screen.
        XCTAssertTrue(
            app.buttons["I wrote it down"].waitForExistence(timeout: timeout),
            "recovery-phrase page did not appear"
        )
        let deadline = Date().addingTimeInterval(timeout)
        var words: [String] = []
        repeat {
            words = extractWordsOnce()
            if words.count == 12 {
                return words
            }
            Thread.sleep(forTimeInterval: 0.25)
        } while Date() < deadline

        XCTFail("could not read 12 words from the recovery-phrase page (got \(words.count))")
        return words
    }

    private func confirmWord(_ position: Int, in words: [String]) {
        guard position >= 1, position <= words.count else {
            XCTFail("confirmation asked for position \(position) outside the phrase")
            return
        }
        let answer = words[position - 1]
        let prompt = app.staticTexts["Word #\(position)"]
        XCTAssertTrue(prompt.waitForExistence(timeout: 10), "missing prompt Word #\(position)")

        let candidates = app.buttons.allElementsBoundByIndex.filter { $0.label == answer }
        XCTAssertFalse(candidates.isEmpty, "no option offering the expected word for word #\(position)")
        if candidates.count == 1 {
            candidates[0].tap()
            return
        }
        // The same word may be offered in more than one block; pick the option
        // directly under this prompt.
        let below = candidates
            .filter { $0.frame.midY >= prompt.frame.midY }
            .sorted { $0.frame.midY < $1.frame.midY }
        (below.first ?? candidates[0]).tap()
    }

    func testCreateLockUnlock() throws {
        shot("01-onboarding-root")

        // Step 1: choose create; the unaccepted terms open the gate first.
        tap("Create new identity")
        tap("Agree and continue", timeout: 10)

        // Step 2: read whatever the kernel generated, then answer confirmation
        // from the words actually shown.
        let words = readMnemonicWords()
        tap("I wrote it down")

        let firstPrompt = app.staticTexts.matching(
            NSPredicate(format: "label BEGINSWITH 'Word #'")
        ).firstMatch
        XCTAssertTrue(firstPrompt.waitForExistence(timeout: 10), "confirmation page did not appear")
        let positions = app.staticTexts.allElementsBoundByIndex
            .compactMap { prompt -> Int? in
                guard prompt.label.hasPrefix("Word #") else { return nil }
                return Int(prompt.label.replacingOccurrences(of: "Word #", with: ""))
            }
            .sorted()
        XCTAssertEqual(positions.count, 3, "expected 3 confirmation prompts, got \(positions)")
        print("CONFIRM-POSITIONS: \(positions)")
        for position in positions {
            confirmWord(position, in: words)
        }

        let continueButton = app.buttons["Continue"]
        let enabled = XCTNSPredicateExpectation(
            predicate: NSPredicate(format: "isEnabled == true"),
            object: continueButton
        )
        XCTAssertEqual(
            XCTWaiter.wait(for: [enabled], timeout: 10), .completed,
            "confirmation did not complete"
        )
        continueButton.tap()

        // Step 3: local password.
        waitForStaticText("Set a local password")
        let fields = app.secureTextFields.allElementsBoundByIndex
        XCTAssertEqual(fields.count, 2, "expected two password fields, got \(fields.count)")
        typePassword(fields[0], password)
        typePassword(fields[1], password)
        dismissKeyboard()
        shot("04-password-filled")
        tap("Continue")

        // Step 4: the kernel commits the vault (disk write + crypto).
        waitForStaticText("Set your nickname", timeout: 40)
        waitForStaticText("Your address", timeout: 10)
        app.enterOnboardingNickname(TestCredentials.nickname)
        shot("05-created")
        tap("Next")

        // Step 5: the pre-use notice; the acknowledgement enables the primary.
        waitForStaticText("Four things to know before you start", timeout: 15)
        tap("I have read and understand these four points")
        let noticeStart = app.buttons["I understand — get started"]
        XCTAssertTrue(
            noticeStart.waitForExistence(timeout: 10),
            "I understand — get started missing on the notice page"
        )
        let noticeStartEnabled = XCTNSPredicateExpectation(
            predicate: NSPredicate(format: "isEnabled == true"),
            object: noticeStart
        )
        XCTAssertEqual(
            XCTWaiter.wait(for: [noticeStartEnabled], timeout: 10), .completed,
            "I understand — get started stayed disabled after acknowledging the notice"
        )
        noticeStart.tap()

        // Home, then lock, then unlock with the password.
        waitForHome(timeout: 15)
        tap("Lock now")
        shot("06-locked")
        waitForStaticText("Locked", timeout: 15)

        let lockField = app.secureTextFields.firstMatch
        XCTAssertTrue(lockField.waitForExistence(timeout: 10), "lock password field missing")
        tap("Unlock")
        waitForStaticText("Enter your password.", timeout: 10)

        typePassword(lockField, password)
        dismissKeyboard()
        shot("07-lock-filled")
        tap("Unlock")
        waitForHome(timeout: 20)
        shot("08-unlocked")
    }
}
