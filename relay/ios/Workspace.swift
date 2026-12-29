import Security
import SwiftUI
import WebKit

private let workspace = URL(string: "https://relay-private.dmvinson326.workers.dev")!

private struct SavedSession: Codable {
  let value: String
  let expires: Date?

  private static var query: [String: Any] {
    [kSecClass as String: kSecClassGenericPassword,
     kSecAttrService as String: workspace.absoluteString,
     kSecAttrAccount as String: "CF_Authorization"]
  }

  static func clear() {
    SecItemDelete(query as CFDictionary)
  }

  static func save(_ cookie: HTTPCookie) {
    let session = SavedSession(value: cookie.value, expires: cookie.expiresDate)
    guard let data = try? JSONEncoder().encode(session) else { return }
    var item = query
    item[kSecValueData as String] = data
    item[kSecAttrAccessible as String] = kSecAttrAccessibleWhenUnlockedThisDeviceOnly
    clear()
    SecItemAdd(item as CFDictionary, nil)
  }

  static func restore() -> HTTPCookie? {
    var lookup = query
    lookup[kSecReturnData as String] = true
    var result: CFTypeRef?
    guard SecItemCopyMatching(lookup as CFDictionary, &result) == errSecSuccess,
      let data = result as? Data, let saved = try? JSONDecoder().decode(Self.self, from: data)
    else { return nil }
    if let expires = saved.expires, expires <= Date() {
      clear()
      return nil
    }
    var properties: [HTTPCookiePropertyKey: Any] = [
      .name: "CF_Authorization", .value: saved.value, .originURL: workspace, .path: "/", .secure: "TRUE"
    ]
    properties[.expires] = saved.expires
    return HTTPCookie(properties: properties)
  }
}

struct SavedDrafts: Codable {
  var text: [String: String] = [:]
  var attachments: [String: [String: String]] = [:]
  var outbox: [Outgoing] = []
  #if os(macOS)
    private static let file = URL.applicationSupportDirectory.appending(path: "com.dmvinson.relay/drafts.json")
  #else
    private static let file = URL.applicationSupportDirectory.appending(path: "drafts.json")
  #endif

  static func load() -> SavedDrafts {
    guard let data = try? Data(contentsOf: file) else { return SavedDrafts() }
    return (try? JSONDecoder().decode(Self.self, from: data)) ?? SavedDrafts()
  }

  static func save(_ drafts: SavedDrafts) {
    if drafts.text.isEmpty && drafts.attachments.isEmpty && drafts.outbox.isEmpty {
      try? FileManager.default.removeItem(at: file)
      return
    }
    do {
      try FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
      try JSONEncoder().encode(drafts).write(to: file, options: [.atomic, .completeFileProtection])
      var url = file
      var values = URLResourceValues()
      values.isExcludedFromBackup = true
      try url.setResourceValues(values)
    } catch {
      // Editing must still work if the device is locked or out of space.
      return
    }
  }
}

@MainActor @Observable final class WorkspaceAccess: NSObject, URLSessionTaskDelegate {
  let origin: URL
  private let session: URLSession
  private(set) var expired = false
  var connecting = false

  init(origin: URL, cookie: HTTPCookie) {
    self.origin = origin
    let config = URLSessionConfiguration.ephemeral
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

  func disconnect() {
    SavedSession.clear()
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

  func data(for request: URLRequest) async throws -> (Data, URLResponse) {
    guard !expired, let url = request.url, url.scheme == "https", url.host == origin.host,
      url.port == origin.port else { throw URLError(.badURL) }
    let result = try await session.data(for: request, delegate: self)
    if let http = result.1 as? HTTPURLResponse,
      (300..<400).contains(http.statusCode) || http.statusCode == 401
        || (http.statusCode == 403 && (request.httpMethod == "GET" || http.mimeType != "application/json"))
    {
      disconnect()
      throw URLError(.userAuthenticationRequired)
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
  @State private var browserHost = ""
  @State private var model: Model?
  @State private var error = ""

  var body: some View {
    Group {
      if restoring {
        ProgressView().task {
          if let cookie = SavedSession.restore() {
            model = Model(access: WorkspaceAccess(origin: workspace, cookie: cookie))
          } else {
            signingIn = true
          }
          restoring = false
        }
      } else if let model, !model.access.expired {
        @Bindable var access = model.access
        Root(model: model) {
          Task {
            #if os(iOS)
              await notifications.signOut(model: model)
            #endif
            SavedDrafts.save(SavedDrafts())
            model.access.disconnect()
            self.model = nil
            error = ""
          }
        }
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
            Button("Cancel") { signingIn = false }.tint(.primary).fixedSize()
          }.padding()
          AccessBrowser(origin: workspace, host: $browserHost) { result in
            guard signingIn else { return }
            signingIn = false
            switch result {
            case .success(let cookie):
              SavedSession.save(cookie)
              model = Model(access: WorkspaceAccess(origin: workspace, cookie: cookie))
            case .failure(let failure):
              error = (failure as? URLError)?.code == .notConnectedToInternet
                ? "You’re offline. Check your connection and try again."
                : "We couldn’t finish signing you in. Please try again."
            }
          }
        }
      } else {
        ScrollView {
          VStack(alignment: .leading, spacing: 20) {
            Image("coast").resizable().interpolation(.none).scaledToFit()
              .clipShape(RoundedRectangle(cornerRadius: 16))
            Text("Relay").font(.largeTitle.bold())
            if !error.isEmpty { Text(error).foregroundStyle(.orange) }
            Button {
              error = ""
              browserHost = ""
              signingIn = true
            } label: {
              Label("Sign in", systemImage: "lock.fill")
                .frame(maxWidth: .infinity).padding(.vertical, 6)
            }.buttonStyle(.borderedProminent).tint(.white).foregroundStyle(.black)
          }.padding(24)
        }.onAppear {
          if model?.access.expired == true {
            model = nil
            error = "Your session ended. Sign in again."
          }
        }
      }
    }.preferredColorScheme(.dark)
  }
}

#if os(macOS)
  private typealias BrowserView = NSViewRepresentable
#else
  private typealias BrowserView = UIViewRepresentable
#endif

private struct AccessBrowser: BrowserView {
  let origin: URL
  @Binding var host: String
  let finish: (Result<HTTPCookie, Error>) -> Void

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
    web.load(URLRequest(url: origin))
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
        guard let cookie = cookies.first(where: {
          $0.name == "CF_Authorization" && $0.isSecure && $0.path == "/"
            && $0.domain.lowercased().trimmingCharacters(in: CharacterSet(charactersIn: ".")) == origin.host
        }) else {
          browser.finish(.failure(URLError(.userAuthenticationRequired)))
          return
        }
        browser.finish(.success(cookie))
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
