import CoreGraphics
import XCTest

/// Drives the import screen's recovery-phrase `<textarea id="keel-import-words">`
/// through the system keyboard. The shared UI no longer draws its own keyboard,
/// so entries are typed into the focused textarea with words separated by spaces.
extension XCUIApplication {
    /// The import page's recovery-phrase textarea. WebKit may surface it as a
    /// text view or (on some hosts) a text field, and the id may arrive as an
    /// identifier or not at all, so try the id first and then the first input.
    func waitForImportTextarea(
        timeout: TimeInterval = 15,
        file: StaticString = #filePath,
        line: UInt = #line
    ) -> XCUIElement {
        let byIdView = textViews["keel-import-words"]
        let firstView = textViews.firstMatch
        let byIdField = textFields["keel-import-words"]
        let firstField = textFields.firstMatch
        let deadline = Date().addingTimeInterval(timeout)
        while Date() < deadline {
            if byIdView.exists { return byIdView }
            if firstView.exists { return firstView }
            if byIdField.exists { return byIdField }
            if firstField.exists { return firstField }
            Thread.sleep(forTimeInterval: 0.25)
        }
        XCTFail(
            "import textarea did not appear\n\(debugDescription)",
            file: file, line: line
        )
        return byIdView
    }

    private func hasKeyboardFocus(_ field: XCUIElement) -> Bool {
        let focused = XCTNSPredicateExpectation(
            predicate: NSPredicate(format: "hasKeyboardFocus == true"),
            object: field
        )
        return XCTWaiter.wait(for: [focused], timeout: 0.5) == .completed
    }

    /// Taps the textarea and waits for the system keyboard, proving the import
    /// page accepts typed input.
    @discardableResult
    func focusImportTextarea(
        file: StaticString = #filePath,
        line: UInt = #line
    ) -> XCUIElement {
        let area = waitForImportTextarea(file: file, line: line)
        if !hasKeyboardFocus(area) {
            area.tap()
        }
        XCTAssertTrue(
            keyboards.firstMatch.waitForExistence(timeout: 10),
            "system keyboard did not appear for the import textarea\n\(debugDescription)",
            file: file, line: line
        )
        return area
    }

    /// Asserts the import page exposes its textarea and that tapping it opens
    /// the system keyboard.
    @discardableResult
    func assertImportTextareaReady(
        file: StaticString = #filePath,
        line: UInt = #line
    ) -> XCUIElement {
        let area = waitForImportTextarea(file: file, line: line)
        XCTAssertTrue(
            area.exists,
            "import textarea missing\n\(debugDescription)",
            file: file, line: line
        )
        return focusImportTextarea(file: file, line: line)
    }

    /// Focuses the textarea and types the words separated by single spaces.
    /// Pass `append: true` to continue typing into a field that already has the
    /// keyboard without tapping it again (tapping could move the caret).
    func typeMnemonicPhrase(
        _ words: [String],
        append: Bool = false,
        file: StaticString = #filePath,
        line: UInt = #line
    ) {
        let area: XCUIElement
        if append {
            area = waitForImportTextarea(file: file, line: line)
            XCTAssertTrue(
                keyboards.firstMatch.exists,
                "keyboard closed before appending the rest of the phrase\n\(debugDescription)",
                file: file, line: line
            )
        } else {
            area = focusImportTextarea(file: file, line: line)
        }
        area.typeText(words.joined(separator: " "))
    }

    /// Types one word followed by a space, exercising the partial-phrase state.
    func typeMnemonicWordWithSpace(
        _ word: String,
        file: StaticString = #filePath,
        line: UInt = #line
    ) {
        let area = focusImportTextarea(file: file, line: line)
        area.typeText(word + " ")
    }

    /// Fills the Done step's required nickname and closes the system keyboard.
    @discardableResult
    func enterOnboardingNickname(
        _ nickname: String,
        file: StaticString = #filePath,
        line: UInt = #line
    ) -> XCUIElement {
        let byId = textFields["keel-nickname"]
        let field = byId.waitForExistence(timeout: 5) ? byId : textFields.firstMatch
        XCTAssertTrue(
            field.waitForExistence(timeout: 10),
            "nickname field missing\n\(debugDescription)",
            file: file, line: line
        )
        XCTAssertTrue(
            TypedInput.typeVerified(field, nickname, label: "onboarding nickname", secret: false),
            "could not type the nickname\n\(debugDescription)",
            file: file, line: line
        )
        dismissKeyboardByBackgroundTap(file: file, line: line)
        return field
    }

    /// Taps a non-interactive part of the page. The shared UI blurs the active
    /// editor on background taps (keyboardDismiss.ts), which closes the system
    /// keyboard without inserting text (a textarea's return key adds a newline).
    func dismissKeyboardByBackgroundTap(
        timeout: TimeInterval = 5,
        file: StaticString = #filePath,
        line: UInt = #line
    ) {
        let keyboard = keyboards.firstMatch
        guard keyboard.exists else {
            return
        }
        let headings = [
            "Import recovery phrase",
            "Set a local password",
            "You’re set",
        ]
        var tappedHeading = false
        for label in headings {
            let heading = staticTexts[label]
            if heading.exists, heading.isHittable {
                heading.tap()
                tappedHeading = true
                break
            }
        }
        if !tappedHeading {
            coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.08)).tap()
        }
        let gone = XCTNSPredicateExpectation(
            predicate: NSPredicate(format: "exists == false"),
            object: keyboard
        )
        XCTAssertEqual(
            XCTWaiter.wait(for: [gone], timeout: timeout), .completed,
            "keyboard did not close after tapping the background\n\(debugDescription)",
            file: file, line: line
        )
    }
}
