import Network
#if os(iOS)
  import SafariServices
#endif
import SwiftUI

extension Model {
  func connectChatGPT() { access.connecting = true }
}

struct WorkspaceAccounts: View {
  let model: Model
  @Environment(\.dismiss) private var dismiss
  @State private var loading = true
  @State private var saving = false

  var body: some View {
    NavigationStack {
      Form {
        if let status = model.credentials {
          AccountSection(model: model, provider: .chatGPT, connected: status.connected, saving: $saving)
          AccountSection(model: model, provider: .zen, connected: status.zen, saving: $saving)
          AccountSection(model: model, provider: .anthropic, connected: status.anthropic, saving: $saving)
          Text("API keys are stored in this workspace, not on this device. Changes affect all workspace devices.")
            .font(.footnote).foregroundStyle(.secondary)
        } else if loading {
          ProgressView("Checking accounts…")
        } else {
          Text("Couldn’t check workspace accounts.")
          Button("Try again") { Task { await refresh() } }
        }
      }.formStyle(.grouped).disabled(saving).navigationTitle("Workspace accounts")
        #if os(iOS)
          .navigationBarTitleDisplayMode(.inline)
        #endif
        .toolbar {
          ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() }.disabled(saving) }
        }
    }.buttonStyle(.automatic).interactiveDismissDisabled(saving).task { await refresh() }
    #if os(macOS)
      .frame(width: 480, height: 650)
    #endif
  }

  private func refresh() async {
    loading = true
    await model.refreshCredential()
    loading = false
  }
}

private struct AccountSection: View {
  let model: Model
  let provider: Provider
  let connected: Bool
  @Binding var saving: Bool
  @State private var key = ""
  @State private var editingKey = false
  @FocusState private var focused: Bool
  @State private var login = false
  @State private var confirming = false
  @State private var failed = false
  @State private var unconfirmed = false

  var body: some View {
    Section {
      LabeledContent(provider.rawValue, value: connected ? (provider == .chatGPT ? "Connected" : "Key saved") : "Not connected")
      if provider == .chatGPT {
        if !connected {
          Button("Connect ChatGPT") { login = true }
            .sheet(isPresented: $login) { ChatGPTLogin(model: model) }
        }
      } else if editingKey {
        SecureField("\(provider.rawValue) API key", text: $key).autocorrectionDisabled()
          .focused($focused).onAppear { focused = true }
          #if os(iOS)
            .textInputAutocapitalization(.never)
          #endif
        Button("Save key") {
          update(key.trimmingCharacters(in: .whitespacesAndNewlines))
        }.disabled(key.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
        Button("Cancel") { key = ""; editingKey = false }
      } else {
        Button(connected ? "Replace key" : "Add key") { editingKey = true }
      }
      if connected && !editingKey {
        Button("Disconnect \(provider.rawValue)", role: .destructive) { confirming = true }
          .confirmationDialog("Disconnect \(provider.rawValue) for all workspace devices?", isPresented: $confirming, titleVisibility: .visible) {
            Button("Disconnect", role: .destructive) { update(nil) }
          }
      }
    } footer: {
      if provider == .chatGPT {
        let retention = model.credentials?.local == true ? "Your local host saves this login on disk." : "Sign in again if the workspace restarts."
        Text("\(provider.billing) \(retention)")
      } else { Text(provider.billing) }
    }.alert("Couldn’t confirm the account change", isPresented: $failed) {
      Button("Check again") { Task { await model.refreshCredential() } }
    }.alert("Disconnected from Relay", isPresented: $unconfirmed) {
      Button("OK") {}
    } message: {
      Text("Revocation was not confirmed. Disconnect Relay in ChatGPT Settings.")
    }
  }

  private func update(_ value: String?) {
    key = ""
    editingKey = false
    saving = true
    Task {
      defer { saving = false }
      do {
        var url = model.access.origin.appending(path: "api/credential")
        if provider != .chatGPT { url.append(path: String(provider.prefix.dropLast())) }
        var request = URLRequest(url: url)
        request.httpMethod = value == nil ? "DELETE" : "POST"
        if let value {
          request.setValue("application/json", forHTTPHeaderField: "Content-Type")
          request.httpBody = try JSONEncoder().encode(["key": value])
        }
        let (data, response) = try await model.access.data(for: request)
        guard let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode)
        else { throw URLError(.badServerResponse) }
        await model.refreshCredential()
        if provider == .chatGPT {
          unconfirmed = try JSONDecoder().decode([String: Bool].self, from: data)["revoked"] != true
        }
      } catch { failed = true }
    }
  }
}

#if os(iOS)
private struct AuthorizationBrowser: UIViewControllerRepresentable {
  let url: URL
  let cancel: () -> Void
  final class Coordinator: NSObject, SFSafariViewControllerDelegate {
    let cancel: () -> Void
    init(_ cancel: @escaping () -> Void) { self.cancel = cancel }
    func safariViewControllerDidFinish(_ controller: SFSafariViewController) { cancel() }
  }
  func makeCoordinator() -> Coordinator { Coordinator(cancel) }
  func makeUIViewController(context: Context) -> SFSafariViewController {
    let browser = SFSafariViewController(url: url)
    browser.delegate = context.coordinator
    browser.dismissButtonStyle = .cancel
    return browser
  }
  func updateUIViewController(_ controller: SFSafariViewController, context: Context) {}
}
#endif

// The direct subscription flow requires a loopback redirect. Present Safari in
// Relay so iOS keeps the listener active while the owner authorizes the account.
struct ChatGPTLogin: View {
  let model: Model
  @Environment(\.dismiss) private var dismiss
  @State private var listener: NWListener?
  @State private var authorization: URL?
  @State private var failure = false
  @State private var finishing = false
  @State private var attempt = UUID()

  var body: some View {
    ZStack {
      if let authorization {
        #if os(macOS)
          VStack(spacing: 16) {
            ProgressView("Waiting for ChatGPT…")
            Text("Finish in your browser. Relay will reopen automatically.").foregroundStyle(.secondary)
            Link("Reopen browser", destination: authorization)
            Button("Cancel") { dismiss() }.keyboardShortcut(.cancelAction)
          }.padding(32).onAppear { NSWorkspace.shared.open(authorization) }
        #else
          AuthorizationBrowser(url: authorization) { if !finishing { stop(); dismiss() } }.ignoresSafeArea()
        #endif
      } else if failure {
        ContentUnavailableView {
          Label("Couldn’t connect ChatGPT", systemImage: "person.crop.circle.badge.exclamationmark")
        } description: {
          Text("Your messages are still here. Try signing in again.")
        } actions: {
          Button("Try again") { failure = false; attempt = UUID() }
          Button("Cancel") { dismiss() }
        }
      } else {
        VStack(spacing: 16) {
          ProgressView(finishing ? "Finishing sign-in…" : "Opening ChatGPT…")
          if !finishing { Button("Cancel") { stop(); dismiss() } }
        }.padding(32)
      }
    }.interactiveDismissDisabled(finishing).task(id: attempt) {
      do {
        let data = try await post("login", body: [:])
        guard let url = try JSONDecoder().decode([String: URL].self, from: data)["url"],
          url.scheme == "https", url.host == "auth.openai.com",
          let state = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems?
            .first(where: { $0.name == "state" })?.value else { throw URLError(.badURL) }
        try Task.checkCancellation()
        let parameters = NWParameters.tcp
        parameters.requiredLocalEndpoint = .hostPort(host: "127.0.0.1", port: 1455)
        let server = try NWListener(using: parameters)
        server.stateUpdateHandler = { [weak server] status in
          Task { @MainActor in
            guard let server, listener === server else { return }
            switch status {
            case .ready: authorization = url
            case .failed: stop(); failure = true
            default: break
            }
          }
        }
        server.newConnectionHandler = { connection in
          connection.start(queue: .main)
          Task { @MainActor in receive(connection, state: state) }
        }
        listener = server
        server.start(queue: .main)
        try await Task.sleep(for: .seconds(600))
        if listener === server { stop(); failure = true }
      } catch {
        if !Task.isCancelled { stop(); failure = true }
      }
    }.onDisappear { stop() }
  }

  private func stop() {
    listener?.cancel()
    listener = nil
    authorization = nil
  }

  private func post(_ path: String, body: [String: String]) async throws -> Data {
    var request = URLRequest(url: model.access.origin.appending(path: "api/credential/" + path))
    request.httpMethod = "POST"
    request.setValue("application/json", forHTTPHeaderField: "Content-Type")
    request.httpBody = try JSONEncoder().encode(body)
    let (data, response) = try await model.access.data(for: request)
    guard (response as? HTTPURLResponse)?.statusCode == 200 else { throw URLError(.badServerResponse) }
    return data
  }

  private func receive(_ connection: NWConnection, state: String, bytes: Data = Data()) {
    connection.receive(minimumIncompleteLength: 1, maximumLength: 16384) { chunk, _, done, error in
      Task { @MainActor in
        guard let chunk, error == nil, bytes.count + chunk.count <= 16384 else { return connection.cancel() }
        let data = bytes + chunk
        guard let end = data.range(of: Data("\r\n".utf8)) else {
          if done { return connection.cancel() }
          return receive(connection, state: state, bytes: data)
        }
        let fields = String(decoding: data[..<end.lowerBound], as: UTF8.self).split(separator: " ")
        guard listener != nil, fields.count == 3, fields[0] == "GET", fields[1].hasPrefix("/auth/callback?"),
          let callback = URLComponents(string: "http://127.0.0.1:1455" + fields[1]),
          callback.queryItems?.first(where: { $0.name == "state" })?.value == state,
          let url = callback.string else { return connection.cancel() }
        finishing = true
        stop()
        do {
          _ = try await post("callback", body: ["url": url])
          await model.refreshCredential()
        } catch { failure = true }
        let result = failure ? "Sign-in failed. Return to Relay to try again." : "ChatGPT connected. You can close this tab."
        connection.send(content: Data("HTTP/1.1 200 OK\r\nCache-Control: no-store\r\nConnection: close\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n\(result)".utf8), completion: .contentProcessed { _ in connection.cancel() })
        #if os(macOS)
          NSApp.activate(ignoringOtherApps: true)
        #endif
        finishing = false
        if !failure { dismiss() }
      }
    }
  }
}
