// Only parity.yml compiles this entry point. No production workspace, Keychain
// lookup or live HTTP is needed to render a replay checkpoint.
import SwiftUI

private final class Snapshot: URLProtocol {
  static let input: [String: Any] = {
    let data = try! Data(contentsOf: Bundle.main.url(forResource: "controls", withExtension: "json")!)
    let cases = try! JSONSerialization.jsonObject(with: data) as! [String: [String: Any]]
    return cases[ProcessInfo.processInfo.environment["RELAY_CASE"]!]!
  }()
  override class func canInit(with request: URLRequest) -> Bool { true }
  override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
  override func stopLoading() {}
  override func startLoading() {
    let url = request.url!
    let body: Any
    switch url.path {
    case "/api/state": body = Self.input["state"]!
    case "/api/diagnostics":
      body = ["events": [["stage": "provider", "outcome": "started", "at": Int(Date.now.timeIntervalSince1970 * 1000),
                          "run": "00000001-0000-4000-8000-000000000001"]]]
    default: body = ["connected": false, "zen": false, "anthropic": false]
    }
    let response = HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: ["Content-Type": "application/json"])!
    client!.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
    client!.urlProtocol(self, didLoad: try! JSONSerialization.data(withJSONObject: body))
    client!.urlProtocolDidFinishLoading(self)
  }
}

@main struct ParityApp: App {
  #if os(iOS)
    @UIApplicationDelegateAdaptor(RelayAppDelegate.self) private var notifications
  #endif
  let model: Model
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
        #if os(macOS)
          .frame(minWidth: 1000, minHeight: 700)
        #endif
    }
  }
}
