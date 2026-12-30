import Security
import SwiftUI
import WebKit

private let workspace = URL(string: "https://relay-private.dmvinson326.workers.dev")!
private let accessTeam = URL(string: "https://odd-shadow-a90a.cloudflareaccess.com")!

private func authorization(_ cookies: [HTTPCookie], for origin: URL) -> HTTPCookie? {
  cookies.first {
    $0.name == "CF_Authorization" && !$0.value.isEmpty && $0.isSecure && $0.path == "/"
      && $0.domain.lowercased().trimmingCharacters(in: CharacterSet(charactersIn: ".")) == origin.host
      && ($0.expiresDate ?? .distantFuture) > .now
  }
}

private struct SavedSession: Codable {
  var value: String
  var expires: Date?
  var team: String?
  var teamExpires: Date?
  var teamHost: String?
  var sameSite: String?

  init(_ cookie: HTTPCookie, teamCookie: HTTPCookie?) {
    value = cookie.value
    expires = cookie.expiresDate
    team = teamCookie?.value
    teamExpires = teamCookie?.expiresDate
    teamHost = accessTeam.host
    sameSite = teamCookie?.sameSitePolicy?.rawValue
  }

  var teamCookie: HTTPCookie? {
    guard let team, teamHost == accessTeam.host, (teamExpires ?? .distantFuture) > .now else { return nil }
    var properties: [HTTPCookiePropertyKey: Any] = [
      .name: "CF_Authorization", .value: team, .originURL: accessTeam, .path: "/",
      .secure: "TRUE", .init("HttpOnly"): "TRUE"
    ]
    properties[.expires] = teamExpires
    properties[.sameSitePolicy] = sameSite
    return HTTPCookie(properties: properties)
  }

  private static var query: [String: Any] {
    [kSecClass as String: kSecClassGenericPassword,
     kSecAttrService as String: workspace.absoluteString,
     kSecAttrAccount as String: "CF_Authorization"]
  }

  static func clear() -> Bool {
    let status = SecItemDelete(query as CFDictionary)
    return status == errSecSuccess || status == errSecItemNotFound
  }

  func save() throws {
    let changes: [String: Any] = [kSecValueData as String: try JSONEncoder().encode(self),
      kSecAttrAccessible as String: kSecAttrAccessibleWhenUnlockedThisDeviceOnly]
    var status = SecItemUpdate(Self.query as CFDictionary, changes as CFDictionary)
    if status == errSecItemNotFound {
      status = SecItemAdd(Self.query.merging(changes) { _, new in new } as CFDictionary, nil)
    }
    guard status == errSecSuccess else { throw NSError(domain: NSOSStatusErrorDomain, code: Int(status)) }
  }

  static func restore() throws -> SavedSession? {
    var lookup = query
    lookup[kSecReturnData as String] = true
    var result: CFTypeRef?
    let status = SecItemCopyMatching(lookup as CFDictionary, &result)
    if status == errSecItemNotFound { return nil }
    guard status == errSecSuccess, let data = result as? Data else {
      throw NSError(domain: NSOSStatusErrorDomain, code: Int(status))
    }
    return try JSONDecoder().decode(Self.self, from: data)
  }

  var cookie: HTTPCookie? {
    var properties: [HTTPCookiePropertyKey: Any] = [
      .name: "CF_Authorization", .value: value, .originURL: workspace, .path: "/", .secure: "TRUE"
    ]
    properties[.expires] = expires
    return HTTPCookie(properties: properties)
  }
}

struct SavedDrafts: Codable {
  var text: [String: String] = [:]
  var attachments: [String: [String: String]] = [:]
  var outbox: [Outgoing] = []
  #if RELAY_PARITY
    private static let file = URL.temporaryDirectory.appending(path: UUID().uuidString + "/drafts.json")
  #elseif os(macOS)
    private static let file = URL.applicationSupportDirectory.appending(path: "com.dmvinson.relay/drafts.json")
  #else
    private static let file = URL.applicationSupportDirectory.appending(path: "drafts.json")
  #endif

  static func load() -> SavedDrafts {
    guard let data = try? Data(contentsOf: file) else { return SavedDrafts() }
    return (try? JSONDecoder().decode(Self.self, from: data)) ?? SavedDrafts()
  }

  func input(event: String) -> [String: Any] {
    ["event": event, "apple": true, "files": Array(attachments.keys), "outbox": outbox.map(\.pending),
      "entries": text.map { ["key": $0.key, "text": $0.value] }]
  }

  func projected(_ plan: [String: Any]) -> SavedDrafts? {
    guard let entries = plan["entries"] as? [[String: String]], let files = plan["files"] as? [String],
      let pending = plan["outbox"] as? [[String: Any]] else { return nil }
    var result = SavedDrafts()
    for entry in entries {
      if let key = entry["key"] { result.text[key] = entry["text"] }
    }
    for room in files { result.attachments[room] = attachments[room] }
    for entry in pending {
      if let id = entry["clientId"] as? String, let item = outbox.first(where: { $0.id == id }) {
        result.outbox.append(item)
      }
    }
    return result
  }

  static func clear() {
    try? FileManager.default.removeItem(at: file)
  }

  static func save(_ drafts: SavedDrafts) -> Bool {
    do {
      try FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
      try JSONEncoder().encode(drafts).write(to: file, options: [.atomic, .completeFileProtection])
    } catch {
      return false
    }
    // The replacement is already committed even if setting backup metadata fails.
    var url = file
    var values = URLResourceValues()
    values.isExcludedFromBackup = true
    try? url.setResourceValues(values)
    return true
  }
}

@MainActor @Observable final class WorkspaceAccess: NSObject, URLSessionTaskDelegate {
  let origin: URL
  private let session: URLSession
  private var recovery: Task<Void, Never>?
  private var signingOut = false
  private var removing = false
  private(set) var expired = false
  var connecting = false

  private var chatItem: [String: Any] {
    // Use the local login Keychain on Mac. The data protection Keychain
    // requires an access group that the standalone Mac build does not have.
    [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: origin.absoluteString,
     kSecAttrAccount as String: "Relay.ChatGPT", kSecAttrSynchronizable as String: false]
  }

  #if RELAY_PARITY
    var hasChat: Bool { false }
  #else
    var hasChat: Bool { !removing && !signingOut && savedChat() != nil }
  #endif

  private func savedChat() -> String? {
    var query = chatItem
    query[kSecReturnData as String] = true
    var value: CFTypeRef?
    guard SecItemCopyMatching(query as CFDictionary, &value) == errSecSuccess,
      let bytes = value as? Data else { return nil }
    return String(data: bytes, encoding: .utf8)
  }

  func acceptChat(_ data: Data, status: Int) throws {
    struct Reply: Decodable { let snapshot: String? }
    let snapshot = (try? JSONDecoder().decode(Reply.self, from: data))?.snapshot
    let plan = try clientStep("accounts", ["event": "device", "apple": true, "status": status,
      "present": snapshot != nil, "signedOut": signingOut])
    switch plan["effect"] as? String {
    case "clear": SecItemDelete(chatItem as CFDictionary)
    case "persist":
      guard let snapshot else { throw URLError(.cannotParseResponse) }
      var changes: [String: Any] = [kSecValueData as String: Data(snapshot.utf8)]
      #if os(iOS)
        changes[kSecAttrAccessible as String] = kSecAttrAccessibleWhenUnlockedThisDeviceOnly
      #endif
      var result = SecItemUpdate(chatItem as CFDictionary, changes as CFDictionary)
      if result == errSecItemNotFound {
        result = SecItemAdd(chatItem.merging(changes) { _, new in new } as CFDictionary, nil)
      }
      guard result == errSecSuccess else { throw URLError(.cannotWriteToFile) }
    default: break
    }
  }

  private func deviceRequest(_ snapshot: String, disconnect: Bool) async throws -> (Data, Int) {
    let plan = try clientStep("accounts", ["event": "device", "apple": true, "present": true])
    guard let path = plan["path"] as? String, let method = plan["method"] as? String else { throw URLError(.badURL) }
    var request = URLRequest(url: origin.appending(path: path))
    request.httpMethod = method
    request.timeoutInterval = disconnect ? 12 : 25
    request.setValue("application/json", forHTTPHeaderField: "Content-Type")
    request.httpBody = try JSONSerialization.data(withJSONObject: ["snapshot": snapshot, "disconnect": disconnect])
    let (body, response) = try await data(for: request)
    return (body, (response as? HTTPURLResponse)?.statusCode ?? 0)
  }

  func recoverChat() async {
    if let recovery { return await recovery.value }
    guard !removing, !signingOut, let snapshot = savedChat() else { return }
    let task = Task {
      defer { recovery = nil }
      guard let (data, status) = try? await deviceRequest(snapshot, disconnect: false),
        savedChat() == snapshot else { return }
      try? acceptChat(data, status: status)
    }
    recovery = task
    await task.value
  }

  func removeChat(logout: Bool) async throws -> (Data, Int)? {
    removing = true
    await recovery?.value
    signingOut = logout
    defer { removing = false }
    guard let snapshot = savedChat() else { return nil }
    defer { SecItemDelete(chatItem as CFDictionary) }
    let result = try await deviceRequest(snapshot, disconnect: true)
    // Explicit disconnect targets the whole workspace, even if another
    // device has since replaced our session. Logout targets only our copy.
    return !logout && result.1 == 409 ? nil : result
  }

  init(origin: URL, cookie: HTTPCookie, config: URLSessionConfiguration = .ephemeral) {
    self.origin = origin
    config.urlCache = nil
    config.httpCookieStorage?.setCookie(cookie)
    session = URLSession(configuration: config)
  }

  nonisolated func urlSession(
    _ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void
  ) {
    completionHandler(nil)
  }

  fileprivate var saved: SavedSession?

  fileprivate func remember(_ sessionInfo: SavedSession, fresh: Bool) throws {
    var current = sessionInfo
    if let cookie = authorization(session.configuration.httpCookieStorage?.cookies(for: origin) ?? [], for: origin) {
      current.value = cookie.value
      current.expires = cookie.expiresDate
    }
    if fresh || current.value != sessionInfo.value || current.expires != sessionInfo.expires { try current.save() }
    saved = current
  }

  func disconnect() {
    saved = nil
    expired = true
    session.invalidateAndCancel()
  }

  func socket(for url: URL) -> URLSessionWebSocketTask? {
    guard !expired, url.scheme == "wss", url.host == origin.host, url.port == origin.port,
      url.path == "/api/events" else { return nil }
    var request = URLRequest(url: url)
    if let cookies = session.configuration.httpCookieStorage?.cookies(for: origin) {
      request.allHTTPHeaderFields = HTTPCookie.requestHeaderFields(with: cookies)
    }
    let socket = session.webSocketTask(with: request)
    socket.delegate = self
    return socket
  }

  func verify() async throws {
    let check = try clientStep("accounts", ["event": "credential", "action": "check"])
    guard let path = check["path"] as? String, let url = URL(string: path, relativeTo: origin) else { throw URLError(.badURL) }
    let (body, response) = try await data(for: URLRequest(url: url, timeoutInterval: 15), checking: true)
    guard (response as? HTTPURLResponse)?.statusCode == 200 else { throw URLError(.badServerResponse) }
    _ = try JSONDecoder().decode(Model.Credentials.self, from: body)
  }

  func data(for request: URLRequest, checking: Bool = false) async throws -> (Data, URLResponse) {
    guard !expired, let url = request.url, url.scheme == "https", url.host == origin.host,
      url.port == origin.port else { throw URLError(.badURL) }
    let result = try await session.data(for: request, delegate: self)
    guard !expired, let http = result.1 as? HTTPURLResponse else { throw URLError(.badServerResponse) }
    let next = http.value(forHTTPHeaderField: "Location").flatMap { URL(string: $0) }
    let challenge = next?.scheme == "https" && next?.host == accessTeam.host && next?.port == accessTeam.port
      && next?.path == "/cdn-cgi/access/login/" + (origin.host ?? "")
    let plan = try clientStep("accounts", ["event": "session", "status": http.statusCode,
      "active": checking, "trusted": challenge, "get": request.httpMethod == "GET", "json": http.mimeType == "application/json"])
    switch plan["effect"] as? String {
    case "request":
      // Check the owner endpoint once. Never follow an API redirect or replay a mutation.
      try await verify()
      throw URLError(.badServerResponse)
    case "expire":
      disconnect()
      throw URLError(.userAuthenticationRequired)
    default: break
    }
    if (200..<300).contains(http.statusCode), let saved {
      try? remember(saved, fresh: false)
    }
    return result
  }
}

struct WorkspaceSetup: View {
  #if os(iOS)
    @EnvironmentObject private var notifications: RelayAppDelegate
  #endif
  @State private var signingIn = false
  @State private var restoring = true
  @State private var pending: SavedSession?
  @State private var teamCookie: HTTPCookie?
  @State private var retry = false
  @State private var loggingOut = false
  @State private var browserHost = ""
  @State private var model: Model?
  @State private var error = ""

  private func transition(_ action: String, cookie: SavedSession? = nil, offline: Bool = false) {
    guard let plan = try? clientStep("accounts", ["event": "workspace", "action": action,
      "active": signingIn, "present": cookie != nil, "offline": offline]),
      let effect = plan["effect"] as? String, effect != "ignore" else { return }
    signingIn = effect == "browser"
    error = plan["message"] as? String ?? ""
    if signingIn { browserHost = "" }
    if effect == "persist", let cookie {
      pending = cookie
      restoring = true
    } else if effect == "idle" {
      model = nil
    } else if effect == "discard", let model {
      guard SavedSession.clear() else {
        model.notice = "Couldn’t remove the saved login. Unlock your device and try signing out again."
        return
      }
      loggingOut = true
      model.access.saved = nil
      teamCookie = nil
      SavedDrafts.clear()
      Task {
        let warning = "ChatGPT revocation was not confirmed. Disconnect Relay in ChatGPT Settings."
        do {
          if let (body, status) = try await model.access.removeChat(logout: true),
            status != 200 || (try? JSONDecoder().decode([String: Bool].self, from: body))?["revoked"] != true {
            error = warning
          }
        } catch { self.error = warning }
        #if os(iOS)
          await notifications.signOut(model: model)
        #else
          model.alerts.disable()
        #endif
        model.access.disconnect()
        self.model = nil
        loggingOut = false
      }
    }
  }

  private func restore() async {
    defer { restoring = false }
    retry = false
    do {
      let saved = try pending ?? SavedSession.restore()
      teamCookie = saved?.teamCookie
      var input: [String: Any] = ["event": "restore", "present": saved != nil,
        "now": Int(Date.now.timeIntervalSince1970 * 1000)]
      if let expires = saved?.expires { input["expires"] = Int(expires.timeIntervalSince1970 * 1000) }
      let plan = try clientStep("accounts", input)
      guard plan["effect"] as? String == "resume", let saved, let cookie = saved.cookie else {
        pending = nil
        transition("start")
        return
      }
      let access = WorkspaceAccess(origin: workspace, cookie: cookie)
      do { try await access.verify() } catch where access.expired {
        if pending == nil { transition("expire") }
        else {
          pending = nil
          teamCookie = nil
          self.error = "Workspace access denied. Check your account and try again."
        }
        return
      }
      try access.remember(saved, fresh: pending != nil)
      pending = nil
      model = Model(access: access)
    } catch {
      retry = true
      self.error = (try? clientStep("accounts", ["event": "restore", "offline": true])["message"] as? String) ?? error.localizedDescription
    }
  }

  var body: some View {
    Group {
      if loggingOut {
        ProgressView()
      } else if restoring {
        ProgressView().task { await restore() }
      } else if let model, !model.access.expired {
        @Bindable var access = model.access
        Root(model: model) { transition("logout") }
        #if os(iOS)
          .task { await notifications.restore(model: model) }
        #endif
        .sheet(isPresented: $access.connecting) {
          ChatGPTLogin(model: model)
        }
      } else if signingIn {
        VStack(spacing: 0) {
          HStack {
            Text(browserHost.isEmpty ? workspace.host ?? workspace.absoluteString : browserHost)
              .font(.footnote).foregroundStyle(.secondary).lineLimit(1).truncationMode(.middle)
            Spacer()
            Button("Cancel") { transition("cancel") }.tint(.primary).fixedSize()
          }.padding()
          AccessBrowser(origin: workspace, teamCookie: teamCookie, host: $browserHost) { result in
            switch result {
            case .success(let cookie):
              transition("finish", cookie: cookie)
            case .failure(let failure):
              transition("finish", offline: (failure as? URLError)?.code == .notConnectedToInternet)
            }
          }
        }
      } else {
        ScrollView {
          VStack(alignment: .leading, spacing: 20) {
            HStack(spacing: 10) { RelayMark(); Text("Relay").font(RelayTokens.font(.title)) }
            if !error.isEmpty { Text(error).foregroundStyle(RelayTokens.danger) }
            Button {
              if retry { restoring = true } else { transition("start") }
            } label: {
              Label(retry ? "Try again" : "Sign in", systemImage: "lock.fill")
                .frame(maxWidth: .infinity).padding(.vertical, 6)
            }.buttonStyle(RelayAction(primary: true))
          }.frame(maxWidth: 520).padding(RelayTokens.desktopInset).frame(maxWidth: .infinity)
        }.onAppear {
          if model?.access.expired == true {
            model = nil
            transition("expire")
          }
        }
      }
    }.font(RelayTokens.font(16)).foregroundStyle(RelayTokens.foreground).background(RelayTokens.background)
    #if os(iOS)
      .onReceive(NotificationCenter.default.publisher(for: UIApplication.protectedDataDidBecomeAvailableNotification)) { _ in
        if retry { restoring = true }
      }
    #endif
  }
}

#if os(macOS)
  private typealias BrowserView = NSViewRepresentable
#else
  private typealias BrowserView = UIViewRepresentable
#endif

private struct AccessBrowser: BrowserView {
  let origin: URL
  let teamCookie: HTTPCookie?
  @Binding var host: String
  let finish: (Result<SavedSession, Error>) -> Void

  func makeCoordinator() -> Coordinator { Coordinator(self) }
  #if os(macOS)
    func makeNSView(context: Context) -> WKWebView { browser(context) }
    func updateNSView(_ web: WKWebView, context: Context) {}
  #else
    func makeUIView(context: Context) -> WKWebView { browser(context) }
    func updateUIView(_ web: WKWebView, context: Context) {}
  #endif
  private func browser(_ context: Context) -> WKWebView {
    let config = WKWebViewConfiguration()
    config.websiteDataStore = .nonPersistent()
    let web = WKWebView(frame: .zero, configuration: config)
    web.navigationDelegate = context.coordinator
    Task {
      if let teamCookie { await config.websiteDataStore.httpCookieStore.setCookie(teamCookie) }
      web.load(URLRequest(url: origin))
    }
    return web
  }

  @MainActor final class Coordinator: NSObject, WKNavigationDelegate {
    let browser: AccessBrowser
    init(_ browser: AccessBrowser) { self.browser = browser }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction) async -> WKNavigationActionPolicy {
      guard action.targetFrame?.isMainFrame == true else { return .allow }
      guard action.request.url?.scheme == "https" else {
        browser.finish(.failure(URLError(.secureConnectionFailed)))
        return .cancel
      }
      return .allow
    }

    func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
      if let url = webView.url, let host = url.host {
        browser.host = host + (url.port.map { ":\($0)" } ?? "")
      }
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
      let origin = browser.origin
      guard let url = webView.url, url.scheme == "https", url.host == origin.host,
        url.port == origin.port, url.path == "/" || url.path.isEmpty else { return }
      webView.configuration.websiteDataStore.httpCookieStore.getAllCookies { [weak self] cookies in
        guard let self else { return }
        guard let cookie = authorization(cookies, for: origin) else {
          browser.finish(.failure(URLError(.userAuthenticationRequired)))
          return
        }
        browser.finish(.success(SavedSession(cookie, teamCookie: authorization(cookies, for: accessTeam))))
      }
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
      if (error as NSError).code != NSURLErrorCancelled { browser.finish(.failure(error)) }
    }
    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
      if (error as NSError).code != NSURLErrorCancelled { browser.finish(.failure(error)) }
    }
  }
}
