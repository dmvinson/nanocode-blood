import XCTest

final class Controls: XCTestCase {
  #if os(iOS)
    @MainActor func testEdgeBack() {
      let app = XCUIApplication()
      app.launchEnvironment["RELAY_CASE"] = "chat.media"
      app.launch()
      let chat = app.buttons["All conversations"]
      XCTAssertTrue(chat.waitForExistence(timeout: 5))
      func drag(_ start: CGFloat, _ end: CGFloat, toY: CGFloat = 0.45) {
        app.coordinate(withNormalizedOffset: CGVector(dx: start, dy: 0.45)).press(
          forDuration: 0.05, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: end, dy: toY)))
      }
      drag(0.01, 0.30, toY: 0.8)
      XCTAssertTrue(chat.exists)
      let composer = app.textFields.firstMatch
      composer.tap()
      composer.typeText("Keep draft")
      let draft = composer.value as? String
      drag(0.01, 0.10)
      XCTAssertTrue(chat.exists)
      drag(0.3, 0.9)
      XCTAssertTrue(chat.exists)
      drag(0.01, 0.8)
      let inbox = app.textFields["chat.search"]
      guard inbox.waitForExistence(timeout: 3) else { return XCTFail(app.debugDescription) }
      drag(0.01, 0.8)
      XCTAssertTrue(inbox.exists)
      app.buttons["New conversation"].tap()
      XCTAssertTrue(app.buttons["Back"].waitForExistence(timeout: 3))
      drag(0.01, 0.8)
      XCTAssertTrue(inbox.waitForExistence(timeout: 3))
      app.buttons.matching(NSPredicate(format: "label CONTAINS 'Keep draft'")).firstMatch.tap()
      XCTAssertTrue(chat.waitForExistence(timeout: 3))
      XCTAssertEqual(composer.value as? String, draft)
    }
  #endif

  @MainActor func testRenderedActions() throws {
    let url = Bundle(for: Self.self).url(forResource: "controls", withExtension: "json")!
    let cases = try JSONSerialization.jsonObject(with: Data(contentsOf: url)) as! [String: [String: Any]]
    XCTAssertFalse(cases.isEmpty)
    let app = XCUIApplication()
    let elements = app.descendants(matching: .any)
    for op in cases.keys.sorted() {
      app.launchEnvironment["RELAY_CASE"] = op
      app.launch()
      defer { app.terminate() }
      #if os(iOS)
        if op == "executor.read" || op == "bot.update" { app.buttons["More"].tap() }
        if op == "bot.update" { app.buttons["Edit Ranger"].tap() }
        if op == "diagnostics" { elements["Debug"].firstMatch.tap() }
        if op == "call" { app.buttons["Request as Scout"].firstMatch.tap() }
      #else
        if cases[op]?["page"] as? String == "settings" { elements["Settings"].firstMatch.click() }
        if op == "diagnostics" { app.menuItems["Debug"].hover() }
        if op == "bot.update" { app.buttons["Edit bot"].click() }
      #endif
      var ids = ["account.manage": "Workspace accounts", "account.logout": "Sign out",
        "diagnostics": "Message diagnostics", "notification.settings": "Task completion alerts",
        "chat.media": "Composer options"]
      #if os(macOS)
        ids["notification.settings"] = "Task completion alerts while open"
      #endif
      let control = elements[ids[op] ?? op].firstMatch
      XCTAssertTrue(control.waitForExistence(timeout: 4), "Missing \(op)\n\(app.debugDescription)")
      if op == "mcp.setup" {
        XCTAssertTrue(app.textFields["mcp.endpoint"].exists)
        XCTAssertTrue(elements["mcp.authentication"].firstMatch.exists)
      }
      if op == "chat.media" || op == "account.manage" || op == "diagnostics" {
        #if os(iOS)
          control.tap()
        #else
          control.click()
        #endif
        if op == "diagnostics" {
          XCTAssertTrue(elements["diagnostics.run"].firstMatch.waitForExistence(timeout: 4), app.debugDescription)
        } else if op == "chat.media" {
          for label in ["Photo", "Text file", "Dictate"] { XCTAssertTrue(elements[label].firstMatch.waitForExistence(timeout: 3), label) }
        } else {
          XCTAssertTrue(app.buttons["Connect ChatGPT"].waitForExistence(timeout: 4))
          let add = app.buttons.matching(identifier: "Add key")
          XCTAssertEqual(add.count, 2)
          #if os(iOS)
            add.firstMatch.tap()
          #else
            add.firstMatch.click()
          #endif
          XCTAssertTrue(app.secureTextFields.firstMatch.waitForExistence(timeout: 4), "Missing provider field\n\(app.debugDescription)")
        }
      }
    }
  }
}
