import Network
import SafariServices
import SwiftUI

extension Model {
  func connectChatGPT() { access.connecting = true }
}

struct ChatGPTAccount<Label: View>: View {
  let model: Model
  @ViewBuilder let label: () -> Label
  @State private var confirming = false
  @State private var failed = false

  var body: some View {
    Button {
      if model.chatGPTConnected == true { confirming = true }
      else { model.connectChatGPT() }
    } label: {
      label()
    }.confirmationDialog("Disconnect ChatGPT for all Relay devices?", isPresented: $confirming, titleVisibility: .visible) {
      Button("Disconnect ChatGPT", role: .destructive) {
        Task {
          var request = URLRequest(url: model.access.origin.appending(path: "api/credential"))
          request.httpMethod = "DELETE"
          let response = try? await model.access.data(for: request).1
          if (response as? HTTPURLResponse)?.statusCode == 200 { model.chatGPTConnected = false }
          else { failed = true }
        }
      }
    }.alert("Couldn’t confirm disconnection", isPresented: $failed) {
      Button("Check again") { Task { await model.refreshCredential() } }
    }
  }
}

private struct AuthorizationBrowser: UIViewControllerRepresentable {
  let url: URL
  func makeUIViewController(context: Context) -> SFSafariViewController {
    SFSafariViewController(url: url)
  }
  func updateUIViewController(_ controller: SFSafariViewController, context: Context) {}
}

// The direct subscription flow requires a loopback redirect. Present Safari in
// Relay so iOS keeps the listener active while the owner authorizes the account.
struct ChatGPTLogin: View {
  let model: Model
  @Environment(\.dismiss) private var dismiss
  @State private var listener: NWListener?
  @State private var authorization: URL?
  @State private var failure = false
  @State private var attempt = UUID()

  var body: some View {
    Group {
      if let authorization {
        AuthorizationBrowser(url: authorization).ignoresSafeArea()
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
        ProgressView("Connecting to ChatGPT…")
      }
    }.task(id: attempt) {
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
        connection.send(content: Data("HTTP/1.1 200 OK\r\nCache-Control: no-store\r\nConnection: close\r\nContent-Type: text/plain\r\n\r\nReturn to Relay to finish signing in.".utf8), completion: .contentProcessed { _ in connection.cancel() })
        stop()
        do {
          _ = try await post("callback", body: ["url": url])
          await model.refreshCredential()
          dismiss()
        } catch { failure = true }
      }
    }
  }
}
