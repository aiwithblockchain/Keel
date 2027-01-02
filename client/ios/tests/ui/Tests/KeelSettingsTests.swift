import XCTest

/// Drives the shared Settings surface: password change and the duress toggle.
///
/// Self-contained: this specialized class creates its own vault from a clean
/// onboarding and runs only with explicit `KEEL_TEST_CREATE_ACCOUNT=1` plus a
/// clean install (`KEEL_TEST_CLEAN_INSTALL=1` in ios-ui-test.sh); default reuse
/// runs skip instead of clearing data or creating an account. The duress erase
/// path is covered by its own acceptance; this test never enters the duress
/// password on the lock screen.
final class KeelSettingsTests: XCTestCase {
    private var app: XCUIApplication!
    private let password = TestCredentials.master
    private let changedPassword = TestCredentials.changed
    private let duressPassword = TestCredentials.duress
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
        app = XCUIApplication(bundleIdentifier: appBundleId)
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
        let done = app.buttons["Done"]
        if done.waitForExistence(timeout: 2), done.isHittable {
            done.tap()
        } else {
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
        let below = candidates
            .filter { $0.frame.midY >= prompt.frame.midY }
            .sorted { $0.frame.midY < $1.frame.midY }
        (below.first ?? candidates[0]).tap()
    }

    private func completeOnboardingAndReachHome() {
        shot("s01-onboarding-root")
        tap("Create new identity")
        tap("Agree and continue", timeout: 10)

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

        waitForStaticText("Set a local password")
        let fields = app.secureTextFields.allElementsBoundByIndex
        XCTAssertEqual(fields.count, 2, "expected two password fields, got \(fields.count)")
        typePassword(fields[0], password)
        typePassword(fields[1], password)
        dismissKeyboard()
        tap("Continue")

        waitForStaticText("Set your nickname", timeout: 40)
        app.enterOnboardingNickname(TestCredentials.nickname)
        tap("Next")
        finishNoticeStep()
        waitForHome(timeout: 15)
        shot("s02-home-unlocked")
    }

    /// Step 5: the pre-use notice. Ticking the acknowledgement enables the
    /// primary button, which finishes onboarding.
    private func finishNoticeStep() {
        waitForStaticText("Four things to know before you start", timeout: 15)
        tap("I have read and understand these four points")
        let start = app.buttons["I understand — get started"]
        XCTAssertTrue(
            start.waitForExistence(timeout: 10),
            "I understand — get started missing on the notice page"
        )
        let startEnabled = XCTNSPredicateExpectation(
            predicate: NSPredicate(format: "isEnabled == true"),
            object: start
        )
        XCTAssertEqual(
            XCTWaiter.wait(for: [startEnabled], timeout: 10), .completed,
            "I understand — get started stayed disabled after acknowledging the notice"
        )
        start.tap()
    }

    private func openSecurity() {
        tap("Settings")
        waitForStaticText("Settings", timeout: 10)
        // The security group's row (and the page title) read "Lock & password"
        // (settingsSections.ts:108, SettingsScreen.tsx:723-724); the old
        // "Security & Privacy" label no longer exists anywhere.
        tap("Lock & password")
        waitForStaticText("Lock & password", timeout: 10)
    }

    private func openPasswordPage() {
        tap("Change password")
        waitForStaticText("Change password", timeout: 10)
    }

    private func fillPasswordFields(current: String, new: String) {
        let fields = app.secureTextFields.allElementsBoundByIndex
        XCTAssertEqual(fields.count, 3, "expected three password fields, got \(fields.count)")
        typePassword(fields[0], current)
        typePassword(fields[1], new)
        typePassword(fields[2], new)
        dismissKeyboard()
    }

    private func duressRow() -> XCUIElement {
        app.buttons.matching(
            NSPredicate(format: "label CONTAINS %@", "Self-destruct password")
        ).firstMatch
    }

    /// Restarts the app and unlocks with the shared password. The unlock also
    /// proves the password change was written to disk: if the old master
    /// password had survived anywhere, it would be rejected here.
    private func relaunchAndUnlock() {
        app.terminate()
        app.launch()
        waitForStaticText("Locked", timeout: 30)
        let field = app.secureTextFields.firstMatch
        XCTAssertTrue(
            field.waitForExistence(timeout: 10),
            "lock password field missing after relaunch"
        )
        tap("Unlock")
        waitForStaticText("Enter your password.", timeout: 10)
        typePassword(field, password)
        dismissKeyboard()
        tap("Unlock")
        waitForHome(timeout: 20)
    }

    func testPasswordChangeAndDuressToggle() throws {
        completeOnboardingAndReachHome()

        // --- password change: wrong current password ---------------------
        openSecurity()
        shot("s03-security")
        openPasswordPage()
        fillPasswordFields(current: TestCredentials.master + "-wrong", new: changedPassword)
        tap("Save")
        waitForStaticText("Incorrect password.", timeout: 15)
        shot("s04-password-rejected")

        // Back to Security; the rejected form is cleared on the way out.
        tap("Back")
        waitForStaticText("Lock & password", timeout: 10)
        openPasswordPage()
        fillPasswordFields(current: password, new: changedPassword)
        tap("Save")
        waitForStaticText("Saved.", timeout: 15)
        shot("s05-password-saved")

        // --- old password is dead, new password unlocks ------------------
        // Save success returns to Security by itself (SettingsScreen.tsx:568), so one Back reaches root.
        tap("Back")
        waitForStaticText("Settings", timeout: 10)
        // The settings root has no Back button; leave through the Chats tab.
        tap("Chats")
        waitForHome(timeout: 10)
        tap("Lock now")
        waitForStaticText("Locked", timeout: 15)
        tap("Unlock")
        waitForStaticText("Enter your password.", timeout: 10)

        let lockField = app.secureTextFields.firstMatch
        XCTAssertTrue(lockField.waitForExistence(timeout: 10), "lock password field missing")
        typePassword(lockField, password)
        dismissKeyboard()
        tap("Unlock")
        waitForStaticText("Incorrect password.", timeout: 15)
        waitForStaticText("Locked", timeout: 10)
        shot("s06-old-password-rejected")

        XCTAssertTrue(lockField.waitForExistence(timeout: 10), "lock password field missing")
        typePassword(lockField, changedPassword)
        dismissKeyboard()
        tap("Unlock")
        waitForHome(timeout: 20)
        shot("s07-new-password-unlocked")

        // --- restore the shared test password ---------------------------
        openSecurity()
        openPasswordPage()
        fillPasswordFields(current: changedPassword, new: password)
        tap("Save")
        waitForStaticText("Saved.", timeout: 15)

        // --- duress: enable then disable --------------------------------
        let row = duressRow()
        XCTAssertTrue(row.waitForExistence(timeout: 10), "duress row missing")
        XCTAssertTrue(row.label.contains("Off"), "duress should start off: \(row.label)")
        row.tap()
        waitForStaticText("Self-destruct password", timeout: 10)

        let enableFields = app.secureTextFields.allElementsBoundByIndex
        XCTAssertEqual(enableFields.count, 3, "expected three duress fields, got \(enableFields.count)")
        typePassword(enableFields[0], password)
        typePassword(enableFields[1], duressPassword)
        typePassword(enableFields[2], duressPassword)
        dismissKeyboard()
        // The enable sheet's confirm button reads "Turn on" (i18n.ts:1228,
        // SettingsScreen.tsx:1641-1642), not "Save".
        tap("Turn on")
        waitForStaticText("Saved.", timeout: 15)
        let enabledRow = duressRow()
        XCTAssertTrue(enabledRow.waitForExistence(timeout: 10), "duress row missing after enable")
        XCTAssertTrue(enabledRow.label.contains("On"), "duress should be on: \(enabledRow.label)")
        shot("s08-duress-on")

        // The setting must survive a relaunch. Unlocking here also proves the
        // restored master password reached disk, not the changed one.
        relaunchAndUnlock()
        openSecurity()
        let persistedOnRow = duressRow()
        XCTAssertTrue(
            persistedOnRow.waitForExistence(timeout: 10),
            "duress row missing after relaunch"
        )
        XCTAssertTrue(
            persistedOnRow.label.contains("On"),
            "duress should still be on after relaunch: \(persistedOnRow.label)"
        )
        shot("s09-duress-on-persisted")

        persistedOnRow.tap()
        waitForStaticText("Once disabled, the self-destruct password stops working.", timeout: 10)
        let disableFields = app.secureTextFields.allElementsBoundByIndex
        XCTAssertEqual(disableFields.count, 1, "expected one duress field, got \(disableFields.count)")
        typePassword(disableFields[0], password)
        dismissKeyboard()
        // The disable sheet's confirm button reads "Turn off" (i18n.ts:1229).
        tap("Turn off")
        waitForStaticText("Saved.", timeout: 15)
        let disabledRow = duressRow()
        XCTAssertTrue(disabledRow.waitForExistence(timeout: 10), "duress row missing after disable")
        XCTAssertTrue(disabledRow.label.contains("Off"), "duress should be off: \(disabledRow.label)")
        shot("s10-duress-off")

        // The disabled flag must persist across a relaunch as well.
        relaunchAndUnlock()
        openSecurity()
        let persistedOffRow = duressRow()
        XCTAssertTrue(
            persistedOffRow.waitForExistence(timeout: 10),
            "duress row missing after relaunch"
        )
        XCTAssertTrue(
            persistedOffRow.label.contains("Off"),
            "duress should still be off after relaunch: \(persistedOffRow.label)"
        )
        shot("s11-duress-off-persisted")
    }
}
