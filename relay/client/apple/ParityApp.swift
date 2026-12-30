// Only parity.yml compiles this entry point. No production workspace, Keychain
// lookup or live HTTP is needed to render a replay checkpoint.
import SwiftUI
import os

private final class Snapshot: URLProtocol {
  static let zen = OSAllocatedUnfairLock(initialState: false)
  static let diagnosticsRead = OSAllocatedUnfairLock(initialState: false)
  static let (posts, report) = AsyncStream<String>.makeStream()
  static let input: [String: Any] = {
    let data = try! Data(contentsOf: Bundle.main.url(forResource: "controls", withExtension: "json")!)
    let cases = try! JSONSerialization.jsonObject(with: data) as! [String: [String: Any]]
    let op = ProcessInfo.processInfo.environment["RELAY_CASE"]!
    var input = cases[op]!
    if op == "chat.media" {
      let thread = input["thread"] as! String
      input["command"] = ["type": "message.send", "text": "", "threadId": thread, "botId": thread,
        "attachment": ["type": "text/plain", "name": "note.txt", "data": "YWJj"]] as [String: Any]
      input["effect"] = "send"
    }
    return input
  }()
  override class func canInit(with request: URLRequest) -> Bool { true }
  override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
  override func stopLoading() {}
  override func startLoading() {
    let url = request.url!
    let body: Any
    var status = 200
    func payload() -> Any {
      if let bytes = request.httpBody { return try! JSONSerialization.jsonObject(with: bytes) }
      let stream = request.httpBodyStream!
      stream.open()
      defer { stream.close() }
      return try! JSONSerialization.jsonObject(with: stream)
    }
    switch url.path {
    case "/api/command", "/api/mcp":
      let actual = payload() as! [String: Any]
      var expected = Self.input["command"] as! [String: Any]
      let effect = Self.input["effect"] as! String
      let path = effect == "mcp" ? "/api/mcp" : "/api/command"
      if effect == "send" {
        let id = actual["clientId"] as! String
        precondition(UUID(uuidString: id) != nil)
        let saved = SavedDrafts.load().outbox
        let action = actual.filter { $0.key != "clientId" && $0.key != "attachment" }
        precondition(saved.map(\.id) == [id] && saved[0].action == action as? [String: String])
        precondition(saved[0].attachment == actual["attachment"] as? [String: String])
        expected["clientId"] = id
      }
      let sent = try! JSONSerialization.data(withJSONObject: actual, options: .sortedKeys)
      let wanted = try! JSONSerialization.data(withJSONObject: expected, options: .sortedKeys)
      let matches = request.httpMethod == "POST" && url.path == path && sent == wanted
      Self.report.yield(matches ? "Dispatched" : "Unexpected \(url.path) \(actual)")
      body = Self.input["after"] ?? Self.input["state"]!
    case "/api/state": body = Self.input["state"]!
    case "/api/credential/zen":
      precondition(request.httpMethod == "POST" && payload() as? [String: String] == ["key": "parityonly"])
      Self.zen.withLock { $0 = true }
      body = ["connected": true]
    case "/api/credential":
      precondition(request.httpMethod == "GET")
      // WorkspaceAccess verifies a denied GET before expiring the session.
      if Self.diagnosticsRead.withLock({ $0 }) { status = 403 }
      body = ["connected": false, "zen": Self.zen.withLock { $0 }, "anthropic": false]
    case "/api/diagnostics":
      precondition(request.httpMethod == "GET")
      if Self.diagnosticsRead.withLock({ seen in defer { seen = true }; return seen }) { status = 403 }
      body = ["events": [["stage": "provider", "outcome": "started", "at": Int(Date.now.timeIntervalSince1970 * 1000),
                          "run": "00000001-0000-4000-8000-000000000001"]]]
    default: status = 404; body = [:] as [String: String]
    }
    let response = HTTPURLResponse(url: url, statusCode: status, httpVersion: nil, headerFields: ["Content-Type": "application/json"])!
    client!.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
    client!.urlProtocol(self, didLoad: try! JSONSerialization.data(withJSONObject: body))
    client!.urlProtocolDidFinishLoading(self)
  }
}

@main struct ParityApp: App {
  static let document: URL = {
    let url = URL.temporaryDirectory.appending(path: UUID().uuidString + "/note.txt")
    try! FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
    try! Data("abc".utf8).write(to: url)
    return url
  }()
  #if os(iOS)
    @UIApplicationDelegateAdaptor(RelayAppDelegate.self) private var notifications
  #endif
  let model: Model
  @State private var result = ""
  init() {
    let config = URLSessionConfiguration.ephemeral
    config.protocolClasses = [Snapshot.self]
    let origin = URL(string: "https://parity.invalid")!
    let cookie = HTTPCookie(properties: [.name: "fixture", .value: "fixture", .domain: origin.host!, .path: "/"])!
    model = Model(access: WorkspaceAccess(origin: origin, cookie: cookie, config: config))
    let input = Snapshot.input
    model.thread = input["thread"] as! String
    model.open(input["page"] as! String, input["connection"] as? String ?? "")
    model.tool = input["tool"] as? String ?? ""
  }
  var body: some Scene {
    WindowGroup {
      Root(model: model) {}
        .overlay(alignment: .top) { if !result.isEmpty { Text(result) } }
        .task { for await post in Snapshot.posts { result = result.isEmpty ? post : "Duplicate dispatch" } }
        #if os(macOS)
          .frame(minWidth: 1000, minHeight: 700)
        #endif
    }
  }
}
