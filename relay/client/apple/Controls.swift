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
      let inbox = app.buttons["Search messages"]
      guard inbox.waitForExistence(timeout: 3) else { return XCTFail(app.debugDescription) }
      drag(0.01, 0.8)
      XCTAssertTrue(inbox.exists)
      app.buttons["New conversation"].tap()
      app.buttons["New bot"].firstMatch.tap()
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
    func activate(_ element: XCUIElement) {
      #if os(iOS)
        element.tap()
      #else
        element.click()
      #endif
    }
    func fill(_ element: XCUIElement, _ text: String) {
      #if os(iOS)
        // The simulator's software keyboard ignores Command-A. The seeded
        // name and JSON example each contain a single paragraph.
        element.tap(withNumberOfTaps: 3, numberOfTouches: 1)
      #else
        element.click()
        element.typeKey("a", modifierFlags: .command)
      #endif
      element.typeText(text)
    }
    func choose(_ title: String) {
      #if os(iOS)
        app.buttons[title].firstMatch.tap()
      #else
        app.menuItems[title].firstMatch.click()
      #endif
    }
    for op in cases.keys.sorted() {
      app.launchEnvironment["RELAY_CASE"] = op
      app.launch()
      defer { app.terminate() }
      let reveal = ["bot.update": "Edit bot", "chat.search": "Search messages", "mcp.setup": "connection.add",
                    "call": "expand.call", "memory.share": "memory.more", "memory.revoke": "memory.more"]
      if let id = reveal[op] {
        let button = elements[id].firstMatch
        XCTAssertTrue(button.waitForExistence(timeout: 4), app.debugDescription)
        activate(button)
      }
      let ids = ["chat.media": "Composer options"]
      let input = cases[op]!
      if op == "memory.share" || op == "memory.revoke" {
        let command = input["command"] as! [String: Any]
        let bots = (input["state"] as! [String: Any])["bots"] as! [[String: Any]]
        let name = bots.first { $0["id"] as? String == command["botId"] as? String }!["name"] as! String
        choose((op == "memory.share" ? "Share with " : "Revoke ") + name)
        XCTAssertTrue(app.staticTexts["Dispatched"].firstMatch.waitForExistence(timeout: 4), app.debugDescription)
        continue
      }
      let control = elements.matching(identifier: ids[op] ?? op).element(boundBy: input["index"] as? Int ?? 0)
      XCTAssertTrue(control.waitForExistence(timeout: 4), "Missing \(op)\n\(app.debugDescription)")
      if op == "chat.search" || op == "tool.search" {
        let title = op == "chat.search" ? "Scout" : "post_note"
        let item = app.buttons.matching(NSPredicate(format: "label CONTAINS %@ OR title CONTAINS %@", title, title)).firstMatch
        XCTAssertTrue(item.exists, app.debugDescription)
        fill(control, "unmatchedxyz")
        XCTAssertTrue(item.waitForNonExistence(timeout: 3))
      } else if op == "app.request" {
        activate(control)
        let field = app.textFields["message.send.text"]
        XCTAssertTrue(field.waitForExistence(timeout: 3), app.debugDescription)
        XCTAssertEqual(field.placeholderValue, "Describe your app…")
        XCTAssertFalse(app.buttons["message.send"].isEnabled)
        XCTAssertFalse(app.staticTexts["Dispatched"].exists)
      } else if op == "account.logout" {
        activate(control)
        #if os(iOS)
          XCTAssertTrue(app.sheets.buttons["Sign out"].waitForExistence(timeout: 3))
        #else
          XCTAssertTrue(app.buttons["Sign out"].firstMatch.waitForExistence(timeout: 3))
        #endif
      } else if op == "notification.settings" {
        activate(control)
        #if os(iOS)
          let denied = "Allow notifications for Relay in iPhone Settings."
        #else
          let denied = "Allow notifications for Relay in System Settings."
        #endif
        XCTAssertTrue(app.staticTexts[denied].firstMatch.waitForExistence(timeout: 4), app.debugDescription)
      } else if op != "chat.media" && op != "account.manage" && op != "diagnostics" {
        let fields = input["fields"] as! [String: Any]
        if let avatar = fields["avatar"] as? String { activate(app.buttons["avatar." + avatar]) }
        for id in fields["members"] as? [String] ?? [] { activate(elements["member." + id].firstMatch) }
        if let id = fields["recipient"] as? String {
          activate(elements["recipient"].firstMatch)
          let bots = (input["state"] as! [String: Any])["bots"] as! [[String: Any]]
          choose(bots.first { $0["id"] as? String == id }!["name"] as! String)
        }
        if let text = fields["text"] as? String { fill(elements[op + ".text"].firstMatch, text) }
        if op == "mcp.setup" {
          XCTAssertTrue(elements["mcp.authentication"].firstMatch.exists)
          fill(app.textFields["mcp.name"], fields["name"] as! String)
          fill(app.textFields["mcp.endpoint"], fields["endpoint"] as! String)
        }
        if let instructions = fields["instructions"] as? String { fill(elements["bot.instructions"].firstMatch, instructions) }
        XCTAssertTrue(control.isEnabled, op)
        activate(control)
        if op == "grant" { choose("Ask first") }
        if op == "disconnect" {
          #if os(iOS)
            app.sheets.buttons["Disconnect"].tap()
          #else
            app.buttons["Disconnect"].firstMatch.click()
          #endif
        }
        XCTAssertTrue(app.staticTexts["Dispatched"].firstMatch.waitForExistence(timeout: 4), "No matching POST for \(op)\n\(app.debugDescription)")
      } else {
        activate(control)
        if op == "diagnostics" {
          XCTAssertTrue(elements["diagnostics.run"].firstMatch.waitForExistence(timeout: 4), app.debugDescription)
          let event = app.staticTexts["provider · started"].firstMatch
          XCTAssertTrue(event.exists)
          activate(app.buttons["Refresh"].firstMatch)
          XCTAssertTrue(app.staticTexts["Sign in again to see diagnostics."].waitForExistence(timeout: 4))
          XCTAssertFalse(event.exists)
          XCTAssertFalse(elements["diagnostics.run"].firstMatch.exists)
        } else if op == "chat.media" {
          for label in ["Photo", "Text file", "Dictate"] { XCTAssertTrue(elements[label].firstMatch.waitForExistence(timeout: 3), label) }
          choose("Text file")
          let attachment = app.buttons["Remove note.txt"].firstMatch
          XCTAssertTrue(attachment.waitForExistence(timeout: 4), app.debugDescription)
          activate(app.buttons["message.send"].firstMatch)
          XCTAssertTrue(app.staticTexts["Dispatched"].firstMatch.waitForExistence(timeout: 4), app.debugDescription)
          XCTAssertFalse(attachment.exists)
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
          activate(app.secureTextFields.firstMatch)
          app.secureTextFields.firstMatch.typeText("parityonly")
          activate(app.buttons["Save key"].firstMatch)
          XCTAssertTrue(app.buttons["Disconnect OpenCode Zen"].firstMatch.waitForExistence(timeout: 4), app.debugDescription)
          XCTAssertFalse(app.secureTextFields.firstMatch.exists)
        }
      }
    }
  }
}
