import XCTest

final class Controls: XCTestCase {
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
