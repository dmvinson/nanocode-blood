import SwiftUI
import WebKit

@MainActor @Observable final class WorkspaceAccess: NSObject, URLSessionTaskDelegate {
  let origin: URL
  private let session: URLSession
  private(set) var expired = false

  static func origin(_ input: String) -> URL? {
    let text = input.trimmingCharacters(in: .whitespacesAndNewlines)
    guard let parts = URLComponents(string: text, encodingInvalidCharacters: false),
      parts.scheme?.lowercased() == "https", let host = parts.host?.lowercased(),
      !host.isEmpty, parts.user == nil, parts.password == nil,
      parts.path == "" || parts.path == "/", parts.query == nil, parts.fragment == nil,
      let url = URL(string: "https://" + host + (parts.port.map { ":\($0)" } ?? "")),
      [url.absoluteString, url.absoluteString + "/"].contains(text.lowercased())
    else { return nil }
    return url
  }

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
    expired = true
    session.invalidateAndCancel()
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
  @AppStorage("workspaceOrigin") private var saved = ""
  @State private var address = ""
  @State private var login: URL?
  @State private var browserHost = ""
  @State private var model: Model?
  @State private var error = ""

  var body: some View {
    Group {
      if let model, !model.access.expired {
        Root(model: model).safeAreaInset(edge: .bottom) {
          HStack {
            Label(saved, systemImage: "lock.fill").lineLimit(1)
            Spacer()
            Button("Disconnect") {
              model.access.disconnect()
              self.model = nil
              error = ""
            }
          }.font(.footnote).padding(.horizontal).padding(.vertical, 6).background(.bar)
        }
      } else if let login {
        VStack(spacing: 0) {
          HStack {
            Text(browserHost).lineLimit(2).truncationMode(.middle)
            Spacer()
            Button("Cancel") { self.login = nil }
          }.padding()
          AccessBrowser(origin: login, host: $browserHost) { result in
            guard self.login == login else { return }
            self.login = nil
            switch result {
            case .success(let access):
              saved = login.absoluteString
              model = Model(access: access)
            case .failure(let failure): error = failure.localizedDescription
            }
          }
        }
      } else {
        ScrollView {
          VStack(alignment: .leading, spacing: 20) {
            Image("coast").resizable().interpolation(.none).scaledToFit()
              .clipShape(RoundedRectangle(cornerRadius: 16))
            Text("Connect to Relay").font(.largeTitle.bold())
            Text("Enter the HTTPS address of a workspace you trust. Relay will send your messages and commands there.")
              .foregroundStyle(.secondary)
            TextField("Workspace address", text: $address, prompt: Text(verbatim: "https://relay.example.com"))
              .keyboardType(.URL).textInputAutocapitalization(.never).autocorrectionDisabled()
              .submitLabel(.go).onSubmit(signIn)
              .padding().background(.white.opacity(0.09), in: RoundedRectangle(cornerRadius: 12))
            if !error.isEmpty { Text(error).foregroundStyle(.orange) }
            Button(action: signIn) {
              Label("Sign in with Cloudflare Access", systemImage: "lock.fill")
                .frame(maxWidth: .infinity).padding(.vertical, 6)
            }.buttonStyle(.borderedProminent).tint(.white).foregroundStyle(.black)
          }.padding(24)
        }.onAppear {
          if address.isEmpty { address = saved }
          if model?.access.expired == true {
            model = nil
            error = "Access ended or was denied. Check your workspace and sign in again."
          }
        }
      }
    }.preferredColorScheme(.dark)
  }

  private func signIn() {
    guard let url = WorkspaceAccess.origin(address) else {
      error = "Use https:// followed by the host, without a path, query or credentials."
      return
    }
    error = ""
    browserHost = url.absoluteString
    login = url
  }
}

private struct AccessBrowser: UIViewRepresentable {
  let origin: URL
  @Binding var host: String
  let finish: (Result<WorkspaceAccess, Error>) -> Void

  func makeCoordinator() -> Coordinator { Coordinator(self) }
  func makeUIView(context: Context) -> WKWebView {
    let config = WKWebViewConfiguration()
    config.websiteDataStore = .nonPersistent()
    let web = WKWebView(frame: .zero, configuration: config)
    web.navigationDelegate = context.coordinator
    web.load(URLRequest(url: origin))
    return web
  }
  func updateUIView(_ web: WKWebView, context: Context) {}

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
        browser.host = "https://" + host + (url.port.map { ":\($0)" } ?? "")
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
        browser.finish(.success(WorkspaceAccess(origin: origin, cookie: cookie)))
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
