import Network
#if os(iOS)
  import SafariServices
#endif
import SwiftUI

extension Model {
  func connectChatGPT() {
    #if RELAY_ACCESS
      access.connecting = true
    #else
      connecting = true
    #endif
  }

  fileprivate func credential(_ plan: [String: Any], body: [String: String]? = nil) async throws -> (Data, Int) {
    guard plan["effect"] as? String == "request", let path = plan["path"] as? String,
      let method = plan["method"] as? String else { throw URLError(.badURL) }
    var command: [String: Any]? = body
    #if RELAY_ACCESS
      if method == "DELETE", path == "/api/credential", let result = try await access.removeChat(logout: false) {
        return result
      }
      if path == "/api/credential/callback" { command?["device"] = true }
    #endif
    let (data, status) = try await request(path, method: method, command: command)
    #if RELAY_ACCESS
      if path == "/api/credential/callback", status == 200 { try access.acceptChat(data, status: 200) }
    #endif
    return (data, status ?? 0)
  }
}

struct WorkspaceAccounts: View {
  let model: Model
  @State private var loading = true
  @State private var saving = false

  var body: some View {
    VStack(alignment: .leading, spacing: 22) {
      if let status = model.credentials {
        VStack(spacing: 8) {
          Text("Subscription").relayCaption()
          AccountSection(model: model, provider: .chatGPT, connected: status.connected, saving: $saving).relaySurface()
        }
        VStack(spacing: 8) {
          Text("API keys").relayCaption()
          VStack(spacing: 0) {
            AccountSection(model: model, provider: .zen, connected: status.zen, saving: $saving)
            Divider().padding(.leading, 50)
            AccountSection(model: model, provider: .anthropic, connected: status.anthropic, saving: $saving)
          }.relaySurface()
          Text("API keys are stored in this workspace, not on this device. Changes affect all workspace devices.")
            .font(RelayTokens.font(.metadata)).foregroundStyle(RelayTokens.secondary)
        }
      } else if loading {
        ProgressView("Checking accounts…")
      } else {
        Text("Couldn’t check workspace accounts.")
        Button("Try again") { Task { await refresh() } }.buttonStyle(RelayAction())
      }
    }.disabled(saving).task { await refresh() }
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

  private var providerID: String { String(provider.prefix.dropLast()) }

  var body: some View {
    let plan = try? clientStep("accounts", ["event": "account", "apple": true, "provider": providerID,
      "connected": connected, "editing": editingKey, "local": model.credentials?.local == true,
      "recover": model.credentials?.recover == true,
      "present": !key.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty])
    let status = plan?["message"] as? String ?? "Unavailable"
    VStack(alignment: .leading, spacing: 0) {
      if plan?["showLogin"] as? Bool == true {
        Button { login = true } label: {
          RelayLabel(title: provider.rawValue, symbol: "person", value: "Sign in", chevron: "arrow.up.right").relayRow()
        }.accessibilityLabel("Connect ChatGPT")
      } else if plan?["edit"] as? Bool == true {
        VStack(alignment: .leading, spacing: 12) {
          Text(provider.rawValue).font(RelayTokens.font(.row))
          SecureField("\(provider.rawValue) API key", text: $key).textFieldStyle(.plain).autocorrectionDisabled()
            .focused($focused).onAppear { focused = true }.frame(minHeight: 44).padding(.horizontal, 12).relaySurface()
            #if os(iOS)
              .textInputAutocapitalization(.never)
            #endif
          Text(provider.billing).font(RelayTokens.font(.metadata)).foregroundStyle(RelayTokens.secondary)
          HStack {
            Button("Cancel") { key = ""; editingKey = false }.buttonStyle(RelayAction())
            Button("Save key") { update(key.trimmingCharacters(in: .whitespacesAndNewlines)) }
              .buttonStyle(RelayAction(primary: true)).disabled(plan?["save"] as? Bool != true)
          }
        }.padding(RelayTokens.gutter)
      } else if let label = plan?["label"] as? String, !label.isEmpty {
        Button { editingKey = true } label: {
          RelayLabel(title: provider.rawValue, symbol: "key", value: label).relayRow()
        }.accessibilityIdentifier(label).accessibilityValue(status)
      } else {
        RelayLabel(title: provider.rawValue, symbol: "person", value: status, chevron: nil).relayRow()
      }
      if let retention = plan?["retention"] as? String, !retention.isEmpty {
        Text("\(provider.billing) \(retention)").font(RelayTokens.font(.metadata)).foregroundStyle(RelayTokens.secondary)
          .padding(.horizontal, 16).padding(.bottom, 12)
      }
      if plan?["showDisconnect"] as? Bool == true {
        Button("Disconnect \(provider.rawValue)", role: .destructive) { confirming = true }
          .foregroundStyle(RelayTokens.danger).relayRow()
          .confirmationDialog("Disconnect \(provider.rawValue) for all workspace devices?", isPresented: $confirming, titleVisibility: .visible) {
            Button("Disconnect", role: .destructive) { update(nil) }
          }
      }
    }.sheet(isPresented: $login) { ChatGPTLogin(model: model) }
    .alert("Couldn’t confirm the account change", isPresented: $failed) {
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
        let action = value == nil ? "remove" : "save"
        let plan = try clientStep("accounts", ["event": "credential", "action": action, "provider": providerID,
          "present": value?.isEmpty == false])
        let (data, status) = try await model.credential(plan, body: value.map { ["key": $0] })
        let result = try clientStep("accounts", ["event": "changed", "action": action, "provider": providerID,
          "status": status,
          "revoked": (try? JSONDecoder().decode([String: Bool].self, from: data))?["revoked"] == true])
        guard result["effect"] as? String != "failed" else { throw URLError(.badServerResponse) }
        await model.refreshCredential()
        unconfirmed = result["effect"] as? String == "warn"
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
            Button("Cancel", action: cancel).keyboardShortcut(.cancelAction)
          }.padding(32).onAppear { NSWorkspace.shared.open(authorization) }
        #else
          AuthorizationBrowser(url: authorization, cancel: cancel).ignoresSafeArea()
        #endif
      } else if failure {
        ContentUnavailableView {
          Label("Couldn’t connect ChatGPT", systemImage: "person.crop.circle.badge.exclamationmark")
        } description: {
          Text("Your messages are still here. Try signing in again.")
        } actions: {
          Button("Try again") { failure = false; attempt = UUID() }
          Button("Cancel", action: cancel)
        }
      } else {
        VStack(spacing: 16) {
          ProgressView(finishing ? "Finishing sign-in…" : "Opening ChatGPT…")
          if !finishing { Button("Cancel", action: cancel) }
        }.padding(32)
      }
    }.interactiveDismissDisabled(finishing).task(id: attempt) {
      do {
        let plan = try clientStep("accounts", ["event": "credential", "action": "login"])
        guard let delay = plan["delay"] as? Int else { throw URLError(.badServerResponse) }
        let (data, status) = try await model.credential(plan, body: [:])
        guard let url = try JSONDecoder().decode([String: URL].self, from: data)["url"],
          try clientStep("accounts", ["event": "login", "action": "login", "apple": true, "status": status, "present": true,
            "secure": url.scheme == "https", "trusted": url.host == "auth.openai.com"])["effect"] as? String == "authorize",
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
        try await Task.sleep(for: .milliseconds(delay))
        if listener === server { stop(); failure = true }
      } catch {
        if !Task.isCancelled { stop(); failure = true }
      }
    }.onDisappear { stop() }
  }

  private func cancel() {
    guard let plan = try? clientStep("accounts", ["event": "login", "action": "cancel", "apple": true,
      "finishing": finishing]), plan["effect"] as? String == "dismiss" else { return }
    stop()
    dismiss()
  }

  private func stop() {
    listener?.cancel()
    listener = nil
    authorization = nil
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
        guard fields.count == 3, fields[0] == "GET", fields[1].hasPrefix("/auth/callback?"),
          let callback = URLComponents(string: "http://127.0.0.1:1455" + fields[1]),
          let plan = try? clientStep("accounts", ["event": "credential", "action": "callback", "apple": true,
            "active": listener != nil, "matches": callback.queryItems?.first(where: { $0.name == "state" })?.value == state]),
          plan["effect"] as? String == "request",
          let url = callback.string else { return connection.cancel() }
        finishing = true
        stop()
        let response = try? await model.credential(plan, body: ["url": url])
        guard let next = try? clientStep("accounts", ["event": "login", "action": "callback",
          "apple": true, "status": response?.1 ?? 0]), let result = next["message"] as? String else {
          failure = true
          finishing = false
          return connection.cancel()
        }
        failure = next["effect"] as? String != "complete"
        if !failure { await model.refreshCredential() }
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
