import XCTest

/// Drives the duress password through the real lock screen and checks the
/// observable outcome the Android suite asserts in 15-duress.mjs: the app falls
/// back to the normal first-run onboarding page, no wipe is announced, and the
/// erased vault does not come back as a lock or home screen on relaunch.
///
/// The vault is created by importing the fixed BIP-39 vector, and duress is
/// enabled from the shared Settings page, so the password path needs no
/// biometrics.
final class KeelDuressTests: XCTestCase {
    private var app: XCUIApplication!
    private let appBundleId = "com.huaxia.keel"
    private let password = TestCredentials.master
    private let duressPassword = TestCredentials.duress
    /// Android acceptance lib.mjs TEST_MNEMONIC: valid BIP-39 checksum.
    private let vector =
        "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about"

    override func setUpWithError() throws {
        continueAfterFailure = false
        app = XCUIApplication(bundleIdentifier: appBundleId)
        app.launchArguments += ["-AppleLanguages", "(en)", "-AppleLocale", "en_US"]
        app.launch()
        let create = app.buttons.matching(
            NSPredicate(format: "label CONTAINS %@", "Create new identity")
        ).firstMatch
        XCTAssertTrue(
            create.waitForExistence(timeout: 30),
            "expected a clean install to reach onboarding, got:\n\(app.debugDescription)"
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
        XCTFail("missing control: \(label)\n\(app.debugDescription)")
    }

    private func waitForStaticText(_ label: String, timeout: TimeInterval = 15) {
        XCTAssertTrue(
            app.staticTexts[label].waitForExistence(timeout: timeout),
            "missing text: \(label)\n\(app.debugDescription)"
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
            "home screen (Lock now) did not appear\n\(app.debugDescription)"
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

    /// Imports the fixed vector through the recovery-phrase textarea and the
    /// system keyboard.
    private func completeOnboardingByImport() {
        tap("Import recovery phrase")
        let agree = app.buttons["Agree and continue"]
        if agree.waitForExistence(timeout: 5) {
            agree.tap()
        }
        app.waitForImportTextarea()
        app.typeMnemonicPhrase(vector.split(separator: " ").map(String.init))
        waitForStaticText("12 words ✓", timeout: 15)
        app.dismissKeyboardByBackgroundTap()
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
        app.enterOnboardingNickname("Tester")
        let start = app.buttons["Start"]
        XCTAssertTrue(
            start.waitForExistence(timeout: 10),
            "Start missing on the Done page\n\(app.debugDescription)"
        )
        let startEnabled = XCTNSPredicateExpectation(
            predicate: NSPredicate(format: "isEnabled == true"),
            object: start
        )
        XCTAssertEqual(
            XCTWaiter.wait(for: [startEnabled], timeout: 10), .completed,
            "Start stayed disabled after entering the nickname\n\(app.debugDescription)"
        )
        start.tap()
        waitForHome(timeout: 15)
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

    private func duressRow() -> XCUIElement {
        app.buttons.matching(
            NSPredicate(format: "label CONTAINS %@", "Duress password")
        ).firstMatch
    }

    /// The wiped vault must leave the app on the ordinary first-run page: the
    /// create/import choices with their standard copy, and no unlock surface.
    private func assertFirstRunOnboarding() {
        waitForStaticText("Create or import", timeout: 30)
        XCTAssertTrue(
            app.buttons.matching(
                NSPredicate(format: "label CONTAINS %@", "Create new identity")
            ).firstMatch.waitForExistence(timeout: 10),
            "first-run create choice missing\n\(app.debugDescription)"
        )
        XCTAssertTrue(
            app.buttons.matching(
                NSPredicate(format: "label CONTAINS %@", "Import recovery phrase")
            ).firstMatch.waitForExistence(timeout: 10),
            "first-run import choice missing\n\(app.debugDescription)"
        )
        // Same lede as a clean install.
        waitForStaticText("Your identity is created on this device.", timeout: 10)
        // The erase must not be announced anywhere on the page. "erase" only
        // appears in the Settings duress note, which cannot be shown here.
        XCTAssertEqual(
            app.staticTexts.matching(
                NSPredicate(format: "label CONTAINS[c] %@", "erase")
            ).count,
            0,
            "onboarding must not announce the wipe\n\(app.debugDescription)"
        )
        XCTAssertFalse(app.staticTexts["Locked"].exists, "lock screen must be gone")
        XCTAssertFalse(homeLockButton.exists, "home must be gone")
        XCTAssertEqual(
            app.secureTextFields.count, 0,
            "a wiped vault must not offer a password field\n\(app.debugDescription)"
        )
    }

    func testDuressWipe() throws {
        // --- fixed-vector vault -------------------------------------------
        shot("d01-onboarding-root")
        completeOnboardingByImport()
        shot("d02-home-unlocked")

        // --- enable duress from Settings ----------------------------------
        openSecurity()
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
        dismissKeyboard()
        // The enable sheet's confirm button reads "Turn on" (i18n.ts:1228,
        // SettingsScreen.tsx:1641-1642), not "Save".
        tap("Turn on")
        waitForStaticText("Saved.", timeout: 15)
        let enabledRow = duressRow()
        XCTAssertTrue(enabledRow.waitForExistence(timeout: 10), "duress row missing after enable")
        XCTAssertTrue(enabledRow.label.contains("On"), "duress should be on: \(enabledRow.label)")
        shot("d03-duress-enabled")

        // Back to Home: Security -> Settings root -> Chats tab (the root has
        // no Back button).
        tap("Back")
        waitForStaticText("Settings", timeout: 10)
        tap("Chats")
        waitForHome(timeout: 10)
        tap("Lock now")
        waitForStaticText("Locked", timeout: 15)
        shot("d04-locked")

        // --- the duress password on the lock screen wipes the vault -------
        let lockField = app.secureTextFields.firstMatch
        XCTAssertTrue(lockField.waitForExistence(timeout: 10), "lock password field missing")
        typeText(lockField, duressPassword)
        dismissKeyboard()
        tap("Unlock")

        // 15-duress.mjs: the app returns to the normal first-run onboarding
        // page in the same process, with no wipe notice.
        assertFirstRunOnboarding()
        shot("d05-after-duress-onboarding")

        // --- the erase is on disk -----------------------------------------
        // 15-duress.mjs re-enters and proves the vault is gone (status
        // uninitialized, keystore missing). On iOS the observable equivalent
        // is that a relaunch still lands on the first-run page: no lock screen
        // and no home, so the old password has no surface left to unlock.
        app.terminate()
        app.launch()
        assertFirstRunOnboarding()
        shot("d06-relaunch-onboarding")
    }
}
