import XCTest

/// Real-device only. Exercises Face ID on the soft lock screen, which is the
/// only lock screen with a biometric entry: `Lock now` is a hard lock (password
/// only), and the soft lock engages only after the app has been in the
/// background for 120s (`SOFT_LOCK_AFTER_MS`), so every Face ID step waits
/// 130s in the background. Enabling duress removes the biometric wrap on
/// purpose, so the duress stage must fall back to the password.
///
/// Do not add this class to `ios-ui-test.sh`: the simulator has no Face ID and
/// the system prompt can never be completed there.
final class KeelFaceIDTests: XCTestCase {
    private var app: XCUIApplication!
    private let appBundleId = "com.huaxia.keel"
    private let password = TestCredentials.master
    private let changedPassword = TestCredentials.changed
    private let duressPassword = TestCredentials.duress
    private var systemAlertMonitor: NSObjectProtocol?
    /// Android acceptance lib.mjs TEST_MNEMONIC: valid BIP-39 checksum.
    private let vector =
        "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about"

    /// The soft lock needs 120s; 130s leaves margin without ever reaching the
    /// 1h hard-lock interval.
    private let backgroundSeconds: TimeInterval = 130

    override func setUpWithError() throws {
        continueAfterFailure = false
        app = XCUIApplication(bundleIdentifier: appBundleId)
        app.launchArguments += ["-AppleLanguages", "(en)", "-AppleLocale", "en_US"]
        // XCUITest's built-in handler answers the cellular-data consent alert
        // with "不允许", which can break the app under test. Answer it
        // explicitly and keep a generic fallback for other system alerts.
        systemAlertMonitor = addUIInterruptionMonitor(withDescription: "system alerts") { alert in
            let texts = ([alert.label] + alert.staticTexts.allElementsBoundByIndex.map { $0.label })
                .joined(separator: " ")
            let cellularData = ["使用无线数据", "无线数据", "Cellular", "wireless data"]
                .contains { texts.localizedCaseInsensitiveContains($0) }
            if cellularData {
                for label in ["允许", "Allow"] {
                    let allow = alert.buttons[label]
                    if allow.exists {
                        allow.tap()
                        return true
                    }
                }
            }
            // Generic fallback: tap the default (rightmost) button rather than
            // leaving the test stuck on an unexpected system alert.
            if let last = alert.buttons.allElementsBoundByIndex.last {
                last.tap()
                return true
            }
            return false
        }
        app.launch()
        let create = app.buttons.matching(
            NSPredicate(format: "label CONTAINS %@", "Create new identity")
        ).firstMatch
        XCTAssertTrue(
            create.waitForExistence(timeout: 30),
            "expected a clean install to reach onboarding, got:\n\(app.debugDescription)"
        )
        // Fresh install: answer the one-time cellular-data consent before any
        // typing starts.
        dismissCellularDataAlertIfPresent(seconds: 10)
    }

    override func tearDownWithError() throws {
        if let systemAlertMonitor {
            removeUIInterruptionMonitor(systemAlertMonitor)
        }
        systemAlertMonitor = nil
    }

    /// The cellular-data consent alert appears once after a fresh install and
    /// can land mid-`typeText`. On a real device the interruption monitor can
    /// fail to reach SpringBoard (kAXErrorServerNotFound), so this polls
    /// SpringBoard directly and taps Allow; the monitor stays as the fallback
    /// for an alert that surfaces later.
    @discardableResult
    private func dismissCellularDataAlertIfPresent(seconds: TimeInterval = 10) -> Bool {
        let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        let deadline = Date().addingTimeInterval(seconds)
        repeat {
            let alerts = springboard.alerts
            if alerts.firstMatch.exists {
                for alert in alerts.allElementsBoundByIndex {
                    for label in ["允许", "Allow"] {
                        let allow = alert.buttons[label]
                        if allow.exists, allow.isHittable {
                            allow.tap()
                            return true
                        }
                    }
                }
            }
            Thread.sleep(forTimeInterval: 1)
        } while Date() < deadline
        return false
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
        XCTFail("missing control: \(label)\n\(app.debugDescription)")
    }

    private func waitForStaticText(_ label: String, timeout: TimeInterval = 15) {
        XCTAssertTrue(
            app.staticTexts[label].waitForExistence(timeout: timeout),
            "missing text: \(label)\n\(app.debugDescription)"
        )
    }

    /// The element holding the keyboard focus, if any.
    private func focusedField() -> XCUIElement? {
        let secure = app.secureTextFields.matching(
            NSPredicate(format: "hasKeyboardFocus == true")
        ).firstMatch
        if secure.exists {
            return secure
        }
        let plain = app.textFields.matching(
            NSPredicate(format: "hasKeyboardFocus == true")
        ).firstMatch
        if plain.exists {
            return plain
        }
        let area = app.textViews.matching(
            NSPredicate(format: "hasKeyboardFocus == true")
        ).firstMatch
        return area.exists ? area : nil
    }

    @discardableResult
    private func waitForKeyboardToDisappear(timeout: TimeInterval = 5) -> Bool {
        let keyboard = app.keyboards.firstMatch
        let gone = XCTNSPredicateExpectation(
            predicate: NSPredicate(format: "exists == false"),
            object: keyboard
        )
        return XCTWaiter.wait(for: [gone], timeout: timeout) == .completed
    }

    /// Dismisses the software keyboard. On a real device the accessory bar sits
    /// over the form buttons, and its Done reports exists but not hittable, so
    /// only a hittable control is tapped; when none works the focused field
    /// receives Return instead of a blind coordinate tap.
    @discardableResult
    private func dismissKeyboard(timeout: TimeInterval = 5) -> Bool {
        let keyboard = app.keyboards.firstMatch
        if !keyboard.exists {
            return true
        }
        for label in ["Done", "完成", "Return", "Go", "return"] {
            let button = keyboard.buttons[label]
            if button.exists, button.isHittable {
                button.tap()
                break
            }
        }
        if waitForKeyboardToDisappear(timeout: 3) {
            return true
        }
        if let field = focusedField() {
            field.typeText("\n")
        }
        return waitForKeyboardToDisappear(timeout: timeout)
    }

    private func buttonExists(_ label: String) -> Bool {
        if app.buttons[label].exists {
            return true
        }
        return app.buttons.matching(
            NSPredicate(format: "label CONTAINS %@", label)
        ).firstMatch.exists
    }

    /// An empty secure field reports its placeholder as the value; anything
    /// else means text landed in the field.
    private func secureFieldIsEmpty(_ field: XCUIElement) -> Bool {
        let value = (field.value as? String) ?? ""
        if value.isEmpty {
            return true
        }
        return value == (field.placeholderValue ?? "")
    }

    private func submitTarget(_ label: String) -> XCUIElement? {
        if app.buttons[label].exists {
            return app.buttons[label]
        }
        let any = app.buttons.matching(
            NSPredicate(format: "label CONTAINS %@", label)
        ).firstMatch
        return any.exists ? any : nil
    }

    /// Submits a password form once the keyboard is out of the way. Every
    /// password form (lock screen, change password, duress, biometrics) submits
    /// on Return, so a keyboard that refuses to dismiss is answered with Return
    /// rather than a tap that would land on the accessory bar. The button is
    /// tapped only once it is hittable; a Return that already submitted the
    /// form removes its button, in which case no tap is attempted.
    private func submit(_ label: String) {
        dismissKeyboard()
        if app.keyboards.firstMatch.exists {
            print("submit: keyboard still visible before \(label); Return submitted instead of a tap")
            return
        }
        guard let target = submitTarget(label) else {
            // Return already submitted the form and the page moved on.
            return
        }
        if !target.isEnabled {
            // Either the form is busy from the Return submit or a field is
            // still empty; a tap now would do nothing. Give it a moment, then
            // leave the outcome to the assertions that follow.
            let enabled = XCTNSPredicateExpectation(
                predicate: NSPredicate(format: "isEnabled == true"),
                object: target
            )
            _ = XCTWaiter.wait(for: [enabled], timeout: 3)
            if target.exists, !target.isEnabled {
                print("submit: \(label) is disabled; not tapping")
                return
            }
        }
        if !target.isHittable {
            // Something (usually the keyboard bar) still covers the button:
            // clear the keyboard and wait for the button to become tappable.
            dismissKeyboard()
            _ = waitForKeyboardToDisappear(timeout: 5)
            if !target.isHittable {
                let hittable = XCTNSPredicateExpectation(
                    predicate: NSPredicate(format: "isHittable == true"),
                    object: target
                )
                _ = XCTWaiter.wait(for: [hittable], timeout: 5)
            }
            if !target.isHittable {
                XCTFail("submit: \(label) is not hittable\n\(app.debugDescription)")
                return
            }
        }
        target.tap()
    }

    private func typeText(_ field: XCUIElement, _ text: String) {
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
        XCTFail("field did not take keyboard focus\n\(app.debugDescription)")
    }

    private func importField() -> XCUIElement {
        let area = app.textViews.firstMatch
        if area.waitForExistence(timeout: 5) {
            return area
        }
        let line = app.textFields.firstMatch
        if line.waitForExistence(timeout: 5) {
            return line
        }
        XCTFail("recovery phrase field missing\n\(app.debugDescription)")
        return area
    }

    private func completeOnboardingByImport() {
        tap("Import recovery phrase")
        let agree = app.buttons["Agree and continue"]
        if agree.waitForExistence(timeout: 5) {
            agree.tap()
        }
        typeText(importField(), vector)
        dismissKeyboard()
        tap("Continue")

        waitForStaticText("Set a local password", timeout: 15)
        let passwordFields = app.secureTextFields.allElementsBoundByIndex
        XCTAssertEqual(
            passwordFields.count, 2,
            "expected two password fields, got \(passwordFields.count)"
        )
        typeText(passwordFields[0], password)
        typeText(passwordFields[1], password)
        dismissKeyboard()
        tap("Continue")

        waitForStaticText("You’re set", timeout: 40)
        tap("Start")
        waitForStaticText("Unlocked", timeout: 15)
    }

    private func openSecurity() {
        tap("Settings")
        waitForStaticText("Settings", timeout: 10)
        tap("Security & Privacy")
        waitForStaticText("Security & Privacy", timeout: 10)
    }

    private func backToHomeFromSecurity() {
        tap("Back")
        waitForStaticText("Settings", timeout: 10)
        tap("Back")
        waitForStaticText("Unlocked", timeout: 10)
    }

    private func duressRow() -> XCUIElement {
        app.buttons.matching(
            NSPredicate(format: "label CONTAINS %@", "Duress password")
        ).firstMatch
    }

    /// Enables biometrics from the open Security page. The shell shows the
    /// system Face ID sheet after Save; the user has 60s to look at the camera.
    /// A real-device run showed `typeText` occasionally not landing, which left
    /// Save disabled and the Return fallback submitting an empty form, so the
    /// password is verified (and retyped up to twice) before Save is pressed.
    private func enableBiometricsFromSecurity() {
        tap("Enable")
        waitForStaticText("Enter your password to change biometric unlock.", timeout: 10)
        let save = app.buttons["Save"]
        XCTAssertTrue(
            save.waitForExistence(timeout: 10),
            "biometrics Save button missing\n\(app.debugDescription)"
        )

        var submitted = false
        for attempt in 1...3 {
            // Dismissing the keyboard can tap its Return and submit the form;
            // stop retrying once the row flipped or the form closed.
            if !save.exists || app.staticTexts["Enabled"].exists || app.buttons["Disable"].exists {
                submitted = true
                break
            }
            let field = app.secureTextFields.firstMatch
            XCTAssertTrue(field.waitForExistence(timeout: 10), "biometric password field missing")
            if secureFieldIsEmpty(field) {
                if attempt > 1 {
                    print("biometrics: password did not land (attempt \(attempt)); retyping")
                }
                typeText(field, password)
            }
            let enabled = XCTNSPredicateExpectation(
                predicate: NSPredicate(format: "isEnabled == true"),
                object: save
            )
            _ = XCTWaiter.wait(for: [enabled], timeout: 5)
            // An enabled Save is the proof the field is non-empty; an empty
            // form must never be submitted through Return.
            guard save.isEnabled else {
                if !secureFieldIsEmpty(field), !app.staticTexts["Incorrect password."].exists {
                    // Filled field with a disabled button: a submit is already
                    // in flight (busy), not an empty form.
                    print("biometrics: Save disabled with a filled field; submit in flight")
                    submitted = true
                    break
                }
                print("biometrics: Save still disabled (attempt \(attempt))")
                continue
            }
            dismissKeyboard()
            guard save.isEnabled, !app.keyboards.firstMatch.exists else {
                print("biometrics: keyboard still covers Save (attempt \(attempt))")
                continue
            }
            print("[NEED-USER: look at the camera to enable Face ID]")
            save.tap()
            submitted = true
            break
        }
        XCTAssertTrue(
            submitted,
            "biometrics: the password form could not be submitted\n\(app.debugDescription)"
        )

        // The press is only accepted when the form goes busy (Save disables) or
        // the row flips; without this the Face ID sheet never appears and the
        // 60s wait would pass empty.
        let accepted = XCTNSPredicateExpectation(
            predicate: NSPredicate(format: "isEnabled == false"),
            object: save
        )
        let changed = XCTNSPredicateExpectation(
            predicate: NSPredicate(format: "exists == true"),
            object: app.staticTexts["Enabled"]
        )
        _ = XCTWaiter.wait(for: [accepted, changed], timeout: 10)
        if app.staticTexts["Incorrect password."].exists {
            XCTFail("biometrics: the password was rejected\n\(app.debugDescription)")
            return
        }
        XCTAssertTrue(
            !save.isEnabled || app.staticTexts["Enabled"].exists,
            "biometrics: Save press was not accepted\n\(app.debugDescription)"
        )
        waitForStaticText("Enabled", timeout: 60)
        XCTAssertTrue(
            app.buttons["Disable"].waitForExistence(timeout: 10),
            "biometrics should be enabled\n\(app.debugDescription)"
        )
    }

    private func enableDuressFromSecurity() {
        let row = duressRow()
        XCTAssertTrue(row.waitForExistence(timeout: 10), "duress row missing\n\(app.debugDescription)")
        XCTAssertTrue(row.label.contains("Off"), "duress should start off: \(row.label)")
        row.tap()
        waitForStaticText("Duress password", timeout: 10)
        let fields = app.secureTextFields.allElementsBoundByIndex
        XCTAssertEqual(fields.count, 3, "expected three duress fields, got \(fields.count)")
        typeText(fields[0], password)
        typeText(fields[1], duressPassword)
        typeText(fields[2], duressPassword)
        submit("Save")
        waitForStaticText("Saved.", timeout: 15)
    }

    private func disableDuressFromSecurity() {
        let row = duressRow()
        XCTAssertTrue(row.waitForExistence(timeout: 10), "duress row missing\n\(app.debugDescription)")
        XCTAssertTrue(row.label.contains("On"), "duress should be on: \(row.label)")
        row.tap()
        waitForStaticText("Once disabled, the duress password stops working.", timeout: 10)
        let fields = app.secureTextFields.allElementsBoundByIndex
        XCTAssertEqual(fields.count, 1, "expected one duress field, got \(fields.count)")
        typeText(fields[0], password)
        submit("Save")
        waitForStaticText("Saved.", timeout: 15)
    }

    private func changePasswordFromSecurity(current: String, new: String) {
        tap("Change password")
        waitForStaticText("Change password", timeout: 10)
        let fields = app.secureTextFields.allElementsBoundByIndex
        XCTAssertEqual(fields.count, 3, "expected three password fields, got \(fields.count)")
        typeText(fields[0], current)
        typeText(fields[1], new)
        typeText(fields[2], new)
        submit("Save")
        waitForStaticText("Saved.", timeout: 15)
    }

    /// Sends the app to the background long enough for the soft lock to engage
    /// on the next foreground, then activates it again.
    private func backgroundForSoftLock() {
        print("[NEED-USER: background \(Int(backgroundSeconds))s] app is going to the background; leave it there")
        XCUIDevice.shared.press(.home)
        Thread.sleep(forTimeInterval: backgroundSeconds)
        app.activate()
    }

    /// Asserts the soft lock screen and its Face ID entry.
    private func waitForSoftLockWithFaceID() {
        waitForStaticText("Locked", timeout: 60)
        XCTAssertTrue(
            app.buttons["Use biometrics"].waitForExistence(timeout: 20),
            "soft lock does not offer Face ID\n\(app.debugDescription)"
        )
        waitForStaticText("Use biometrics to continue.", timeout: 10)
        XCTAssertTrue(app.buttons["Use password"].exists, "soft lock must offer the password fallback")
    }

    /// Taps the soft lock's Face ID button and waits for the user's face. The
    /// system sheet is never touched by the test.
    private func unlockWithFaceID() {
        print("[NEED-USER: look at the camera for Face ID]")
        tap("Use biometrics")
        waitForStaticText("Unlocked", timeout: 60)
    }

    /// Hard lock (`Lock now`) is password-only by product design.
    private func assertHardLockIsPasswordOnly(step: String) {
        waitForStaticText("Keel is locked. Enter your password to continue.", timeout: 15)
        XCTAssertTrue(
            app.secureTextFields.firstMatch.waitForExistence(timeout: 10),
            "hard lock password field missing"
        )
        XCTAssertTrue(app.buttons["Unlock"].exists, "hard lock unlock button missing")
        XCTAssertFalse(app.buttons["Use biometrics"].exists, "hard lock must not offer Face ID")
        print("\(step)-HARD-LOCK: no Face ID entry (product behavior)")
    }

    private func unlockWithPassword(_ value: String) {
        let field = app.secureTextFields.firstMatch
        XCTAssertTrue(field.waitForExistence(timeout: 10), "lock password field missing")
        typeText(field, value)
        submit("Unlock")
    }

    func testFaceIDFlow() throws {
        // ===== S1: biometrics + soft-lock Face ID unlock ===================
        print("===== S1 START =====")
        shot("f01-onboarding-root")
        // iOS runs interruption monitors only after the test interacts with
        // the app. Tap the blank top edge (brand bar) so the monitor can
        // answer any system alert without touching an onboarding control.
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.03)).tap()
        // The consent can also surface once the app reaches the network; poll
        // again before the first typing begins.
        dismissCellularDataAlertIfPresent(seconds: 5)
        completeOnboardingByImport()
        shot("f02-home-unlocked")
        openSecurity()
        // Fresh vault: the row is "Disabled" and the toggle is actionable.
        XCTAssertTrue(
            app.staticTexts["Disabled"].waitForExistence(timeout: 10),
            "biometrics should start disabled\n\(app.debugDescription)"
        )
        XCTAssertTrue(app.buttons["Enable"].waitForExistence(timeout: 10), "enable button missing")
        enableBiometricsFromSecurity()
        backToHomeFromSecurity()

        backgroundForSoftLock()
        waitForSoftLockWithFaceID()
        shot("f03-soft-lock-faceid")
        unlockWithFaceID()
        shot("f04-s1-unlocked")
        print("===== S1 END =====")

        // ===== S2: password change removes biometrics ======================
        print("===== S2 START =====")
        openSecurity()
        changePasswordFromSecurity(current: password, new: changedPassword)
        // The wrap is gone: the row still exists but reads "Disabled", and the
        // toggle stays because duress is off (it is the re-enable entry).
        XCTAssertTrue(
            app.staticTexts["Disabled"].waitForExistence(timeout: 10),
            "biometrics should be disabled after the password change\n\(app.debugDescription)"
        )
        XCTAssertTrue(app.buttons["Enable"].waitForExistence(timeout: 10), "enable button missing after the password change")
        shot("f05-biometrics-removed")
        backToHomeFromSecurity()

        tap("Lock now")
        assertHardLockIsPasswordOnly(step: "S2")
        shot("f06-hard-lock")

        unlockWithPassword(password)
        waitForStaticText("Incorrect password.", timeout: 15)
        XCTAssertTrue(app.staticTexts["Locked"].exists, "old password must not unlock")
        XCTAssertFalse(app.staticTexts["Unlocked"].exists)

        unlockWithPassword(changedPassword)
        waitForStaticText("Unlocked", timeout: 20)
        shot("f07-new-password-unlocked")

        openSecurity()
        changePasswordFromSecurity(current: changedPassword, new: password)
        XCTAssertTrue(
            app.staticTexts["Disabled"].waitForExistence(timeout: 10),
            "biometrics must not come back on its own\n\(app.debugDescription)"
        )
        XCTAssertTrue(app.buttons["Enable"].exists, "enable button missing after restoring the password")
        print("===== S2 END =====")

        // ===== S3: duress removes biometrics and closes the entry ==========
        print("===== S3 START =====")
        enableBiometricsFromSecurity()
        enableDuressFromSecurity()
        // Duress removed the wrap and blocks the toggle entirely.
        XCTAssertTrue(
            app.staticTexts["Disabled"].waitForExistence(timeout: 10),
            "biometrics should be disabled by duress\n\(app.debugDescription)"
        )
        XCTAssertFalse(app.buttons["Enable"].exists, "duress must hide the enable button")
        XCTAssertFalse(app.buttons["Disable"].exists, "duress must hide the disable button")
        let duressOn = duressRow()
        XCTAssertTrue(duressOn.waitForExistence(timeout: 10), "duress row missing after enable")
        XCTAssertTrue(duressOn.label.contains("On"), "duress should be on: \(duressOn.label)")
        shot("f08-duress-settings")
        backToHomeFromSecurity()

        // With biometrics off, backgrounding never locks (documented product
        // behavior: no biometrics, no soft lock).
        backgroundForSoftLock()
        waitForStaticText("Unlocked", timeout: 30)
        Thread.sleep(forTimeInterval: 3)
        XCTAssertFalse(app.staticTexts["Locked"].exists, "biometrics off: backgrounding must not lock")
        XCTAssertEqual(app.secureTextFields.count, 0, "no lock screen expected")
        shot("f09-no-lock-after-background")

        // The duress state survives the background round trip: the row still
        // reads "Disabled" and the toggle is still hidden.
        openSecurity()
        XCTAssertTrue(
            app.staticTexts["Disabled"].waitForExistence(timeout: 10),
            "duress must keep biometrics disabled after the background round trip\n\(app.debugDescription)"
        )
        XCTAssertFalse(app.buttons["Enable"].exists, "duress must hide the enable button")
        XCTAssertFalse(app.buttons["Disable"].exists, "duress must hide the disable button")
        shot("f09b-duress-settings-after-background")
        backToHomeFromSecurity()

        tap("Lock now")
        assertHardLockIsPasswordOnly(step: "S3")
        shot("f10-duress-hard-lock")
        // The duress password is never typed here: the normal password unlocks.
        unlockWithPassword(password)
        waitForStaticText("Unlocked", timeout: 20)
        print("===== S3 END =====")

        // ===== S4: disabling duress does not restore biometrics ============
        print("===== S4 START =====")
        openSecurity()
        disableDuressFromSecurity()
        // Duress off: the row is actionable again but still disabled.
        XCTAssertTrue(
            app.staticTexts["Disabled"].waitForExistence(timeout: 10),
            "biometrics must stay disabled after duress is off\n\(app.debugDescription)"
        )
        XCTAssertTrue(app.buttons["Enable"].waitForExistence(timeout: 10), "enable button missing after duress is off")
        enableBiometricsFromSecurity()
        shot("f11-biometrics-reenabled")
        backToHomeFromSecurity()

        backgroundForSoftLock()
        waitForSoftLockWithFaceID()
        shot("f12-soft-lock-faceid")
        unlockWithFaceID()
        shot("f13-s4-unlocked")
        print("===== S4 END =====")

        // ===== S5: cancel the Face ID prompt ===============================
        print("===== S5 START =====")
        backgroundForSoftLock()
        waitForSoftLockWithFaceID()
        print("[NEED-USER: cancel Face ID] cancel the Face ID prompt, or tap \"Use password\" on the lock screen")
        tap("Use biometrics")

        // The system sheet belongs to another process, so record the user's
        // choice through the app-side transition: a password field means they
        // tapped "Use password"; the failure copy means the sheet was cancelled.
        var action: String?
        let deadline = Date().addingTimeInterval(60)
        while Date() < deadline {
            if app.staticTexts["Unlocked"].exists {
                XCTFail("S5: the vault unlocked despite the Face ID attempt")
                return
            }
            if app.secureTextFields.firstMatch.exists {
                action = "Use password"
                break
            }
            if app.staticTexts["Biometric unlock failed. Use your password."].exists {
                action = "Cancel (system Face ID sheet)"
                break
            }
            Thread.sleep(forTimeInterval: 0.5)
        }
        guard let action else {
            XCTFail("S5: no user action observed within 60s\n\(app.debugDescription)")
            return
        }
        print("STEP5-USER-ACTION: \(action)")
        if action.hasPrefix("Cancel") {
            tap("Use password")
        }
        waitForStaticText("Locked", timeout: 10)
        XCTAssertFalse(app.staticTexts["Unlocked"].exists, "S5: still on the lock screen")
        shot("f14-s5-user-action")

        unlockWithPassword(password)
        waitForStaticText("Unlocked", timeout: 20)
        shot("f15-s5-unlocked")
        print("===== S5 END =====")

        // ===== S6: soft-lock Face ID re-check ==============================
        print("===== S6 START =====")
        backgroundForSoftLock()
        waitForSoftLockWithFaceID()
        unlockWithFaceID()
        shot("f16-s6-unlocked")
        print("===== S6 END =====")
    }
}
