import AuthenticationServices
import PhotosUI
import SwiftUI

struct Bot: Decodable, Identifiable {
  let id, name: String
  let instructions, model: String?
}

// An intent lives until the server acknowledges it, not until the editor disappears.
struct Outgoing: Codable, Identifiable {
  let id, thread: String
  let action: [String: String]
  let attachment: [String: String]?
  var pending: [String: Any] {
    var fields: [String: Any] = action
    fields["clientId"] = id
    fields["attached"] = attachment != nil
    return fields
  }
}
enum Argument: Decodable {
  case text(String)
  case flag(Bool)
  init(from decoder: Decoder) throws {
    let value = try decoder.singleValueContainer()
    if let flag = try? value.decode(Bool.self) {
      self = .flag(flag)
    } else {
      self = .text(try value.decode(String.self))
    }
  }
  var value: Any {
    switch self {
    case .flag(let b): return b
    case .text(let s): return s
    }
  }
}
struct Row: Decodable {
  struct Block: Decodable {
    let text: String
    let language: String?
  }
  let blocks: [Block]?
  let kind, title, detail, target, key, field: String
  let summary: String?
  let activity: Int?
  let selected: Bool
  let action: [String: Argument]
  let recipients: [String]
  var command: [String: Any] { action.mapValues(\.value) }
  var controlID: String { command["type"] as? String ?? kind }
  var appIcon: String {
    ["connections": "link", "memory": "bookmark", "approvals": "checkmark.shield",
     "trip": "mountain.2", "pack": "checklist", "expenses": "wallet.pass", "notes": "book"][target] ?? "square"
  }
  let editorKey: String?
  var draftKey: String { editorKey ?? (kind + ":" + key + ":" + title) }
}
struct Screen: Decodable {
  let title: String
  let inbox, rows: [Row]
  let bots: [Bot]
  let pending: Int
}
private struct SyncDecision: Decodable {
  let apply, accepted, signOut, refresh: Bool
  let target, pollMs, reconnectMs: Int
  let confirmed, missing: [String]
  var transport: [String: Any] {
    ["apply": apply, "accepted": accepted, "signOut": signOut, "refresh": refresh,
     "target": target, "pollMs": pollMs, "reconnectMs": reconnectMs]
  }
}

typealias BloodRender = @convention(c) (UnsafePointer<UInt8>?, Int, UnsafeMutablePointer<UInt8>?, Int) -> Int32

private func projection(_ data: Data, using render: BloodRender) throws -> Data {
  try data.withUnsafeBytes { bytes in
    let input = bytes.bindMemory(to: UInt8.self).baseAddress
    var buffer = [UInt8](repeating: 0, count: max(128, data.count * 2))
    while true {
      let size = Int(render(input, data.count, &buffer, buffer.count))
      guard size > 0 else { throw URLError(.cannotParseResponse) }
      if size <= buffer.count { return Data(buffer.prefix(size)) }
      buffer = [UInt8](repeating: 0, count: size)
    }
  }
}

private func project<T: Decodable>(_ data: Data, using render: BloodRender) throws -> T {
  try JSONDecoder().decode(T.self, from: projection(data, using: render))
}

func clientStep(_ domain: String, _ input: [String: Any]) throws -> [String: Any] {
  let render: BloodRender
  switch domain {
  case "messages": render = relay_messages
  case "debug": render = relay_debug
  case "navigation": render = relay_navigation
  case "forms": render = relay_forms
  case "drafts": render = relay_drafts
  case "transport": render = relay_transport
  case "accounts": render = relay_accounts
  case "media": render = relay_media
  default: throw URLError(.unsupportedURL)
  }
  let data = try projection(JSONSerialization.data(withJSONObject: input), using: render)
  guard let result = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
    throw URLError(.cannotParseResponse)
  }
  return result
}

private struct Diagnostic: Decodable {
  enum Stage: String, Decodable {
    case auth, send, retry, reassign, cancel, dispatch, claim, provider, firstDelta, progress, tool
    case approval, resume, publish, notification, mcp, sync, socket, blood
  }
  enum Outcome: String, Decodable {
    case ok, failed, partial, skipped, queued, started, recovered, replay, stale, connect, pending
    case rejected, invalidated, running, completed, uncertain, waiting, cancelled
  }
  let at: Int
  let stage: Stage
  let outcome: Outcome
  let ms: Int?
  let run: UUID?
  let attempt: UUID?

  static func id(_ value: Any?) -> UUID? {
    guard let text = value as? String, let id = UUID(uuidString: text),
      id.uuid.6 >> 4 == 4, id.uuid.8 >> 6 == 2 else { return nil }
    return id
  }
  func hint(using render: BloodRender) -> String? {
    guard let data = try? JSONSerialization.data(withJSONObject: [
      "stage": stage.rawValue, "outcome": outcome.rawValue, "apple": true,
    ]) else { return nil }
    guard let hint: String = try? project(data, using: render), !hint.isEmpty else { return nil }
    return hint
  }
}

@MainActor @Observable final class Model {
  var showingDiagnostics = false
  fileprivate var localEvents: [Diagnostic] = []
  private func record(_ stage: Diagnostic.Stage, _ start: ContinuousClock.Instant, _ success: Bool,
                      run: UUID? = nil) {
    let elapsed = start.duration(to: .now).components
    let now = Int(Date.now.timeIntervalSince1970 * 1000)
    let event = Diagnostic(at: now, stage: stage, outcome: success ? .ok : .failed,
      ms: Int(elapsed.seconds * 1000 + elapsed.attoseconds / 1_000_000_000_000_000),
      run: run, attempt: nil)
    let feed = [event] + localEvents
    guard let indices = try? clientStep("debug", ["event": "display", "recording": true,
      "apple": true, "now": now, "dates": feed.map(\.at)])["indices"] as? [Int] else { return }
    localEvents = indices.map { feed[$0] }
  }

  func request(_ path: String, method: String? = nil, command: [String: Any]? = nil) async throws -> (Data, Int?) {
    guard let url = URL(string: base + path),
      url.scheme == "https" || ["localhost", "127.0.0.1"].contains(url.host)
    else { throw URLError(.badURL) }
    var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData)
    req.httpMethod = method ?? (command == nil ? "GET" : "POST")
    if let command {
      req.setValue("application/json", forHTTPHeaderField: "Content-Type")
      req.httpBody = try JSONSerialization.data(withJSONObject: command)
    }
    #if RELAY_ACCESS
      let (data, response) = try await access.data(for: req)
    #else
      if let token = ProcessInfo.processInfo.environment["RELAY_TOKEN"] {
        req.setValue("Bearer " + token, forHTTPHeaderField: "Authorization")
      }
      let (data, response) = try await URLSession.shared.data(for: req)
    #endif
    return (data, (response as? HTTPURLResponse)?.statusCode)
  }

  fileprivate func diagnostics() async throws -> [Diagnostic] {
    struct Feed: Decodable { let events: [Diagnostic] }
    guard let path = try clientStep("debug", ["event": "refresh"])["path"] as? String else { throw URLError(.badURL) }
    let (data, code) = try await request(path)
    let plan = try clientStep("debug", ["event": "response", "status": code ?? 0, "cancelled": Task.isCancelled])
    if plan["effect"] as? String == "clear" {
      localEvents.removeAll()
      throw URLError(.userAuthenticationRequired)
    }
    guard plan["effect"] as? String == "show", let limit = plan["limit"] as? Int else { throw URLError(.badServerResponse) }
    return try JSONDecoder().decode(Feed.self, from: data).events.prefix(limit).filter { event in
      (event.ms ?? 0) >= 0
        && [event.run, event.attempt].compactMap { $0 }.allSatisfy { Diagnostic.id($0.uuidString) != nil }
    }
  }
  struct Credentials: Decodable {
    let connected, zen, anthropic: Bool
    let local, recover: Bool?
  }
  var credentials: Credentials?
  var showingAccounts = false
  #if RELAY_ACCESS
    let access: WorkspaceAccess
    var base: String { access.origin.absoluteString }
    init(access: WorkspaceAccess) {
      self.access = access
      let source = SavedDrafts.load()
      guard let plan = try? clientStep("drafts", source.input(event: "restore")),
        let saved = source.projected(plan) else { return }
      changingDrafts = true
      outbox = saved.outbox
      attachments = saved.attachments
      drafts = saved.text
      changingDrafts = false
      open(page)
    }
  #else
    let base = ProcessInfo.processInfo.environment["RELAY_URL"] ?? "http://localhost:8787"
    var connecting = false
    init() { open(page) }
  #endif
  func refreshCredential() async {
    let start = ContinuousClock.now
    var input: [String: Any] = ["event": "settings", "apple": true]
    input["previous"] = credentials?.connected
    var status: Credentials?
    if let check = try? clientStep("accounts", ["event": "credential", "action": "check"]),
      let path = check["path"] as? String, let (data, code) = try? await request(path) {
      input["status"] = code
      status = try? JSONDecoder().decode(Credentials.self, from: data)
      #if RELAY_ACCESS
        // A disconnected workspace may have revoked this device elsewhere.
        // Let the verifier reject its stale copy before showing account state.
        if code == 200, status?.recover == true || status?.connected == false, access.hasChat {
          await access.recoverChat()
          if let (updated, result) = try? await request(path) {
            input["status"] = result
            status = try? JSONDecoder().decode(Credentials.self, from: updated)
          }
        }
      #endif
    }
    input["current"] = credentials?.connected
    input["cancelled"] = Task.isCancelled
    input["present"] = status != nil
    input["connected"] = status?.connected
    guard let plan = try? clientStep("accounts", input) else { return }
    if plan["effect"] as? String == "show" {
      credentials = status
      record(.auth, start, true)
    } else if plan["effect"] as? String == "hide" {
      credentials = nil
      record(.auth, start, false)
    }
    if plan["render"] as? Bool == true { try? render() }
  }
  private var state: [String: Any] = [:]
  private(set) var busy = false
  var screen: Screen?
  var page = ProcessInfo.processInfo.environment["RELAY_PAGE"] ?? "chat"
  var thread = ""
  var connection = ""
  var tool = ""
  var drafts: [String: String] = [:] { didSet { saveDrafts() } }
  var attachments: [String: [String: String]] = [:] { didSet { saveDrafts() } }
  private(set) var outbox: [Outgoing] = []
  private(set) var sending = Set<String>()
  private var changingDrafts = false
  private func saveDrafts() {
    #if RELAY_ACCESS
      guard !changingDrafts else { return }
      _ = persist(SavedDrafts(text: drafts, attachments: attachments, outbox: outbox))
    #endif
  }
  #if RELAY_ACCESS
    private func persist(_ source: SavedDrafts, requiring receipt: String? = nil) -> Bool {
      var input = source.input(event: "save")
      input["signedOut"] = access.expired || signedOut
      input["requiring"] = receipt
      guard let plan = try? clientStep("drafts", input) else { return false }
      if plan["storage"] as? String == "remove" { SavedDrafts.clear() }
      guard plan["storage"] as? String == "write", let saved = source.projected(plan) else { return false }
      return SavedDrafts.save(saved)
    }
  #endif
  private var pendingDrafts: [[String: Any]] {
    outbox.map { item in
      var fields = item.pending
      fields["sending"] = sending.contains(item.id)
      return fields
    }
  }
  func enqueue(_ command: [String: Any], composing: Bool = false, retryID: String? = nil) {
    guard let action = command as? [String: String] else { return }
    let room = action["threadId"] ?? thread
    var intent = command
    intent["clientId"] = retryID ?? UUID().uuidString
    intent["attached"] = composing && attachments[room] != nil
    guard let plan = try? clientStep("drafts", ["event": "enqueue", "apple": true, "signedOut": signedOut,
      "intent": intent, "composing": composing, "retry": retryID != nil, "outbox": pendingDrafts]),
      let id = plan["send"] as? String, !id.isEmpty, let transfer = plan["transfer"] as? String,
      var wire = plan["command"] as? [String: Any],
      let clear = plan["clear"] as? [String] else { return }
    if plan["append"] as? Bool == true {
      var nextAttachments = attachments
      let file = transfer.isEmpty ? nil : nextAttachments.removeValue(forKey: transfer)
      let nextOutbox = outbox + [Outgoing(id: id, thread: room, action: action, attachment: file)]
      var nextDrafts = drafts
      for key in clear { nextDrafts[key] = nil }
      #if RELAY_ACCESS
        let next = SavedDrafts(text: nextDrafts, attachments: nextAttachments, outbox: nextOutbox)
        guard let failure = plan["storageFailure"] as? String else { return }
        guard persist(next, requiring: id) else {
          pollFailed = false
          notice = failure
          return
        }
        if notice == failure { notice = "" }
      #endif
      changingDrafts = true
      attachments = nextAttachments
      outbox = nextOutbox
      drafts = nextDrafts
      changingDrafts = false
    }
    guard let item = outbox.first(where: { $0.id == id }) else { return }
    wire["attachment"] = item.attachment
    sending.insert(id)
    Task {
      let accepted = await sync(wire)
      sending.remove(id)
      let result = try? clientStep("drafts", ["event": "complete", "apple": true,
        "clientId": id, "accepted": accepted, "signedOut": signedOut])
      if result?["refresh"] as? Bool == true { await sync() }
    }
  }
  func discard(_ item: Outgoing) {
    retireDrafts(["event": "discard", "clientId": item.id, "outbox": pendingDrafts])
  }
  private func settleDrafts(_ decision: SyncDecision) {
    retireDrafts(["event": "settle", "confirmed": decision.confirmed, "missing": decision.missing, "outbox": pendingDrafts])
  }
  private func retireDrafts(_ input: [String: Any]) {
    guard let plan = try? clientStep("drafts", input), let ids = plan["remove"] as? [String], !ids.isEmpty else { return }
    outbox.removeAll { ids.contains($0.id) }
    saveDrafts()
  }
  #if os(iOS)
    private let platform = "ios"
  #else
    private let platform = "mac"
    let alerts = CompletionAlerts()
  #endif
  func filtered(_ screen: Screen) -> (rooms: [Row], matches: [String: String], rows: [Row]) {
    guard !search.isEmpty || !appSearch.isEmpty else { return (screen.inbox, [:], screen.rows) }
    // Supply native collation keys alongside original spelling for snippets.
    func index(_ text: String) -> String {
      let folded = text.folding(options: .diacriticInsensitive, locale: .current)
      return folded == text ? "" : folded
    }
    let rooms: [[String: Any]] = screen.inbox.map { room in
      let draft = (drafts[room.draftKey] ?? "").precomposedStringWithCanonicalMapping
      return ["key": room.key, "title": room.title.precomposedStringWithCanonicalMapping,
              "active": room.activity != nil, "detail": room.detail.precomposedStringWithCanonicalMapping,
              "draft": draft, "draftIndex": index(draft)]
    }
    let history: [[String: Any]] = search.isEmpty ? [] : (state["messages"] as? [[String: Any]] ?? [])
    let messages = history.map { message in
      let text = (message["text"] as? String ?? "").precomposedStringWithCanonicalMapping
      let file = ((message["attachment"] as? [String: Any])?["name"] as? String ?? "").precomposedStringWithCanonicalMapping
      return ["threadId": message["threadId"] as? String ?? "", "text": text, "file": file,
              "textIndex": index(text), "fileIndex": index(file)]
    }
    guard let result = try? clientStep("navigation", [
      "event": "search", "platform": platform, "current": ["page": page],
      "query": search.precomposedStringWithCanonicalMapping, "queryIndex": index(search),
      "rooms": rooms, "messages": messages, "find": appSearch.precomposedStringWithCanonicalMapping,
      "items": screen.rows.map { row in
        let label = page == "apps" ? "\(row.title) \(row.detail)" : row.title
        return ["kind": row.kind, "title": label.precomposedStringWithCanonicalMapping]
      },
    ]), let visible = result["visible"] as? [Bool], let snippets = result["snippets"] as? [String],
      let show = result["show"] as? [Bool] else { return (screen.inbox, [:], screen.rows) }
    var matches: [String: String] = [:]
    for (room, snippet) in zip(screen.inbox, snippets) where !snippet.isEmpty { matches[room.key] = snippet }
    return (zip(screen.inbox, visible).compactMap { $1 ? $0 : nil }, matches,
            zip(screen.rows, show).compactMap { $1 ? $0 : nil })
  }
  var notice = ""
  var search = ""
  var appSearch = ""
  // Marks a notice from background polling, which the next successful poll clears.
  private var pollFailed = false
  @ObservationIgnored private var trail: [[String: String]] = []
  private(set) var section = ""
  func open(_ route: String, _ id: String = "") {
    navigate(["event": "open", "target": route, "key": id])
  }
  func navigate(_ action: [String: Any]) {
    do {
      var input = action
      input["platform"] = platform
      input["thread"] = thread
      input["trail"] = trail
      input["current"] = ["page": page, "connection": connection, "tool": tool]
      let result = try clientStep("navigation", input)
      guard result["changed"] as? Bool == true, let route = result["route"] as? [String: String],
        let page = route["page"], let connection = route["connection"], let tool = route["tool"],
        let thread = result["thread"] as? String, let section = result["section"] as? String,
        let trail = result["trail"] as? [[String: String]] else { return }
      if result["clearNotice"] as? Bool == true { notice = "" }
      if result["clearSearch"] as? Bool == true { search = "" }
      if result["clearFind"] as? Bool == true { appSearch = "" }
      self.page = page
      self.connection = connection
      self.tool = tool
      self.thread = thread
      self.section = section
      self.trail = trail
      try render()
    } catch { notice = error.localizedDescription }
  }
  private func feedback(_ plan: [String: Any]) {
    guard let feedback = plan["feedback"] as? String, !feedback.isEmpty else { return }
    if feedback != "recover" { notice = plan["notice"] as? String ?? "" }
    pollFailed = feedback == "poll"
  }
  #if os(macOS) && RELAY_PREVIEW && !RELAY_ACCESS
    var preview: PreviewImage?
    var diagnosticHint: BloodRender { preview?.hint ?? relay_diagnostic_hint }
  #else
    var diagnosticHint: BloodRender { relay_diagnostic_hint }
  #endif
  func render(run: UUID? = nil) throws {
    guard !state.isEmpty else { return }
    let start = ContinuousClock.now
    var rendered = false
    defer { record(.blood, start, rendered, run: run) }
    let data = try JSONSerialization.data(withJSONObject: [
      "state": state, "page": page, "thread": thread, "connection": connection, "tool": tool,
      "chatGPTConnected": credentials?.connected == true,
    ])
    #if os(macOS) && RELAY_PREVIEW && !RELAY_ACCESS
      let relay_view = preview?.view ?? relay_view
    #endif
    screen = try project(data, using: relay_view)
    thread = screen?.inbox.first(where: { $0.selected })?.key ?? ""
    rendered = true
  }

  private var signedOut = false
  private var target = -1
  private var connected = false
  private var pollDelay: Task<Void, Never>?

  private func decide(status: Int = 0, command: Bool = false, client: String? = nil,
                      next: [String: Any]? = nil, event: Int = -1, pollOK: Bool = false) throws -> SyncDecision {
    var input: [String: Any] = [
      "current": state["revision"] as? Int ?? -1, "target": target, "event": event,
      "status": status, "command": command, "chat": client != nil, "pollOK": pollOK,
      "connected": connected, "signedOut": signedOut,
    ]
    input["clientId"] = client
    input["state"] = next
    if next != nil || client != nil {
      input["outbox"] = outbox.map { item -> [String: Any] in
        ["type": item.action["type"] ?? "", "clientId": item.id,
          "threadId": item.action["threadId"] ?? "", "runId": item.action["runId"] ?? "",
          "sending": sending.contains(item.id)]
      }
    }
    return try project(JSONSerialization.data(withJSONObject: input), using: relay_sync)
  }

  private func runID(for command: [String: Any]?, in snapshot: [String: Any]) -> UUID? {
    if let id = Diagnostic.id(command?["runId"]) { return id }
    var input: [String: Any] = ["event": "correlate"]
    input["after"] = snapshot["runs"]
    if let client = command?["clientId"] {
      input["clientId"] = client
      input["messages"] = snapshot["messages"]
    } else if let before = state["runs"] { input["before"] = before }
    else { return nil }
    return Diagnostic.id(try? clientStep("debug", input)["run"])
  }

  @discardableResult func sync(_ command: [String: Any]? = nil, mcp: Bool = false,
                               authorize: ((URL) -> Void)? = nil) async -> Bool {
    let type = command?["type"] as? String ?? ""
    let current = state["revision"] as? Int ?? -1
    guard let begin = try? clientStep("transport", ["event": "begin", "apple": true, "signedOut": signedOut,
      "current": current, "busy": busy, "command": command != nil, "op": type, "mcp": mcp,
      "client": command?["clientId"] != nil]), begin["effect"] as? String == "request",
      let path = begin["path"] as? String, let chat = begin["chat"] as? Bool,
      let exclusive = begin["exclusive"] as? Bool else { return false }
    let client = chat ? command?["clientId"] as? String : nil
    if exclusive { busy = true }
    defer { if exclusive { busy = false } }
    let start = ContinuousClock.now
    var success: Bool? = false
    var run = chat ? Diagnostic.id(command?["runId"]) : nil
    defer {
      if let success, !Task.isCancelled {
        if chat && run == nil { run = runID(for: command, in: state) }
        record(chat ? (type == "run.retry" ? .retry : .send) : .sync, start, success, run: run)
      }
    }
    func finish(_ plan: [String: Any]) -> Bool {
      feedback(plan)
      if plan["effect"] as? String == "signOut" {
        signedOut = true
        pollDelay?.cancel()
        state = [:]
        screen = nil
        notice = plan["notice"] as? String ?? ""
        pollFailed = false
        record(.auth, start, false, run: run)
      }
      success = plan["effect"] as? String == "accept"
      return success == true
    }
    do {
      #if RELAY_ACCESS
        if begin["checkCredential"] as? Bool == true, access.hasChat { await refreshCredential() }
      #endif
      let (data, code) = try await request(path, command: command)
      var decision = try decide(status: code ?? 0, command: command != nil, client: client)
      struct Authorization: Decodable { let authorizeUrl: URL }
      let url = authorize == nil ? nil : (try? JSONDecoder().decode(Authorization.self, from: data).authorizeUrl)
      func response(body: Bool = false, message: String = "") throws -> [String: Any] {
        try clientStep("transport", ["event": "response", "apple": true, "signedOut": signedOut,
          "command": command != nil, "op": type, "mcp": mcp, "chat": chat, "current": current,
          "redirect": authorize != nil, "protocol": (url?.scheme ?? "") + ":", "hasHost": url?.host?.isEmpty == false,
          "status": code ?? 0, "plan": decision.transport, "body": body,
          "pollFailed": pollFailed, "hasNotice": !notice.isEmpty, "cancelled": Task.isCancelled,
          "message": message])
      }
      var plan = try response(message: URLError(decision.signOut ? .userAuthenticationRequired : .badServerResponse).localizedDescription)
      var next: [String: Any]?
      switch plan["effect"] as? String {
      case "snapshot":
        next = try JSONSerialization.jsonObject(with: data) as? [String: Any]
        decision = try decide(status: code ?? 0, command: command != nil, client: client, next: next)
        plan = try response(body: true, message: next == nil ? "" : URLError(.badServerResponse).localizedDescription)
      case "decode":
        let message = (try? JSONDecoder().decode([String: String].self, from: data))?["error"]
        plan = try response(body: true, message: message ?? "")
      case "redirect":
        feedback(plan)
        guard let url, let authorize else { return false }
        authorize(url)
        success = true
        return true
      case "refresh":
        feedback(plan)
        navigate(["event": "completed", "target": type])
        await sync()
        success = true
        return true
      default: break
      }
      if plan["effect"] as? String == "apply", let next {
        run = chat || command == nil ? runID(for: command, in: next) : nil
        let previous = state
        state = next
        do { try render(run: run) } catch { state = previous; throw error }
        #if os(macOS)
          alerts.deliver(before: previous["runs"], after: next["runs"])
        #endif
      } else if plan["effect"] as? String != "accept" {
        return finish(plan)
      }
      settleDrafts(decision)
      feedback(plan)
      success = plan["unchanged"] as? Bool == true ? nil : true
      return true
    } catch {
      // A revision can confirm delivery before the corresponding POST times out.
      #if RELAY_ACCESS
        let auth = access.expired
      #else
        let auth = (error as? URLError)?.code == .userAuthenticationRequired
      #endif
      guard let decision = try? decide(status: auth ? 401 : 0, command: command != nil, client: client),
        let plan = try? clientStep("transport", ["event": "failure", "apple": true, "signedOut": signedOut,
          "command": command != nil, "chat": chat, "plan": decision.transport, "message": error.localizedDescription,
          "pollFailed": pollFailed, "hasNotice": !notice.isEmpty, "cancelled": Task.isCancelled]) else { return false }
      return finish(plan)
    }
  }

  // Keep a low-frequency safety poll even if a suspended socket never reports a close.
  func poll() async {
    while !Task.isCancelled {
      let ok = await sync()
      guard let decision = try? decide(pollOK: ok),
        let plan = try? clientStep("transport", ["event": "poll", "ok": ok, "plan": decision.transport]),
        plan["effect"] as? String == "schedule", let ms = plan["ms"] as? Int else { return }
      let delay = Task<Void, Never> { try? await Task.sleep(for: .milliseconds(ms)) }
      pollDelay = delay
      await withTaskCancellationHandler { await delay.value } onCancel: { delay.cancel() }
      pollDelay = nil
    }
  }

  func listen() async {
    struct Event: Decodable { let revision: Int }
    while !Task.isCancelled {
      guard var parts = URLComponents(string: base),
        let start = try? clientStep("transport", ["event": "subscribe", "apple": true, "signedOut": signedOut,
          "protocol": (parts.scheme ?? "") + ":", "hostname": parts.host ?? ""]),
        start["effect"] as? String == "connect", let path = start["path"] as? String else { return }
      parts.scheme = start["route"] as? String
      parts.path += path
      guard let url = parts.url else { return }
      #if RELAY_ACCESS
        guard let socket = access.socket(for: url) else { return }
      #else
        var request = URLRequest(url: url)
        if let token = ProcessInfo.processInfo.environment["RELAY_TOKEN"] {
          request.setValue("Bearer " + token, forHTTPHeaderField: "Authorization")
        }
        let socket = URLSession.shared.webSocketTask(with: request)
      #endif
      socket.resume()
      await withTaskCancellationHandler {
        while !Task.isCancelled, let message = try? await socket.receive() {
          let data: Data
          switch message {
          case .string(let json): data = Data(json.utf8)
          case .data(let bytes): data = bytes
          @unknown default: continue
          }
          guard let event = try? JSONDecoder().decode(Event.self, from: data),
            let decision = try? decide(event: event.revision),
            let plan = try? clientStep("transport", ["event": "hint", "revision": event.revision, "plan": decision.transport]),
            plan["effect"] as? String == "hint", let revision = plan["target"] as? Int else { break }
          connected = true
          target = revision
          if plan["wake"] as? Bool == true { pollDelay?.cancel() }
        }
      } onCancel: { socket.cancel(with: .goingAway, reason: nil) }
      socket.cancel(with: .goingAway, reason: nil)
      connected = false
      guard let decision = try? decide(),
        let plan = try? clientStep("transport", ["event": "close", "plan": decision.transport, "cancelled": Task.isCancelled]),
        plan["effect"] as? String == "schedule", let ms = plan["ms"] as? Int else { return }
      if plan["wake"] as? Bool == true { pollDelay?.cancel() }
      try? await Task.sleep(for: .milliseconds(ms))
    }
  }
}

struct Avatar: View {
  let name: String
  var body: some View {
    Canvas { ctx, _ in
      let seed = name.utf8.reduce(0) { $0 &* 31 &+ Int($1) }
      for y in 1...10 {
        for x in 1...5 {
          if (y < 3 || y > 9 || x < 3) && ((seed >> (y * x % 24)) & 1 == 0) { continue }
          if (y == 5 && x == 4) || (y == 8 && x == 5) { continue }
          for i in [x, 11 - x] {
            ctx.fill(Path(CGRect(x: i * 3, y: y * 3, width: 3, height: 3)), with: .color(.white))
          }
        }
      }
    }.frame(width: 36, height: 36).accessibilityHidden(true)
  }
}

enum Provider: String, CaseIterable {
  case chatGPT = "ChatGPT", zen = "OpenCode Zen", anthropic = "Claude"

  var prefix: String {
    switch self {
    case .chatGPT: ""
    case .zen: "zen:"
    case .anthropic: "anthropic:"
    }
  }

  var billing: String {
    switch self {
    case .chatGPT: "Uses your ChatGPT subscription."
    case .zen: "OpenCode Zen bills API usage separately from ChatGPT."
    case .anthropic: "Anthropic bills API usage separately from Claude subscriptions."
    }
  }
}

private extension Model {
  func submitForm(_ fields: [String: Any]) -> (effect: String, command: [String: Any])? {
    var input = fields
    input["event"] = "submit"
    do {
      let result = try clientStep("forms", input)
      if let message = result["notice"] as? String, !message.isEmpty { notice = message }
      guard let command = result["command"] as? [String: Any], let effect = result["effect"] as? String else { return nil }
      return (effect, command)
    } catch {
      notice = error.localizedDescription
      return nil
    }
  }

  func formReady(_ fields: [String: Any]) -> Bool {
    var input = fields
    input["event"] = "ready"
    return (try? clientStep("forms", input)["ready"] as? Bool) == true
  }
}

struct BotModel {
  var provider: Provider
  var id: String

  init() {
    provider = .chatGPT
    id = ""
  }

  init(_ value: String) {
    let fields = try? clientStep("forms", ["event": "model", "model": value])
    provider = Provider.allCases.first { $0.prefix == fields?["provider"] as? String } ?? .chatGPT
    id = fields?["model"] as? String ?? value
  }
}

private struct ModelFields: View {
  let model: Model
  @Binding var selection: BotModel
  @State private var choosing = false
  @State private var query = ""
  @State private var listing: String? = ""

  private struct Catalog: Decodable {
    struct Choice: Decodable, Identifiable { let id, title: String }
    let title, notice, modelsPath, source: String
    let resolveTitle: Bool?
    let submitID, follow: String?
    let choices: [Choice]?
  }

  private var catalog: Catalog? {
    let request: [String: Any] = ["event": "model", "provider": selection.provider.prefix, "model": selection.id,
      "query": query, "listing": listing ?? "", "loading": listing == nil]
    return try? project(JSONSerialization.data(withJSONObject: request), using: relay_forms)
  }

  private func choose(_ id: String) {
    selection.id = id
    choosing = false
  }

  private func choice(_ id: String, _ title: String, detail: String? = nil) -> some View {
    Button { choose(id) } label: {
      HStack {
        Text(title)
        Spacer()
        if let detail { Text(detail).foregroundStyle(.secondary) }
        if id == selection.id { Image(systemName: "checkmark").foregroundStyle(.tint) }
      }.contentShape(Rectangle())
    }.buttonStyle(.plain).accessibilityAddTraits(id == selection.id ? .isSelected : [])
  }

  var body: some View {
    let models = catalog
    Picker("Provider", selection: $selection.provider) {
      ForEach(Provider.allCases, id: \.self) { Text($0.rawValue).tag($0) }
    }.onChange(of: selection.provider) { selection.id = ""; listing = "" }
    Button { query = ""; listing = nil; choosing = true } label: {
      HStack {
        Text("Model")
        Spacer()
        Text(models?.title ?? selection.id).foregroundStyle(.secondary).multilineTextAlignment(.trailing)
        Image(systemName: "chevron.right").font(.caption.bold()).foregroundStyle(.tertiary)
      }.contentShape(Rectangle())
    }.buttonStyle(.plain).task(id: choosing) {
      guard let models, choosing || models.resolveTitle == true else { return }
      let provider = selection.provider
      if provider == .chatGPT { await model.refreshCredential() }
      guard !Task.isCancelled, provider == selection.provider else { return }
      let reply = try? await model.request(models.modelsPath)
      guard !Task.isCancelled, provider == selection.provider else { return }
      if let (data, status) = reply, status == 200 { listing = String(decoding: data, as: UTF8.self) }
      else { listing = "" }
    }.sheet(isPresented: $choosing) {
      NavigationStack {
        List {
          if let follow = models?.follow { Section { choice("", "Follow default", detail: follow) } }
          Section(models?.source ?? "") {
            ForEach(models?.choices ?? []) { item in choice(item.id, item.title) }
            if let notice = models?.notice, !notice.isEmpty { Text(notice).foregroundStyle(.secondary) }
          }
          Text(selection.provider.billing).font(.footnote).foregroundStyle(.secondary)
        }.navigationTitle(selection.provider.rawValue)
          .searchable(text: $query, prompt: "Search or enter ID")
          .onSubmit(of: .search) {
            if let id = catalog?.submitID { choose(id) }
          }
          .autocorrectionDisabled()
          #if os(iOS)
            .textInputAutocapitalization(.never)
          #endif
          .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Cancel") { choosing = false } } }
      }
      #if os(macOS)
        .frame(minWidth: 480, minHeight: 320)
      #endif
    }
    Text(selection.provider.billing).font(.footnote).foregroundStyle(.secondary)
  }
}

struct Editor: View {
  let model: Model
  let row: Row
  @State private var selection = BotModel()
  private var creatingBot: Bool { row.command["type"] as? String == "bot.create" }
  @State var amount = ""
  private var recipient: Binding<String> {
    let key = "recipient:" + row.key
    func select(_ id: String) -> String? {
      try? clientStep("forms", ["event": "select", "recipients": row.recipients, "recipient": id])["recipient"] as? String
    }
    return Binding(get: { select(model.drafts[key] ?? "") ?? "" }, set: { model.drafts[key] = select($0) })
  }
  @State var members = [String]()
  @State var sending = false
  @State private var photo: PhotosPickerItem?
  @State private var file: URL?
  @State private var voice = Dictation()
  private var extras: some View {
    ChatExtras(model: model, thread: row.key, photo: $photo, file: $file, voice: voice)
  }
  @State private var intent = [String: Any]()
  @FocusState var focused: Bool
  private var text: Binding<String> {
    Binding(
      get: { model.drafts[row.draftKey] ?? row.detail }, set: { model.drafts[row.draftKey] = $0 })
  }
  private var bots: [String] { model.screen?.bots.map(\.id) ?? [] }
  private func toggle(_ id: String) {
    if let result = try? clientStep("forms", ["event": "select", "bots": bots, "members": members, "toggle": id]),
       let ids = result["members"] as? [String] { members = ids }
  }
  private var fields: [String: Any] {
    ["text": text.wrappedValue, "amount": amount, "members": members,
     "provider": selection.provider.prefix, "model": selection.id]
  }
  private var input: [String: Any] {
    var input = fields
    input["kind"] = row.kind
    input["action"] = row.command
    input["detail"] = row.detail
    input["busy"] = sending || voice.active || photo != nil || file != nil
    input["attachment"] = model.attachments[row.key] != nil
    input["recipients"] = row.recipients
    input["recipient"] = model.drafts["recipient:" + row.key]
    if row.kind == "group" { input["bots"] = bots }
    return input
  }
  private var ready: Bool { model.formReady(input) }
  private func submit() {
    var request = input
    request["previous"] = intent
    request["clientId"] = UUID().uuidString
    guard let (effect, cmd) = model.submitForm(request) else { return }
    if effect == "send" {
      model.enqueue(cmd, composing: true)
      return
    }
    if cmd["clientId"] != nil { intent = cmd }
    let known = model.page == "new" ? model.screen?.inbox.map(\.key) ?? [] : []
    let submitted = fields
    sending = true
    Task {
      let sent = await model.sync(cmd, mcp: effect == "mcp")
      sending = false
      var completion: [String: Any] = ["event": "complete", "kind": row.kind, "action": row.command,
        "accepted": sent, "submitted": submitted, "current": fields]
      completion["clientId"] = cmd["clientId"]
      completion["currentId"] = intent["clientId"]
      if model.page == "new" {
        completion["page"] = model.page
        completion["known"] = known
        completion["rooms"] = model.screen?.inbox.map(\.key) ?? []
      }
      guard let done = try? clientStep("forms", completion) else { return }
      if done["retire"] as? Bool == true { intent = [:] }
      if done["clear"] as? Bool == true {
        model.drafts[row.draftKey] = nil
        amount = ""
        members = []
        selection = BotModel()
      }
      if let room = done["open"] as? String, !room.isEmpty { model.open("chat", room) }
    }
  }
  var body: some View {
    #if os(iOS)
      phone
    #else
      desktop
    #endif
  }
  #if os(iOS)
    private func botName(_ id: String) -> String {
      model.screen?.bots.first { $0.id == id }?.name ?? id
    }
    private var phone: some View {
      VStack(alignment: .leading, spacing: 10) {
        if row.kind == "group" {
          Text("New group").font(.headline).padding(.top, 16)
          ForEach(model.screen?.bots ?? []) { bot in
            let on = members.contains(bot.id)
            Button {
              toggle(bot.id)
            } label: {
              HStack(spacing: 12) {
                Portrait(name: bot.name, size: 40)
                Text(bot.name)
                Spacer()
                Image(systemName: on ? "checkmark.circle.fill" : "circle").font(.title3)
                  .foregroundStyle(.white.opacity(on ? 1 : 0.35))
              }.frame(minHeight: 48).contentShape(Rectangle())
            }.accessibilityAddTraits(on ? .isSelected : [])
          }
        } else if creatingBot {
          Text("New bot").font(.headline)
          ModelFields(model: model, selection: $selection).disabled(sending)
        }
        if row.recipients.count > 1 {
          Menu {
            Picker("Reply from", selection: recipient) {
              ForEach(row.recipients, id: \.self) { Text(botName($0)).tag($0) }
            }
          } label: {
            HStack(spacing: 5) {
              Text("Reply from").foregroundStyle(.secondary)
              Text(botName(recipient.wrappedValue)).fontWeight(.semibold)
              Image(systemName: "chevron.up.chevron.down").font(.caption2).foregroundStyle(.secondary)
            }.font(.footnote).padding(.horizontal, 14).frame(minHeight: 34).floating(Capsule())
              .frame(minHeight: 44).contentShape(Rectangle())
          }
        }
        if row.kind == "call" || row.kind == "editor" {
          VStack(alignment: .trailing, spacing: 8) {
            TextEditor(text: text).focused($focused).scrollContentBackground(.hidden)
              .font(row.kind == "call" ? .callout.monospaced() : .body)
              .frame(minHeight: row.kind == "call" ? 88 : 260)
              .autocorrectionDisabled(row.kind == "call")
              .textInputAutocapitalization(row.kind == "call" ? .never : .sentences)
              .accessibilityLabel(row.kind == "call" ? "JSON arguments · " + row.title : row.title)
            HStack(spacing: 10) {
              if focused {
                Button("Done") { focused = false }.padding(.horizontal, 14).frame(minHeight: 44)
              }
              Button(action: submit) {
                Text(row.kind == "call" ? row.title : "Save").fontWeight(.semibold)
                  .padding(.horizontal, 18).frame(minHeight: 44).foregroundStyle(.black)
                  .background(.white.opacity(ready ? 1 : 0.35), in: Capsule())
              }.disabled(!ready).accessibilityIdentifier(row.controlID)
            }
          }.padding(12).background(
            .white.opacity(0.07), in: RoundedRectangle(cornerRadius: 22, style: .continuous))
        } else {
          HStack(alignment: .bottom, spacing: 6) {
            if row.kind == "compose" { extras }
            TextField(row.title, text: text, prompt: Text(row.title).foregroundColor(.white.opacity(0.62)),
                      axis: row.kind == "compose" ? .vertical : .horizontal)
              .lineLimit(row.kind == "compose" ? 1...6 : 1...1).focused($focused)
              .submitLabel(.done).onSubmit { if ready { submit() } }
              .frame(minHeight: 44)
            if row.kind == "cost" {
              TextField("Amount", text: $amount).keyboardType(.numbersAndPunctuation)
                .multilineTextAlignment(.trailing).submitLabel(.done)
                .onSubmit { if ready { submit() } }
                .frame(width: 84).frame(minHeight: 44)
            }
            Button(action: submit) {
              Group {
                if sending {
                  ProgressView().tint(.black)
                } else {
                  Image(systemName: row.kind == "compose" ? "arrow.up" : "plus")
                    .font(.system(size: 17, weight: .bold))
                }
              }.foregroundStyle(.black).frame(width: 36, height: 36)
                .background(.white.opacity(ready || sending ? 1 : 0.3), in: Circle())
                .frame(width: 44, height: 44).contentShape(Circle())
            }.disabled(!ready).accessibilityLabel(row.kind == "compose" ? "Send" : "Add")
              .accessibilityIdentifier(row.controlID)
          }.padding(.leading, 18).padding([.vertical, .trailing], 4)
            .floating(RoundedRectangle(cornerRadius: 26, style: .continuous))
        }
      }
    }
  #else
  private var desktop: some View {
    VStack(alignment: .leading) {
      if creatingBot { ModelFields(model: model, selection: $selection).disabled(sending) }
      if row.kind == "group" {
        ForEach(model.screen?.bots ?? []) { bot in
          Toggle(
            bot.name,
            isOn: Binding(
              get: { members.contains(bot.id) },
              set: { _ in toggle(bot.id) }))
        }
      }
      if row.recipients.count > 1 {
        Picker("Reply from", selection: recipient) {
          ForEach(row.recipients, id: \.self) { id in
            Text(model.screen?.bots.first { $0.id == id }?.name ?? id).tag(id)
          }
        }
      }
      HStack {
        if row.kind == "compose" { extras }
        if row.kind == "call" {
          TextEditor(text: text).font(.body.monospaced()).frame(height: 72)
            .accessibilityLabel("JSON arguments · " + row.title)
        } else if row.kind == "editor" {
          TextEditor(text: text).frame(minHeight: 220).accessibilityLabel(row.title)
        } else {
          TextField(row.title, text: text, axis: .vertical).lineLimit(1...6).textFieldStyle(.plain)
        }
        if row.kind == "cost" { TextField("Amount", text: $amount).frame(width: 80) }
        Button(
          row.kind == "call" ? row.title : row.kind == "compose" ? "Send" : row.kind == "editor" ? "Save" : "Add",
          action: submit
        ).padding(.horizontal, 12).padding(.vertical, 6).foregroundStyle(.black)
          .background(.white, in: RoundedRectangle(cornerRadius: 8))
          .opacity(ready ? 1 : 0.55)
          .disabled(!ready).accessibilityIdentifier(row.controlID)
      }
    }.padding(12).background(.white.opacity(0.07), in: RoundedRectangle(cornerRadius: 12))
  }
  #endif
}

private struct MessageText: View {
  let model: Model
  let text: String
  var blocks: [Row.Block]? = nil
  var mine = false

  private func messageValue(_ event: String) -> String? {
    try? clientStep("messages", ["event": event, "text": text,
      "draft": model.drafts["compose:" + model.thread] ?? ""])["value"] as? String
  }

  private func insert(_ event: String) {
    if let value = messageValue(event) { model.drafts["compose:" + model.thread] = value }
  }

  @ViewBuilder private var formatted: some View {
    if mine {
      Text(verbatim: text).padding(.horizontal, 16).padding(.vertical, 11)
        .background(.white.opacity(0.14), in: RoundedRectangle(cornerRadius: 21))
    } else {
      let parts = blocks ?? [Row.Block(text: text, language: nil)]
      VStack(alignment: .leading, spacing: 4) {
        ForEach(parts.indices, id: \.self) { index in
          let part = parts[index]
          if let language = part.language {
            VStack(alignment: .leading, spacing: 6) {
              if !language.isEmpty { Text(verbatim: language).font(.caption).foregroundStyle(.secondary) }
              ScrollView(.horizontal) {
                Text(verbatim: part.text).font(.footnote.monospaced()).fixedSize()
              }
            }.padding(10).background(.white.opacity(0.07), in: RoundedRectangle(cornerRadius: 10))
          } else if !part.text.isEmpty {
            let parsed = try? AttributedString(markdown: part.text,
              options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace))
            Text(parsed ?? AttributedString(part.text)).lineSpacing(3)
          }
        }
      }
    }
  }

  private var actions: some View {
    Group {
      Button("Copy", systemImage: "doc.on.doc") {
        guard let text = messageValue("copy") else { return }
        #if os(iOS)
          UIPasteboard.general.string = text
          let copied = true
        #else
          NSPasteboard.general.clearContents()
          let copied = NSPasteboard.general.setString(text, forType: .string)
        #endif
        guard let feedback = try? clientStep("messages", ["event": "clipboard", "ok": copied]),
          let label = feedback["value"] as? String else { return }
        if feedback["effect"] as? String == "notice" { model.notice = label }
        else if model.notice.isEmpty, let delay = feedback["delay"] as? Int {
          model.notice = label
          Task {
            try? await Task.sleep(for: .milliseconds(delay))
            if model.notice == label { model.notice = "" }
          }
        }
      }
      if let value = messageValue("share") { ShareLink(item: value) }
      Button("Quote", systemImage: "text.quote") { insert("quote") }
      Button("Edit as new", systemImage: "pencil") { insert("edit") }
    }
  }

  var body: some View {
    VStack(alignment: mine ? .trailing : .leading, spacing: 3) {
      formatted.textSelection(.enabled).contextMenu { actions }
      #if os(macOS)
        // Selectable text can consume the context click before SwiftUI sees it.
        Menu { actions } label: { Label("Message actions", systemImage: "ellipsis") }
          .labelStyle(.iconOnly).menuStyle(.borderlessButton).menuIndicator(.hidden)
          .fixedSize().foregroundStyle(.secondary).help("Message actions")
      #endif
    }
    .padding(.leading, mine ? 42 : 0)
    .frame(maxWidth: .infinity, alignment: mine ? .trailing : .leading)
  }
}

private struct Outbox: View {
  let model: Model
  var body: some View {
    ForEach(model.outbox.filter { $0.thread == model.thread }) { item in
      VStack(alignment: .trailing, spacing: 4) {
        if let text = item.action["text"], !text.isEmpty { MessageText(model: model, text: text, mine: true).font(.body) }
        if let name = item.attachment?["name"] { Label(name, systemImage: "paperclip") }
        if model.sending.contains(item.id) {
          Text(item.action["runId"] == nil ? "Sending…" : "Retrying reply…").foregroundStyle(.secondary)
        } else {
          HStack(spacing: 16) {
            Text("Not confirmed").foregroundStyle(.secondary)
            Button("Retry") { model.enqueue(item.action, retryID: item.id) }.fontWeight(.semibold)
            Button("Discard", role: .destructive) { model.discard(item) }
          }.frame(minHeight: 44)
        }
      }.font(.footnote).frame(maxWidth: .infinity, alignment: .trailing)
    }
  }
}

private struct MCPSetup: View {
  let model: Model
  let row: Row
  @Environment(\.webAuthenticationSession) private var session
  @State private var name = ""
  @State private var transport = "http"
  @State private var server = ""
  @State private var endpoint = ""
  @State private var auth = "none"
  @State private var credential = ""
  @State private var connecting = false
  private var address: String { endpoint.trimmingCharacters(in: .whitespacesAndNewlines) }

  private func setup(headers: [String: Any]? = nil) -> [String: Any] {
    (try? clientStep("accounts", ["event": "setup", "apple": true, "transport": transport, "auth": auth,
      "present": !credential.isEmpty, "object": headers != nil,
      "textValues": headers?.values.allSatisfy { $0 is String } == true])) ?? [:]
  }

  var body: some View {
    let plan = setup()
    let local = plan["local"] as? Bool == true
    let url = URL(string: address, encodingInvalidCharacters: false)
    VStack(alignment: .leading, spacing: 12) {
      Text(row.title).font(.headline)
      Text("Name").font(.subheadline).accessibilityHidden(true)
      TextField("Name", text: $name, prompt: Text("My workspace"))
      if !row.recipients.isEmpty {
        LabeledContent("Transport") {
          Picker("Transport", selection: $transport) {
            Text("HTTP").tag("http")
            Text("Local process (stdio)").tag("stdio")
          }.labelsHidden()
        }
      }
      if local {
        LabeledContent("Local server") {
          Picker("Local server", selection: $server) {
            ForEach(row.recipients, id: \.self) { Text($0).tag($0) }
          }.labelsHidden()
        }
      } else {
        Text("Server URL").font(.subheadline).accessibilityHidden(true)
        TextField("Server URL", text: $endpoint, prompt: Text(verbatim: "https://example.com/mcp"))
          .accessibilityIdentifier("mcp.endpoint")
          .autocorrectionDisabled()
          #if os(iOS)
            .keyboardType(.URL).textInputAutocapitalization(.never)
          #endif
        LabeledContent("Authentication") {
          Picker("Authentication", selection: $auth) {
            Text("None").tag("none")
            Text("OAuth").tag("oauth")
            Text("Bearer token").tag("bearer")
            Text("Custom headers").tag("headers")
          }.labelsHidden().accessibilityIdentifier("mcp.authentication")
        }
        if let label = plan["label"] as? String, !label.isEmpty {
          Text(label).font(.subheadline).accessibilityHidden(true)
          SecureField(label, text: $credential).autocorrectionDisabled()
            #if os(iOS)
              .textInputAutocapitalization(.never)
            #endif
        }
      }
      Button(connecting ? "Connecting…" : "Connect and discover tools") { Task { await connect() } }
        .accessibilityIdentifier("mcp.setup")
        .buttonStyle(.borderedProminent)
        .disabled(model.busy || name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
          || (local ? !row.recipients.contains(server) : url?.scheme != "https" || url?.host?.isEmpty != false)
          || (plan["required"] as? Bool == true && credential.isEmpty))
    }.textFieldStyle(.roundedBorder).pickerStyle(.menu).disabled(connecting)
      .onChange(of: row.recipients, initial: true) {
        if !row.recipients.contains(server) { server = row.recipients.first ?? "" }
        if row.recipients.isEmpty { transport = "http" }
      }
      .onChange(of: transport) { credential = "" }
      .onChange(of: auth) { credential = "" }
  }

  private func connect() async {
    guard !connecting, !model.busy else { return }
    let headers = auth == "headers" ? try? JSONSerialization.jsonObject(with: Data(credential.utf8)) as? [String: Any] : nil
    let plan = setup(headers: headers)
    guard plan["effect"] as? String == "connect", let type = plan["target"] as? String else {
      model.notice = plan["message"] as? String ?? "Check your server settings."
      return
    }
    var target: [String: Any] = ["type": type]
    let local = plan["local"] as? Bool == true
    if local {
      target["server"] = server
    } else {
      var method: [String: Any] = ["type": auth]
      if let field = plan["field"] as? String, !field.isEmpty {
        if let headers { method[field] = headers } else { method[field] = credential }
      }
      target["url"] = address
      target["auth"] = method
    }
    credential = ""
    connecting = true
    defer { connecting = false }
    var command: [String: Any] = ["type": "connect", "target": target,
      "name": name.trimmingCharacters(in: .whitespacesAndNewlines)]
    if plan["native"] as? Bool == true {
      command["native"] = true
      var authorization: URL?
      guard await model.sync(command, mcp: true, authorize: { authorization = $0 }),
        let authorization, !Task.isCancelled else { return }
      do {
        let callback = try await session.authenticate(using: authorization, callback: .customScheme("relay"),
          additionalHeaderFields: [:])
        guard callback.absoluteString == "relay://mcp-callback" else {
          model.notice = "Couldn’t connect the server. Try signing in again."
          return
        }
      } catch let error as ASWebAuthenticationSessionError where error.code == .canceledLogin {
        model.notice = "Sign-in canceled."
        return
      } catch {
        model.notice = "Couldn’t finish sign-in. Try again."
        return
      }
      guard !Task.isCancelled else { return }
      await model.sync()
    } else if !(await model.sync(command, mcp: true)) { return }
    name = ""
    endpoint = ""
    transport = "http"
    auth = "none"
    server = row.recipients.first ?? ""
  }
}

struct Widget: View {
  let model: Model
  let row: Row
  var preview: String? = nil
  @State private var disconnect = false
  private func submitAction(mode: String = "", confirmed: Bool = false) {
    guard let (effect, command) = model.submitForm(["kind": row.kind, "action": row.command,
      "selected": row.selected, "mode": mode, "confirmed": confirmed]) else { return }
    switch effect {
    case "confirm": disconnect = true
    case "send": model.enqueue(command)
    case "request", "mcp": Task { await model.sync(command, mcp: effect == "mcp") }
    default: break
    }
  }
  #if os(macOS)
    private static let coast = Bundle.main.url(forResource: "coast", withExtension: "png")
      .flatMap(NSImage.init(contentsOf:)).map(Image.init(nsImage:))
  #elseif RELAY_ACCESS
    fileprivate static let coast: Image? = Image("coast")
  #else
    fileprivate static let coast = Bundle.main.path(forResource: "coast", ofType: "png")
      .flatMap(UIImage.init(contentsOfFile:)).map(Image.init(uiImage:))
  #endif
  var body: some View {
    if row.kind == "connectChatGPT" {
      Button(row.title) { model.connectChatGPT() }
    } else if row.kind == "call" {
      #if os(macOS)
      Editor(model: model, row: row).id(row.draftKey)
      #else
      DisclosureGroup(row.title) {
        Editor(model: model, row: row).id(row.draftKey)
      }.font(.subheadline)
      #endif
    } else if !row.field.isEmpty {
      Editor(model: model, row: row).id(row.draftKey)
    } else if row.kind == "setup" {
      MCPSetup(model: model, row: row)
    } else if row.kind == "grant" {
      HStack {
        Text(row.title).fontWeight(.medium)
        Spacer()
        Picker(row.title, selection: Binding(get: { row.detail }, set: { mode in
          submitAction(mode: mode)
        })) {
          Text("Off").tag("off")
          Text("Ask every time").tag("ask")
          if row.selected { Text("Run automatically").tag("auto") }
        }.pickerStyle(.menu).labelsHidden().accessibilityIdentifier(row.controlID)
      }.frame(minHeight: 44)
    } else if row.kind == "code" && model.page == "inspect" {
      DisclosureGroup(row.title) {
        Text(verbatim: row.detail).font(.footnote.monospaced()).textSelection(.enabled)
          .fixedSize(horizontal: false, vertical: true)
      }.font(.subheadline)
    } else if let summary = row.summary {
      VStack(alignment: .leading, spacing: 10) {
        Divider()
        Text(row.title).font(.headline)
        DisclosureGroup(summary) {
          Text(verbatim: row.detail).font(.footnote.monospaced()).textSelection(.enabled)
            .fixedSize(horizontal: false, vertical: true)
        }.font(.subheadline)
      }
    } else if row.kind == "info" || row.kind == "code" {
      VStack(alignment: .leading, spacing: 6) {
        Text(row.title).font(.headline)
        Text(verbatim: row.detail).font(row.kind == "code" ? .callout.monospaced() : .subheadline)
          .textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
      }.frame(maxWidth: .infinity, alignment: .leading)
    } else if row.kind == "mine" {
      MessageText(model: model, text: row.detail, mine: true)
    } else if row.kind == "message" && (model.page == "approvals" || model.page == "memory") {
      VStack(alignment: .leading, spacing: 6) {
        Text(row.title.capitalized).font(.subheadline.weight(.medium)).foregroundStyle(.secondary)
        Text(row.detail).textSelection(.enabled)
      }.frame(maxWidth: .infinity, alignment: .leading)
    } else if row.kind == "message" {
      HStack(alignment: .top, spacing: 12) {
        Avatar(name: row.title)
        VStack(alignment: .leading, spacing: 6) {
          Text(row.title).bold()
          MessageText(model: model, text: row.detail, blocks: row.blocks)
        }
      }
    } else if row.kind == "poster" {
      Button {
        if !row.target.isEmpty { model.open(row.target) }
      } label: {
        VStack(alignment: .leading, spacing: 8) {
          Text(row.title).font(.largeTitle.bold())
          Text(row.detail)
        }.padding().frame(maxWidth: .infinity, minHeight: 185, alignment: .leading)
          .background {
            Self.coast?.renderingMode(.original).resizable().scaledToFill().accessibilityHidden(true)
              .overlay(LinearGradient(colors: [.black.opacity(0.85), .clear], startPoint: .leading, endPoint: .trailing))
          }
          .clipShape(RoundedRectangle(cornerRadius: 14))
      }
    } else if let approve = row.command["approve"] as? Bool {
      Button {
        submitAction()
      } label: {
        Text(row.title).fontWeight(.semibold).frame(maxWidth: .infinity, minHeight: 46)
          .foregroundStyle(approve ? Color.black : Color.white)
          .background(approve ? Color.white : Color.white.opacity(0.09), in: Capsule())
      }.buttonStyle(.plain).id(row.draftKey).accessibilityIdentifier(row.controlID)
    } else if row.kind == "heading" || row.kind == "amount" {
      HStack {
        Text(row.title).font(.headline)
        Spacer()
        Text(row.detail).foregroundStyle(.secondary)
      }
    } else {
      Button {
        if row.kind == "thread" || !row.target.isEmpty {
          model.navigate(["event": "link", "kind": row.kind, "target": row.target, "key": row.key, "title": row.title])
        } else {
          submitAction()
        }
      } label: {
        HStack(spacing: 10) {
          if row.kind == "thread" { Avatar(name: row.title) }
          if row.kind == "tile" || row.kind == "card" {
            Image(systemName: row.appIcon).font(.title2)
          }
          if row.kind == "check" || row.kind == "choice" {
            Image(systemName: row.selected ? "checkmark.square.fill" : "square")
          }
          VStack(alignment: .leading, spacing: 4) {
            Text(row.title).fontWeight(.medium)
            if let preview { Text(preview).foregroundStyle(.secondary).lineLimit(2) }
            else if !row.detail.isEmpty {
              Text(row.detail).foregroundStyle(.secondary).lineLimit(row.kind == "manage" || row.target == "new" ? 2 : 1)
            }
          }
          if !row.target.isEmpty {
            Spacer()
            Image(systemName: "chevron.right").font(.footnote.weight(.semibold)).foregroundStyle(.secondary)
          }
        }.padding(12).frame(maxWidth: .infinity, alignment: .leading)
          .background(
            .white.opacity(row.selected ? 0.12 : 0.04), in: RoundedRectangle(cornerRadius: 9))
      }.accessibilityAddTraits(row.selected ? .isSelected : [])
        .accessibilityIdentifier(row.controlID)
        .confirmationDialog("Disconnect this server and remove bot access?", isPresented: $disconnect) {
          Button("Disconnect", role: .destructive) { submitAction(confirmed: true) }
        }
    }
  }
}

private struct BotProfile: View {
  let model: Model
  let bot: Bot
  @Environment(\.dismiss) private var dismiss
  @State private var name: String
  @State private var instructions: String
  @State private var selection: BotModel
  @State private var saving = false

  init(model: Model, bot: Bot) {
    self.model = model
    self.bot = bot
    _name = State(initialValue: bot.name)
    _instructions = State(initialValue: bot.instructions ?? "")
    _selection = State(initialValue: BotModel(bot.model ?? ""))
  }

  private var fields: [String: Any] {
    ["kind": "profile", "action": ["botId": bot.id], "busy": saving,
      "text": name, "instructions": instructions, "provider": selection.provider.prefix, "model": selection.id]
  }

  private func save() {
    let request = fields
    guard let (_, cmd) = model.submitForm(request) else { return }
    saving = true
    Task {
      let sent = await model.sync(cmd)
      saving = false
      let done = try? clientStep("forms", ["event": "complete", "kind": "profile", "accepted": sent,
        "submitted": request, "current": fields])
      if done?["clear"] as? Bool == true { dismiss() }
    }
  }

  var body: some View {
    NavigationStack {
      Form {
        Section("Name") { TextField("Bot name", text: $name) }
        Section("Instructions") {
          TextEditor(text: $instructions).frame(minHeight: 140).accessibilityLabel("Instructions")
        }
        Section("Model") { ModelFields(model: model, selection: $selection) }
        if !model.notice.isEmpty { Text(model.notice).foregroundStyle(.secondary) }
      }.formStyle(.grouped).navigationTitle("Edit bot")
        .toolbar {
          ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
          ToolbarItem(placement: .confirmationAction) {
            Button("Save", action: save).disabled(!model.formReady(fields)).accessibilityIdentifier("bot.update")
          }
        }
    }
    #if os(macOS)
      .frame(minWidth: 420, minHeight: 420)
    #endif
  }
}

#if os(iOS)
  extension View {
    fileprivate func floating<S: Shape>(_ shape: S) -> some View {
      background(.ultraThinMaterial, in: shape)
        .overlay(shape.stroke(Color.white.opacity(0.12), lineWidth: 1).allowsHitTesting(false))
    }
  }

  private struct Portrait: View {
    let name: String
    let size: CGFloat
    var body: some View {
      Avatar(name: name).scaleEffect(size / 58).frame(width: size, height: size)
        .background(Color(white: 0.15), in: Circle())
    }
  }

  // Blood rows in order, with each remove action beside the row it follows.
  private struct Rows: View {
    private struct Entry: Identifiable {
      let id: String
      let row: Row
      let remove: Row?
    }
    let model: Model
    let rows: [Row]
    private var entries: [Entry] {
      // Stable IDs keep a row's dialogs and disclosure with it when polling inserts rows above.
      var seen: [String: Int] = [:]
      return rows.indices.compactMap { i in
        let row = rows[i]
        if row.kind == "remove" { return nil }
        let count = seen[row.draftKey, default: 0]
        seen[row.draftKey] = count + 1
        let remove = i + 1 < rows.count && rows[i + 1].kind == "remove" ? rows[i + 1] : nil
        return Entry(id: row.draftKey + "#\(count)", row: row, remove: remove)
      }
    }
    var body: some View {
      ForEach(entries) { entry in
        HStack(spacing: 4) {
          if model.page == "chat", entry.row.kind == "message",
             model.screen?.rows.last?.recipients.count == 1, entry.row.title == model.screen?.title {
            MessageText(model: model, text: entry.row.detail, blocks: entry.row.blocks)
          } else if entry.row.command["type"] as? String == "message.send" {
            Button {
              model.enqueue(entry.row.command)
            } label: {
              HStack {
                Text(entry.row.title).multilineTextAlignment(.leading)
                Spacer()
                Image(systemName: "arrow.up.right").foregroundStyle(.secondary)
              }.padding(16).overlay(RoundedRectangle(cornerRadius: 18).stroke(.white.opacity(0.25)))
                .contentShape(Rectangle())
            }
          } else {
            Widget(model: model, row: entry.row)
          }
          if let remove = entry.remove {
            Button {
              Task { await model.sync(remove.command) }
            } label: {
              Image(systemName: "xmark").font(.footnote.weight(.semibold))
                .foregroundStyle(.secondary).frame(width: 44, height: 44).contentShape(Rectangle())
            }.accessibilityLabel(remove.title).accessibilityIdentifier(remove.controlID)
          }
        }
      }
    }
  }

  private struct Chat: View {
    // Scroll measurements change every frame, so they stay out of observed state.
    private final class Reading {
      var remaining: CGFloat = 0
      var moving = false
    }
    let model: Model
    let rows: [Row]
    let floor: CGFloat
    @State private var reading = Reading()
    @State private var following = true
    private var sentCount: Int {
      rows.filter { $0.kind == "mine" }.count + model.outbox.filter { $0.thread == model.thread }.count
    }
    private func follow(_ proxy: ScrollViewProxy) {
      if following && !reading.moving { proxy.scrollTo("end", anchor: .bottom) }
    }
    var body: some View {
      ScrollViewReader { proxy in
        ScrollView {
          LazyVStack(alignment: .leading, spacing: 14) {
            Rows(model: model, rows: rows)
            Outbox(model: model)
            Color.clear.frame(height: 1).id("end")
          }.padding(.horizontal, 16).padding(.top, 8)
            .frame(maxWidth: .infinity, alignment: .leading)
            .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { _ in follow(proxy) }
        }
        .defaultScrollAnchor(.bottom, for: .initialOffset)
        .simultaneousGesture(TapGesture().onEnded { dismissKeyboard() })
        .scrollDismissesKeyboard(.interactively)
        .onScrollGeometryChange(for: CGFloat.self) { $0.contentSize.height - $0.visibleRect.maxY } action: {
          _, distance in reading.remaining = distance
        }
        .onScrollPhaseChange { old, phase in
          reading.moving = phase != .idle
          guard phase == .idle else { return }
          following = old == .animating || reading.remaining < 80
          if old == .animating { follow(proxy) }
        }
        .onChange(of: floor) { follow(proxy) }
        .onChange(of: sentCount) { before, after in
          guard after > before else { return }
          following = true
          proxy.scrollTo("end", anchor: .bottom)
        }
        .overlay(alignment: .bottom) {
          if !following {
            Button {
              withAnimation { proxy.scrollTo("end", anchor: .bottom) }
            } label: {
              Image(systemName: "arrow.down").font(.system(size: 15, weight: .semibold))
                .frame(width: 44, height: 44).floating(Circle()).contentShape(Circle())
            }.accessibilityLabel("Latest message").padding(.bottom, 6).transition(.opacity)
          }
        }
        .animation(.easeOut(duration: 0.2), value: following)
      }
    }
  }

  @MainActor private func dismissKeyboard() {
    UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
  }

  private struct Phone: View {
    @Bindable var model: Model
    var signOut: (() -> Void)?
    @State private var keyboard = false
    @State private var floor: CGFloat = 0
    @State private var confirming = false
    @State private var profile: Bot?
    @Namespace private var selection
    private let canvas = Color(white: 0.045)
    private var pending: Int { model.screen?.pending ?? 0 }
    private var waiting: String { pending == 1 ? "1 approval waiting" : "\(pending) approvals waiting" }
    private var title: String {
      switch model.page {
      case "inbox": "Messages"
      case "apps": "Apps"
      case "settings": "Settings"
      default: model.screen?.title ?? ""
      }
    }

    var body: some View {
      content
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .safeAreaInset(edge: .top, spacing: 0) { header }
        .safeAreaInset(edge: .bottom, spacing: 0) { footer }
        .contentShape(Rectangle())
        .simultaneousGesture(
          DragGesture().onEnded { drag in
            let delta = drag.translation
            guard drag.startLocation.x <= 24, delta.width >= 80, delta.width > abs(delta.height) * 2 else { return }
            model.navigate(["event": "back"])
          })
        .tint(.white)
        .sheet(item: $profile) { BotProfile(model: model, bot: $0) }
        .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillShowNotification)) { _ in
          withAnimation(.easeOut(duration: 0.2)) { keyboard = true }
        }
        .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillHideNotification)) { _ in
          withAnimation(.easeOut(duration: 0.2)) { keyboard = false }
        }
    }

    @ViewBuilder private var content: some View {
      if model.page == "settings" {
        // Settings needs no workspace data, so sign-out works even when loading fails.
        page { settings }
      } else if let screen = model.screen {
        switch model.page {
        case "chat":
          Chat(
            model: model, rows: screen.rows.filter { !["tool", "compose"].contains($0.kind) }, floor: floor
          ).id(model.thread)
        case "inbox": page { inbox(screen) }
        case "apps": page { launcher(screen) }
        case "new":
          page {
            Rows(model: model, rows: screen.rows)
            if !screen.bots.isEmpty { Text("Bot profiles").font(.headline) }
            ForEach(screen.bots) { bot in
              Button { profile = bot } label: {
                Label("Edit \(bot.name)", systemImage: "pencil").frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
              }
            }
          }
        default:
          page {
            // The header already goes back, so drop the parent links inside a connection.
            Rows(
              model: model,
              rows: screen.rows.filter {
                !(model.page == "inspect" && $0.kind == "link"
                  && ["connections", "inspect"].contains($0.target))
              })
          }
        }
      } else {
        ProgressView().accessibilityLabel("Loading")
      }
    }

    private func page<Content: View>(@ViewBuilder _ content: () -> Content) -> some View {
      ScrollView {
        VStack(alignment: .leading, spacing: 14) { content() }
          .padding(.horizontal, 16).padding(.vertical, 8)
          .frame(maxWidth: .infinity, alignment: .leading)
          .background { Color.clear.contentShape(Rectangle()).onTapGesture { dismissKeyboard() } }
      }.scrollDismissesKeyboard(.interactively).id(model.page + model.connection + model.tool)
    }

    private func circle(_ symbol: String) -> some View {
      Image(systemName: symbol).font(.system(size: 18, weight: .medium))
        .frame(width: 46, height: 46).floating(Circle()).contentShape(Circle())
    }

    private var header: some View {
      VStack(spacing: 12) {
        switch model.page {
        case "chat" where !model.thread.isEmpty: identity
        case "chat", "inbox", "apps", "settings":
          HStack {
            Text(title).font(.largeTitle.bold()).accessibilityAddTraits(.isHeader)
            Spacer()
            if model.page == "inbox" && !model.thread.isEmpty {
              Button { model.open("new") } label: { circle("square.and.pencil") }
                .accessibilityLabel("New conversation")
            }
          }.frame(minHeight: 46)
        default:
          ZStack {
            Text(title).font(.headline).lineLimit(1).padding(.horizontal, 56)
              .accessibilityAddTraits(.isHeader)
            HStack {
              Button { model.navigate(["event": "back"]) } label: { circle("chevron.left") }.accessibilityLabel("Back")
              Spacer()
            }
          }
        }
        if model.page == "inbox" && !model.thread.isEmpty {
          HStack(spacing: 10) {
            Image(systemName: "magnifyingglass").foregroundStyle(.secondary)
            TextField("Search chats and messages", text: $model.search,
                      prompt: Text("Search chats and messages").foregroundColor(.white.opacity(0.62)))
              .accessibilityIdentifier("chat.search")
              .autocorrectionDisabled()
              .submitLabel(.search).frame(minHeight: 46)
            if !model.search.isEmpty {
              Button { model.search = "" } label: {
                Image(systemName: "xmark.circle.fill").foregroundStyle(.secondary)
                  .frame(width: 44, height: 44).contentShape(Rectangle())
              }.accessibilityLabel("Clear search")
            }
          }.padding(.leading, 16).padding(.trailing, 4).floating(Capsule())
        }
        if !model.notice.isEmpty {
          Button { model.notice = "" } label: {
            HStack(alignment: .firstTextBaseline, spacing: 10) {
              Text(model.notice).multilineTextAlignment(.leading)
              Spacer(minLength: 0)
              Image(systemName: "xmark").foregroundStyle(.secondary)
            }.font(.footnote).padding(14)
              .floating(RoundedRectangle(cornerRadius: 18, style: .continuous))
          }.accessibilityHint("Dismisses this message")
        }
      }.padding(.horizontal, 16).padding(.top, 4).padding(.bottom, 14)
        .background { fade(from: .top) }
    }

    private var identity: some View {
      ZStack(alignment: .top) {
        HStack {
          Button { model.open("inbox") } label: { circle("line.3.horizontal") }
            .accessibilityLabel("All conversations")
          Spacer()
          Menu {
            Button("New conversation", systemImage: "square.and.pencil") { model.open("new") }
            if let screen = model.screen, let room = screen.inbox.first(where: { $0.key == model.thread }) {
              ForEach(screen.bots.filter { room.recipients.contains($0.id) }) { bot in
                Button("Edit \(bot.name)", systemImage: "pencil") { profile = bot }
              }
            }
            if let tool = model.screen?.rows.first(where: { $0.kind == "tool" }) {
              Button(
                tool.command["type"] as? String == "executor.read" ? "Check Big Sur tasks" : tool.title,
                systemImage: "checklist"
              ) { Task { await model.sync(tool.command) } }.accessibilityIdentifier(tool.controlID)
            }
          } label: { circle("ellipsis") }.accessibilityLabel("More")
        }
        if model.screen != nil {
          Button { model.open("inbox") } label: {
            VStack(spacing: -8) {
              Portrait(name: title, size: 48)
              Text(title).font(.subheadline.weight(.semibold)).lineLimit(1)
                .padding(.horizontal, 12).padding(.vertical, 5).floating(Capsule())
            }
          }.padding(.horizontal, 60).accessibilityLabel(title)
            .accessibilityHint("Switches conversation").accessibilityAddTraits(.isHeader)
        }
      }
    }

    private func fade(from edge: UnitPoint) -> some View {
      LinearGradient(
        stops: [
          .init(color: canvas, location: 0), .init(color: canvas, location: 0.9),
          .init(color: canvas.opacity(0), location: 1),
        ], startPoint: edge, endPoint: edge == .top ? .bottom : .top
      ).ignoresSafeArea().allowsHitTesting(false)
    }

    private var footer: some View {
      VStack(spacing: 10) {
        if model.page == "chat", let screen = model.screen {
          if let credentials = model.credentials,
            let bot = screen.bots.first(where: { $0.id == model.thread }),
            let account = try? clientStep("accounts", ["event": "account", "apple": true,
              "provider": String(BotModel(bot.model ?? "").provider.prefix.dropLast()),
              "connected": credentials.connected, "listed": screen.rows.contains(where: { $0.kind == "connectChatGPT" })]),
            account["showLogin"] as? Bool == true {
            Button { model.connectChatGPT() } label: {
              Label("Connect ChatGPT", systemImage: "person.crop.circle.badge.plus")
                .font(.subheadline.weight(.medium)).padding(.horizontal, 14).frame(minHeight: 44).floating(Capsule())
            }
          }
          if pending > 0 && !keyboard {
            Button { model.open("approvals") } label: {
              HStack(spacing: 8) {
                Image(systemName: "checkmark.shield")
                Text(waiting).fontWeight(.medium)
                Image(systemName: "chevron.right").font(.caption2.weight(.semibold))
                  .foregroundStyle(.secondary)
              }.font(.footnote).padding(.horizontal, 14).frame(minHeight: 36).floating(Capsule())
                .frame(minHeight: 44).contentShape(Rectangle())
            }
          }
          if let composer = screen.rows.last, composer.kind == "compose" {
            Editor(model: model, row: composer).id(composer.key)
          }
        }
        if !keyboard { dock.transition(.opacity) }
      }.padding(.horizontal, 16).padding(.top, 10).padding(.bottom, keyboard ? 8 : 2)
        .frame(maxWidth: .infinity)
        .background { fade(from: .bottom) }
        .onGeometryChange(for: CGFloat.self) { $0.frame(in: .global).minY } action: { floor = $0 }
    }

    private var dock: some View {
      HStack(spacing: 0) {
        tab("chat", "Messages", "message")
        tab("apps", "Apps", "square.grid.2x2")
        tab("settings", "Settings", "gearshape")
      }.padding(5).floating(Capsule()).frame(maxWidth: 310)
        .dynamicTypeSize(...DynamicTypeSize.xxLarge)
        .animation(.snappy(duration: 0.25), value: model.section)
    }

    private func tab(_ section: String, _ name: String, _ symbol: String) -> some View {
      let on = model.section == section
      let badge = section == "settings" && pending > 0
      return Button {
        model.navigate(["event": "tab", "target": section])
      } label: {
        VStack(spacing: 3) {
          Image(systemName: symbol).symbolVariant(on ? .fill : .none)
            .font(.system(size: 19, weight: .medium)).frame(height: 23)
            .overlay(alignment: .topTrailing) {
              if badge { Circle().fill(.white).frame(width: 7, height: 7).offset(x: 5, y: -1) }
            }
          Text(name).font(.caption2.weight(.medium)).lineLimit(1)
        }.foregroundStyle(.white.opacity(on ? 1 : 0.6))
          .frame(maxWidth: .infinity, minHeight: 50)
          .background {
            if on {
              Capsule().fill(.white.opacity(0.16)).matchedGeometryEffect(id: "tab", in: selection)
            }
          }.contentShape(Capsule())
      }.accessibilityLabel(name).accessibilityValue(badge ? waiting : "")
        .accessibilityAddTraits(on ? .isSelected : [])
    }

    @ViewBuilder private func inbox(_ screen: Screen) -> some View {
      let (rooms, matches, _) = model.filtered(screen)
      if screen.inbox.isEmpty { Rows(model: model, rows: screen.rows) }
      else if rooms.isEmpty && !model.search.isEmpty { ContentUnavailableView.search(text: model.search) }
      LazyVStack(spacing: 2) {
        ForEach(rooms, id: \.key) { room in
          let members = room.recipients.compactMap { id in screen.bots.first { $0.id == id }?.name }
          let group = room.recipients != [room.key]
          Button { model.open("chat", room.key) } label: {
            HStack(spacing: 14) {
              if group {
                Image(systemName: "person.2.fill").font(.title3).frame(width: 50, height: 50)
                  .background(Color(white: 0.15), in: Circle()).accessibilityLabel("Group")
              } else {
                Portrait(name: room.title, size: 50)
              }
              VStack(alignment: .leading, spacing: 3) {
                Text(room.title).font(.headline).lineLimit(1)
                Group {
                  if let match = matches[room.key] {
                    Text(match).lineLimit(2).multilineTextAlignment(.leading)
                  } else if let draft = model.drafts[room.draftKey], !draft.isEmpty {
                    HStack(spacing: 5) {
                      Text("Draft").fontWeight(.semibold).foregroundStyle(.white).fixedSize()
                      Text(draft).lineLimit(1)
                    }
                  } else if let item = model.outbox.last(where: { $0.thread == room.key }) {
                    Text(model.sending.contains(item.id) ? "Sending…" : "Not confirmed · Tap to retry").lineLimit(1)
                  } else if room.activity != nil {
                    Text(room.detail).lineLimit(2).multilineTextAlignment(.leading)
                  } else if group {
                    Text(members.joined(separator: ", ")).lineLimit(1)
                  }
                }.font(.subheadline).foregroundStyle(.secondary)
              }
              Spacer(minLength: 0)
            }.padding(10).contentShape(Rectangle())
              .background(
                .white.opacity(room.selected ? 0.08 : 0),
                in: RoundedRectangle(cornerRadius: 20, style: .continuous))
          }.accessibilityAddTraits(room.selected ? .isSelected : [])
        }
      }
    }

    @ViewBuilder private func launcher(_ screen: Screen) -> some View {
      let apps = model.filtered(screen).rows
      TextField("Find an app", text: $model.appSearch).autocorrectionDisabled()
        .accessibilityIdentifier("app.search")
        .padding(.horizontal, 16).frame(minHeight: 46).floating(Capsule())
      if apps.isEmpty && !model.appSearch.isEmpty { ContentUnavailableView.search(text: model.appSearch) }
      LazyVGrid(columns: [GridItem(.adaptive(minimum: 145), spacing: 12)], spacing: 12) {
        ForEach(apps.filter { $0.kind == "tile" }, id: \.target) { app in
          Button { model.open(app.target) } label: {
            VStack(alignment: .leading, spacing: 3) {
              Image(systemName: app.appIcon).font(.system(size: 20, weight: .medium)).frame(width: 44, height: 44)
                .background(
                  .white.opacity(0.1), in: RoundedRectangle(cornerRadius: 13, style: .continuous)
                ).padding(.bottom, 10)
              Text(app.title).font(.headline).lineLimit(1)
              Text(app.detail).font(.footnote).foregroundStyle(.secondary).lineLimit(1)
            }.padding(16).frame(maxWidth: .infinity, minHeight: 150, alignment: .bottomLeading)
              .background {
                if app.target == "trip" {
                  Widget.coast?.renderingMode(.original).resizable().scaledToFill().accessibilityHidden(true)
                    .overlay(LinearGradient(colors: [.black.opacity(0.15), .black.opacity(0.95)],
                                            startPoint: .top, endPoint: .bottom))
                } else {
                  Color.white.opacity(0.07)
                }
              }.clipShape(RoundedRectangle(cornerRadius: 22, style: .continuous))
              .contentShape(Rectangle())
          }
        }
      }
      ForEach(apps.filter { $0.kind == "manage" }, id: \.target) { app in
        Widget(model: model, row: app)
      }
    }

    @ViewBuilder private var settings: some View {
      group {
        Button { model.open("approvals") } label: {
          setting("checkmark.shield", "Approvals", count: pending)
        }.accessibilityLabel("Approvals").accessibilityValue(pending > 0 ? waiting : "")
        Button { model.open("connections") } label: { setting("link", "Connections") }
        Button { model.open("memory") } label: { setting("bookmark", "Saved facts") }
      }
      group {
        Button { model.showingAccounts = true } label: {
          setting("person.crop.circle", "Workspace accounts")
        }
        #if RELAY_ACCESS
          NotificationSettings(model: model).padding(.horizontal, 16).padding(.bottom, 16)
        #endif
      }
      group {
        DisclosureGroup {
          Button { model.showingDiagnostics = true } label: { setting("waveform.path.ecg", "Message diagnostics") }
        } label: {
          Label("Debug", systemImage: "wrench.and.screwdriver").frame(minHeight: 54)
        }.padding(.horizontal, 16).tint(.secondary)
      }
      if let signOut {
        group {
          Button { confirming = true } label: {
            setting("rectangle.portrait.and.arrow.right", "Sign out", trailing: nil)
          }.confirmationDialog("Sign out of Relay?", isPresented: $confirming, titleVisibility: .visible) {
            Button("Sign out", role: .destructive, action: signOut)
          } message: {
            Text("Unsent drafts on this iPhone will be lost.")
          }
        }
      }
    }

    private func group<Content: View>(@ViewBuilder _ content: () -> Content) -> some View {
      VStack(spacing: 0) { content() }.background(
        .white.opacity(0.06), in: RoundedRectangle(cornerRadius: 22, style: .continuous))
    }

    private func setting(
      _ symbol: String, _ name: String, count: Int = 0, trailing: String? = "chevron.right"
    ) -> some View {
      HStack(spacing: 14) {
        Image(systemName: symbol).font(.system(size: 18)).frame(width: 26)
        Text(name)
        Spacer()
        if count > 0 {
          Text("\(count)").font(.footnote.bold().monospacedDigit()).foregroundStyle(.black)
            .padding(.horizontal, 8).padding(.vertical, 3).background(.white, in: Capsule())
        }
        if let trailing {
          Image(systemName: trailing).font(.footnote.weight(.semibold)).foregroundStyle(.secondary)
        }
      }.padding(.horizontal, 16).frame(minHeight: 54).contentShape(Rectangle())
    }
  }
#endif

private struct Diagnostics: View {
  let model: Model
  @Environment(\.dismiss) private var dismiss
  @State private var server: [Diagnostic] = []
  @State private var refreshing = false
  @State private var failure: String?
  @State private var selected = ""
  @State private var refresh = 0

  var body: some View {
    VStack(alignment: .leading, spacing: 12) {
      HStack(spacing: 18) {
        Text("Diagnostics").font(.title2.bold())
        Spacer()
        Button("Refresh", systemImage: "arrow.clockwise") { refresh += 1 }
          .labelStyle(.iconOnly).disabled(refreshing).help("Refresh server events")
        Button("Done") { dismiss() }.keyboardShortcut(.defaultAction)
      }
      Text("Last 24 hours, newest first. Device events stay on this device.")
        .font(.callout).foregroundStyle(.secondary)
      if refreshing { ProgressView("Refreshing server events…") }
      if let failure { Text(failure).foregroundStyle(.orange) }
      let feed = model.localEvents.map { ("Device", $0) } + server.map { ("Server", $0) }
      let order = try? clientStep("debug", ["event": "display", "dates": feed.map { $0.1.at },
        "now": Int(Date.now.timeIntervalSince1970 * 1000)])["indices"] as? [Int]
      let recent = (order ?? []).map { feed[$0] }
      let runs = recent.map { $0.1.run?.uuidString ?? "" }
      let choices = Set(runs).subtracting([""]).sorted()
      let active = choices.contains(selected) ? selected : ""
      if !choices.isEmpty {
        Picker("Run", selection: Binding(get: { active }, set: { selected = $0 })) {
          Text("All runs").tag("")
          ForEach(choices, id: \.self) { run in Text(String(run.prefix(8))).tag(run) }
        }.pickerStyle(.menu).accessibilityIdentifier("diagnostics.run")
      }
      let visible = try? clientStep("debug", ["event": "filter", "runs": runs, "selected": active])["indices"] as? [Int]
      let events = (visible ?? []).map { recent[$0] }
      ScrollView {
        LazyVStack(alignment: .leading, spacing: 10) {
          if events.isEmpty && !refreshing { Text("No recent events.").foregroundStyle(.secondary) }
          ForEach(events.indices, id: \.self) { index in
            let (source, event) = events[index]
            Divider()
            HStack {
              Text(source)
              Text(Date(timeIntervalSince1970: Double(event.at) / 1000), format: .dateTime.hour().minute().second())
              Spacer()
              if let ms = event.ms { Text("\(ms) ms") }
            }.font(.caption.monospacedDigit()).foregroundStyle(.secondary)
            Text("\(event.stage.rawValue) · \(event.outcome.rawValue)").font(.headline)
            if let hint = event.hint(using: model.diagnosticHint) { Text(hint).foregroundStyle(.orange).font(.callout) }
            if let run = event.run {
              Text("Run \(run.uuidString.prefix(8))").font(.caption.monospaced())
            }
            if let attempt = event.attempt {
              Text("Attempt \(attempt.uuidString.prefix(8))").font(.caption.monospaced())
            }
          }
        }.frame(maxWidth: .infinity, alignment: .leading)
      }
    }.padding(20)
      #if os(macOS)
        .frame(width: 480, height: 500)
      #endif
      .task(id: refresh) {
        refreshing = true
        defer { refreshing = false }
        do {
          server = try await model.diagnostics()
          failure = nil
        } catch URLError.userAuthenticationRequired {
          server = []
          failure = "Sign in again to see diagnostics."
        } catch {
          server = []
          failure = "Server events unavailable. Check your connection and refresh."
        }
      }
  }
}

struct Root: View {
  @Environment(\.scenePhase) private var phase
  #if os(macOS)
    @State private var profile: Bot?
    @State private var confirmSignOut = false
  #endif
  #if RELAY_ACCESS
    @State var model: Model
    let signOut: () -> Void
  #else
    @State var model = Model()
  #endif
  private var syncing: Bool {
    #if os(macOS)
      phase == .active || model.alerts.enabled
    #else
      phase == .active
    #endif
  }
  var body: some View {
    Group {
      #if os(iOS) && RELAY_ACCESS
        Phone(model: model, signOut: signOut)
      #elseif os(iOS)
        Phone(model: model)
      #else
        desktop.sheet(item: $profile) { BotProfile(model: model, bot: $0) }
      #endif
    }.background(Color(white: 0.045)).preferredColorScheme(.dark).buttonStyle(.plain)
      .sheet(isPresented: $model.showingDiagnostics) { Diagnostics(model: model) }
      #if os(macOS) && RELAY_PREVIEW && !RELAY_ACCESS
        .task { await model.watchPreview() }
      #endif
      #if os(macOS)
        .task(id: phase) { if phase == .active { await model.alerts.refresh() } }
      #endif
      .task(id: syncing) {
        guard syncing else { return }
        await model.listen()
      }
      .sheet(isPresented: $model.showingAccounts) { WorkspaceAccounts(model: model) }
      .task(id: phase) { if phase == .active { await model.refreshCredential() } }
      #if !RELAY_ACCESS
        .sheet(isPresented: $model.connecting) { ChatGPTLogin(model: model) }
      #endif
      .task(id: syncing) {
        guard syncing else { return }
        await model.poll()
      }
  }
  #if os(macOS)
  private var desktopSettings: some View {
    Menu {
      if model.screen != nil {
        Button("Saved facts", systemImage: "bookmark") { model.open("memory") }
        Button("Review history", systemImage: "clock") { model.open("approvals") }
        Button("Connections", systemImage: "link") { model.open("connections") }
      }
      Toggle("Task completion alerts while open", isOn: Binding(
        get: { model.alerts.enabled },
        set: { _ in Task { await model.alerts.toggle(model: model) } }))
      Menu("Debug", systemImage: "wrench.and.screwdriver") {
        Button("Message diagnostics", systemImage: "waveform.path.ecg") { model.showingDiagnostics = true }
      }
      Divider()
      Button("Workspace accounts", systemImage: "person.crop.circle") { model.showingAccounts = true }
      #if RELAY_ACCESS
        Button("Sign out") { confirmSignOut = true }
      #endif
    } label: { Label("Settings", systemImage: "gearshape") }
      .menuStyle(.borderlessButton).menuIndicator(.hidden).fixedSize().help("Settings")
      #if RELAY_ACCESS
      .confirmationDialog("Sign out and clear local drafts?", isPresented: $confirmSignOut) {
        Button("Sign out", role: .destructive, action: signOut)
      }
      #endif
  }

  private var desktop: some View {
    VStack(spacing: 0) {
      if !model.notice.isEmpty { Text(model.notice).padding() }
      if let screen = model.screen {
        let (rooms, matches, rows) = model.filtered(screen)
        HStack(spacing: 0) {
          VStack(spacing: 14) {
            HStack(spacing: 14) {
              Text("Chats").font(.title2.bold())
              Spacer()
              Button("New chat", systemImage: "square.and.pencil") { model.open("new") }
                .keyboardShortcut("n").help("New chat")
              Button("Apps", systemImage: "square.grid.2x2") { model.navigate(["event": "tab", "target": "apps"]) }
                .help("Apps")
              desktopSettings
            }.labelStyle(.iconOnly).font(.title3)
            TextField("Search chats", text: $model.search).textFieldStyle(.roundedBorder).accessibilityIdentifier("chat.search")
            if screen.pending > 0 {
              Button { model.open("approvals") } label: {
                Label("Needs review (\(screen.pending))", systemImage: "checkmark.circle")
                  .frame(maxWidth: .infinity, alignment: .leading)
              }
            }
            ScrollView {
              ForEach(rooms, id: \.key) { row in
                Widget(model: model, row: row, preview: matches[row.key] ?? model.drafts[row.draftKey].flatMap { $0.isEmpty ? nil : "Draft: \($0)" })
              }
            }
          }.padding().frame(width: 270).background(.white.opacity(0.025))
          Divider()
          VStack(alignment: .leading, spacing: 16) {
            HStack {
              if model.section == "apps" && model.page != "apps" {
                Button("← Apps") { model.open("apps") }
              }
              Text(screen.title).font(.title.bold())
              if model.page == "chat", let bot = screen.bots.first(where: { $0.id == model.thread }) {
                Button("Edit bot", systemImage: "slider.horizontal.3") { profile = bot }
                  .labelStyle(.iconOnly).help("Edit bot")
              } else if model.page == "chat", let room = screen.inbox.first(where: { $0.key == model.thread }) {
                Menu {
                  ForEach(screen.bots.filter { room.recipients.contains($0.id) }) { bot in
                    Button("Edit \(bot.name)") { profile = bot }
                  }
                } label: { Label("Edit bot", systemImage: "slider.horizontal.3") }
                  .labelStyle(.iconOnly).fixedSize().help("Edit bot")
              }
              Spacer()
              if model.page == "apps" {
                TextField("Find an app", text: $model.appSearch).frame(maxWidth: 170).accessibilityIdentifier("app.search")
              }
              if let tool = screen.rows.first(where: { $0.kind == "tool" }) {
                Button(tool.title) { Task { await model.sync(tool.command) } }.accessibilityIdentifier(tool.controlID).foregroundStyle(
                  .secondary)
              }
            }
            ScrollView {
              LazyVStack(alignment: .leading, spacing: 14) {
                if model.page == "memory" {
                  Text("Each bot uses its facts in direct chats. Other bots only see facts you share.")
                    .foregroundStyle(.secondary)
                }
                ForEach(rows.indices, id: \.self) { i in
                  let row = rows[i]
                  if row.kind == "tile" {
                    if i == 0 || rows[i - 1].kind != "tile" {
                      LazyVGrid(columns: [GridItem(.adaptive(minimum: 190))]) {
                        ForEach(rows[i...].prefix { $0.kind == "tile" }, id: \.target) { tile in
                          Widget(model: model, row: tile)
                        }
                      }
                    }
                  } else if !["tool", "compose", "remove", "setup"].contains(row.kind) {
                    HStack {
                      Widget(model: model, row: row)
                      if i + 1 < rows.count, rows[i + 1].kind == "remove" {
                        let remove = rows[i + 1]
                        Button {
                          Task { await model.sync(remove.command) }
                        } label: {
                          Image(systemName: "xmark").padding(10)
                        }.accessibilityLabel(remove.title).accessibilityIdentifier(remove.controlID)
                      }
                    }
                  }
                }
                if let setup = rows.first(where: { $0.kind == "setup" }) {
                  Widget(model: model, row: setup)
                }
                if model.page == "chat" { Outbox(model: model) }
                if model.page == "new" {
                  Text("Bot profiles").font(.headline)
                  ForEach(screen.bots) { bot in
                    Button("Edit \(bot.name)", systemImage: "pencil") { profile = bot }
                  }
                }
              }.frame(maxWidth: .infinity, alignment: .leading)
            }.defaultScrollAnchor(model.page == "chat" ? .bottom : .top, for: .initialOffset).id(
              model.page + model.thread + model.connection + model.tool)
            if let composer = screen.rows.last, composer.kind == "compose" {
              Editor(model: model, row: composer).id(composer.key)
            }
          }.padding(20).frame(maxWidth: 980)
        }
      } else {
        desktopSettings.padding().frame(maxWidth: .infinity, alignment: .trailing)
        Spacer()
        ProgressView()
        Spacer()
      }
    }
  }
  #endif
}

#if !OUTBOX_REPLAY && !RELAY_PARITY
@main struct Relay: App {
  #if os(iOS) && RELAY_ACCESS
    @UIApplicationDelegateAdaptor(RelayAppDelegate.self) private var notifications
  #endif
  var body: some Scene {
    #if os(macOS) && RELAY_ACCESS
    Window("Relay", id: "relay") {
      WorkspaceSetup().frame(minWidth: 800, minHeight: 560)
    }.defaultSize(width: 1040, height: 720)
    #else
    WindowGroup {
      #if RELAY_ACCESS
        WorkspaceSetup()
      #else
        Root()
          #if os(macOS)
            .frame(minWidth: 800, minHeight: 560)
          #endif
      #endif
    }
    #endif
  }
}
#endif
