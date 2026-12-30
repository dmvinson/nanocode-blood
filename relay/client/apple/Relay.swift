import AuthenticationServices
import PhotosUI
import SwiftUI

struct Bot: Decodable, Identifiable {
  let id, name: String
  let instructions, model, avatar: String?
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
  let editorKey: String?
  var draftKey: String { editorKey ?? (kind + ":" + key + ":" + title) }
  var symbol: String? {
    if kind == "manage" { return "link" }
    if kind == "toolEntry" { return "wrench" }
    return ["accounts": "person", "connections": "link", "memory": "bookmark", "approvals": "checkmark.shield",
            "diagnostics": "waveform.path.ecg", "new": "plus"][target]
  }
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
  func sender(of row: Row) -> (Bot?, String?) {
    let messages = state["messages"] as? [[String: Any]]
    let runs = state["runs"] as? [[String: Any]]
    let run = runs?.first { $0["id"] as? String == row.key }
    let id = run?["botId"] as? String ?? messages?.first { $0["id"] as? String == row.key }?["author"] as? String
    return (screen?.bots.first { $0.id == id }, run?["status"] as? String)
  }

  func follow(_ row: Row) {
    navigate(["event": "link", "kind": row.kind, "target": row.target, "key": row.key, "title": row.title])
  }
  private(set) var busy = false
  var screen: Screen?
  var page = "chat"
  var thread = ""
  var memoryBot = ""
  var requestingApp = false
  var back = ""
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
    guard !search.isEmpty || !toolSearch.isEmpty else { return (screen.inbox, [:], screen.rows) }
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
      "rooms": rooms, "messages": messages, "find": toolSearch.precomposedStringWithCanonicalMapping,
      "items": screen.rows.map { row in
        ["kind": row.kind, "title": row.title.precomposedStringWithCanonicalMapping]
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
  var toolSearch = ""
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
      if result["clearFind"] as? Bool == true || connection != self.connection { toolSearch = "" }
      back = result["back"] as? String ?? ""
      requestingApp = action["target"] as? String == "request"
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
      "chatGPTConnected": credentials?.connected == true, "botId": memoryBot,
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
  var avatar: String? = nil
  var size: CGFloat = RelayTokens.avatar
  private static let faces = ["Scout", "Ranger", "Camp", "Orbit", "Moss", "Vector"]
  var body: some View {
    Canvas { ctx, bounds in
      let index = Int(avatar ?? "") ?? 0
      let face = (1...6).contains(index) ? Self.faces[index - 1] : name
      let seed = face.unicodeScalars.reduce(0) { $0 &* 31 &+ Int($1.value) }
      let unit = bounds.width / 12
      for y in 1...10 {
        for x in 1...5 {
          if (y < 3 || y > 9 || x < 3) && ((seed >> (y * x % 24)) & 1 == 0) { continue }
          if (y == 5 && x == 4) || (y == 8 && x == 5) { continue }
          for i in [x, 11 - x] {
            let rect = CGRect(x: CGFloat(i) * unit, y: CGFloat(y) * unit, width: unit, height: unit)
            ctx.fill(Path(rect), with: .color(RelayTokens.foreground), style: FillStyle(antialiased: false))
          }
        }
      }
    }.frame(width: size, height: size).accessibilityHidden(true)
  }
}

struct RelayMark: View {
  var body: some View {
    Path { path in
      path.move(to: CGPoint(x: 0, y: 8))
      for (x, y) in [(5,8),(5,3),(25,3),(25,9),(20,9),(20,14),(15,14),(15,18),
                     (21,18),(21,23),(12,23),(12,18),(7,18),(7,23),(1,23),(1,12),(12,12),(12,8)] {
        path.addLine(to: CGPoint(x: x, y: y))
      }
      path.closeSubpath()
    }.fill(RelayTokens.foreground).frame(width: 26, height: 26).accessibilityHidden(true)
  }
}

extension View {
  func relaySurface(_ radius: CGFloat = RelayTokens.radius) -> some View {
    let shape = RoundedRectangle(cornerRadius: radius)
    return background(RelayTokens.surface, in: shape)
      .overlay(shape.strokeBorder(RelayTokens.border).allowsHitTesting(false))
  }

  func relayRow() -> some View {
    padding(.horizontal, 16).padding(.vertical, 6)
      .frame(maxWidth: .infinity, minHeight: 56, alignment: .leading).contentShape(Rectangle())
  }

  func relayMenu() -> some View {
    #if os(macOS)
      menuStyle(.borderlessButton).menuIndicator(.hidden).fixedSize()
    #else
      menuIndicator(.hidden)
    #endif
  }

  func relayCaption() -> some View {
    font(RelayTokens.font(14, weight: .medium)).foregroundStyle(RelayTokens.secondary)
      .frame(maxWidth: .infinity, alignment: .leading).accessibilityAddTraits(.isHeader)
  }
}

struct RelayAction: ButtonStyle {
  var primary = false
  var danger = false
  @Environment(\.isEnabled) private var enabled
  func makeBody(configuration: Configuration) -> some View {
    let shape = RoundedRectangle(cornerRadius: RelayTokens.radius)
    let color = danger ? RelayTokens.danger : RelayTokens.foreground
    return configuration.label.font(RelayTokens.font(16, weight: .semibold))
      .foregroundStyle(primary && enabled ? RelayTokens.background : color)
      .frame(maxWidth: .infinity, minHeight: RelayTokens.controlHeight)
      .background(primary && enabled ? RelayTokens.accent : RelayTokens.surface, in: shape)
      .overlay(shape.strokeBorder(danger ? color.opacity(0.35) : RelayTokens.border))
      .opacity(!enabled ? 0.55 : configuration.isPressed ? 0.75 : 1).contentShape(shape)
  }
}

struct RelayLabel: View {
  let title: String
  var symbol: String? = nil
  var value = ""
  var chevron: String? = "chevron.right"
  var count = 0
  var body: some View {
    HStack(spacing: 12) {
      if let symbol { Image(systemName: symbol).font(.system(size: 18)).frame(width: 22) }
      Text(title).font(RelayTokens.font(.row)).multilineTextAlignment(.leading)
      Spacer(minLength: 0)
      if count > 0 {
        Text("\(count)").font(RelayTokens.font(13, weight: .bold)).foregroundStyle(RelayTokens.background)
          .padding(.horizontal, 7).frame(minWidth: 23, minHeight: 23).background(RelayTokens.accent, in: Capsule())
      }
      if !value.isEmpty { Text(value).font(RelayTokens.font(15)).multilineTextAlignment(.trailing).foregroundStyle(RelayTokens.secondary) }
      if let chevron { Image(systemName: chevron).font(.system(size: 13, weight: .medium)).foregroundStyle(RelayTokens.secondary) }
    }
  }
}

private struct RelayChoice: View {
  let title: String
  var symbol: String? = nil
  let id: String
  @Binding var selection: String
  let options: [(String, String)]

  var body: some View {
    let value = options.first { $0.0 == selection }?.1 ?? selection
    HStack(spacing: 8) {
      RelayLabel(title: title, symbol: symbol, chevron: nil)
      Menu {
        Picker(title, selection: $selection) {
          ForEach(options.indices, id: \.self) { index in
            Text(options[index].1).tag(options[index].0)
          }
        }
      } label: {
        HStack(spacing: 6) {
          Text(value).font(RelayTokens.font(15)).lineLimit(2)
          Image(systemName: "chevron.down").font(.system(size: 13, weight: .medium))
        }.foregroundStyle(RelayTokens.secondary).frame(minHeight: RelayTokens.controlHeight)
      }.relayMenu().accessibilityIdentifier(id).accessibilityLabel(title).accessibilityValue(value)
    }.relayRow()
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
  @State private var candidate = BotModel()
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
    let current = choosing ? candidate : selection
    let request: [String: Any] = ["event": "model", "provider": current.provider.prefix, "model": current.id,
      "query": query, "listing": listing ?? "", "loading": listing == nil]
    return try? project(JSONSerialization.data(withJSONObject: request), using: relay_forms)
  }

  private func choose(_ id: String) {
    selection = candidate
    selection.id = id
    choosing = false
  }

  private func choice(_ id: String, _ title: String, detail: String? = nil) -> some View {
    Button { choose(id) } label: {
      HStack {
        Text(title)
        Spacer()
        if let detail { Text(detail).foregroundStyle(.secondary) }
        if id == candidate.id { Image(systemName: "checkmark").foregroundStyle(.tint) }
      }.contentShape(Rectangle())
    }.buttonStyle(.plain).accessibilityAddTraits(id == candidate.id ? .isSelected : [])
  }

  var body: some View {
    let models = catalog
    let provider = choosing ? candidate.provider : selection.provider
    Button { candidate = selection; query = ""; listing = nil; choosing = true } label: {
      RelayLabel(title: "Model", value: "\(selection.provider.rawValue) · \(models?.title ?? selection.id)", chevron: "chevron.down")
        .relayRow().relaySurface()
    }.accessibilityLabel("Model").accessibilityValue(selection.provider.rawValue + " " + (models?.title ?? selection.id))
    .task(id: choosing ? provider.rawValue : "") {
      guard let models, choosing || models.resolveTitle == true else { return }
      if provider == .chatGPT { await model.refreshCredential() }
      guard !Task.isCancelled else { return }
      let reply = try? await model.request(models.modelsPath)
      guard !Task.isCancelled else { return }
      if let (data, status) = reply, status == 200 { listing = String(decoding: data, as: UTF8.self) }
      else { listing = "" }
    }.sheet(isPresented: $choosing, onDismiss: {
      if candidate.provider != selection.provider { listing = "" }
      query = ""
    }) {
      NavigationStack {
        List {
          Picker("Provider", selection: $candidate.provider) {
            ForEach(Provider.allCases, id: \.self) { Text($0.rawValue).tag($0) }
          }.pickerStyle(.menu).onChange(of: candidate.provider) {
            candidate.id = candidate.provider == selection.provider ? selection.id : ""
            listing = nil
            query = ""
          }
          if let follow = models?.follow { Section { choice("", "Follow default", detail: follow) } }
          Section(models?.source ?? "") {
            ForEach(models?.choices ?? []) { item in choice(item.id, item.title) }
            if let notice = models?.notice, !notice.isEmpty { Text(notice).foregroundStyle(.secondary) }
          }
          Text(candidate.provider.billing).font(.footnote).foregroundStyle(.secondary)
        }.navigationTitle("Model")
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
  }
}

private struct IdentityFields: View {
  let id: String
  @Binding var name: String
  @Binding var avatar: String
  var members: [Bot]? = nil

  private var preview: some View {
    ZStack {
      Canvas { context, size in
        for x in stride(from: 4, to: size.width, by: 9) {
          for y in stride(from: 4, to: size.height, by: 9) {
            context.fill(Path(ellipseIn: CGRect(x: x, y: y, width: 2, height: 2)), with: .color(RelayTokens.border))
          }
        }
      }
      if let members {
        if members.isEmpty { Image(systemName: "person.2").font(.largeTitle) }
        HStack(spacing: -14) {
          ForEach(members.prefix(3)) { bot in
            Avatar(name: bot.name, avatar: bot.avatar, size: 48).background(RelayTokens.surface, in: Circle())
          }
        }
      } else {
        Avatar(name: name, avatar: avatar, size: 96)
      }
    }.frame(width: 124, height: 124).background(RelayTokens.surface, in: RoundedRectangle(cornerRadius: 16))
      .accessibilityHidden(true)
  }

  private var fields: some View {
    VStack(alignment: .leading, spacing: 14) {
      TextField(members == nil ? "Name your bot" : "Group name", text: $name)
        .font(RelayTokens.font(30, weight: .bold)).textFieldStyle(.plain)
        .accessibilityLabel(members == nil ? "Bot name" : "Group name").accessibilityIdentifier(id + ".text")
        .frame(minHeight: 44).overlay(alignment: .bottom) { Divider() }
      if members == nil {
        HStack(spacing: 6) {
          ForEach(1...6, id: \.self) { index in
            let selected = avatar == String(index)
            Button { avatar = String(index) } label: {
              Avatar(name: name, avatar: String(index), size: 32)
                .frame(maxWidth: .infinity, minHeight: 46).relaySurface(10)
                .overlay(RoundedRectangle(cornerRadius: 10).strokeBorder(selected ? RelayTokens.foreground : Color.clear))
            }.accessibilityLabel("Avatar \(index)").accessibilityIdentifier("avatar.\(index)")
              .accessibilityAddTraits(selected ? .isSelected : [])
          }
        }
      }
    }
  }

  var body: some View {
    #if os(iOS)
      VStack(spacing: 16) { preview; fields }
    #else
      HStack(spacing: 22) { preview; fields }
    #endif
  }
}

private struct BotFields: View {
  let model: Model
  let id: String
  @Binding var name: String
  @Binding var avatar: String
  @Binding var selection: BotModel
  @Binding var instructions: String

  var body: some View {
    IdentityFields(id: id, name: $name, avatar: $avatar)
    ModelFields(model: model, selection: $selection)
    ZStack(alignment: .topLeading) {
      if instructions.isEmpty {
        Text("What should this bot do?").foregroundStyle(RelayTokens.secondary)
          .padding(.top, 8).padding(.leading, 5).allowsHitTesting(false).accessibilityHidden(true)
      }
      TextEditor(text: $instructions).scrollContentBackground(.hidden).frame(height: 110)
        .accessibilityLabel("Instructions").accessibilityIdentifier("bot.instructions")
    }.padding(10).relaySurface()
  }
}

struct Editor: View {
  let model: Model
  let row: Row
  @State private var selection = BotModel()
  @State private var avatar = "1"
  @State private var instructions = ""
  private var creatingBot: Bool { row.command["type"] as? String == "bot.create" }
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
    ["text": text.wrappedValue, "members": members, "avatar": creatingBot ? avatar : "", "instructions": instructions,
     "provider": selection.provider.prefix, "model": selection.id]
  }
  private var input: [String: Any] {
    var input = fields
    input["kind"] = row.kind
    input["action"] = row.command
    input["busy"] = sending || voice.active || photo != nil || file != nil
    input["attachment"] = model.attachments[row.key] != nil
    input["recipients"] = row.recipients
    input["recipient"] = model.drafts["recipient:" + row.key]
    if row.kind == "group" { input["bots"] = bots }
    return input
  }
  private var ready: Bool { model.formReady(input) }
  private func submit() {
    guard let (effect, cmd) = model.submitForm(input) else { return }
    if effect == "send" {
      model.enqueue(cmd, composing: true)
      return
    }
    let page = model.page
    let known = model.screen?.inbox.map(\.key) ?? []
    let submitted = fields
    sending = true
    Task {
      let sent = await model.sync(cmd, mcp: effect == "mcp")
      sending = false
      var completion: [String: Any] = ["event": "complete", "kind": row.kind, "action": row.command,
        "accepted": sent, "submitted": submitted, "current": fields]
      if model.page == page && (page == "new" || page == "group") {
        completion["page"] = model.page
        completion["known"] = known
        completion["rooms"] = model.screen?.inbox.map(\.key) ?? []
      }
      guard let done = try? clientStep("forms", completion) else { return }
      if done["clear"] as? Bool == true {
        model.drafts[row.draftKey] = nil
        members = []
        instructions = ""
        avatar = "1"
        selection = BotModel()
      }
      if let room = done["open"] as? String, !room.isEmpty { model.open("chat", room) }
    }
  }

  private var group: some View {
    let all = model.screen?.bots ?? []
    return IdentityFields(id: row.controlID, name: text, avatar: $avatar, members: all.filter { members.contains($0.id) })
  }

  @ViewBuilder var body: some View {
    if creatingBot || row.kind == "group" {
      VStack(spacing: 20) {
        if creatingBot {
          BotFields(model: model, id: row.controlID, name: text, avatar: $avatar, selection: $selection, instructions: $instructions)
        } else {
          group
          VStack(spacing: 0) {
            ForEach(model.screen?.bots ?? []) { bot in
              let on = members.contains(bot.id)
              Divider()
              Button { toggle(bot.id) } label: {
                HStack(spacing: 14) {
                  Avatar(name: bot.name, avatar: bot.avatar)
                  Text(bot.name).font(RelayTokens.font(.row))
                  Spacer()
                  Image(systemName: on ? "checkmark.circle.fill" : "circle").font(.title2)
                    .foregroundStyle(on ? RelayTokens.foreground : RelayTokens.secondary)
                }.frame(minHeight: 60).contentShape(Rectangle())
              }.accessibilityAddTraits(on ? .isSelected : []).accessibilityIdentifier("member." + bot.id)
            }
          }
        }
        Button(creatingBot ? "Create bot" : "Create group", action: submit)
          .buttonStyle(RelayAction(primary: true)).disabled(!ready).accessibilityIdentifier(row.controlID)
      }.disabled(sending)
    } else if row.kind == "call" {
      VStack(alignment: .trailing) {
        TextEditor(text: text).font(.body.monospaced()).scrollContentBackground(.hidden).frame(height: 88)
          .autocorrectionDisabled().focused($focused).accessibilityIdentifier(row.controlID + ".text")
          .accessibilityLabel("JSON arguments · " + row.title)
          #if os(macOS)
          .onChange(of: focused) {
            guard focused, let editor = NSApp.keyWindow?.firstResponder as? NSTextView else { return }
            editor.isAutomaticQuoteSubstitutionEnabled = false
            editor.isAutomaticDashSubstitutionEnabled = false
          }
          #else
          .textInputAutocapitalization(.never)
          #endif
        Button(row.title, action: submit).buttonStyle(RelayAction(primary: true))
          .disabled(!ready).accessibilityIdentifier(row.controlID)
      }.padding(12).relaySurface()
    } else {
      composer
    }
  }

  private func botName(_ id: String) -> String { model.screen?.bots.first { $0.id == id }?.name ?? id }

  private var composer: some View {
    let composing = row.kind == "compose"
    let prompt = composing ? (model.requestingApp ? "Describe your app…" : "Message") : "Remember something…"
    let stacked = composing && (model.attachments[row.key] != nil || voice.active)
    let layout = stacked ? AnyLayout(VStackLayout(alignment: .leading, spacing: 2))
                         : AnyLayout(HStackLayout(alignment: .bottom, spacing: 2))
    return layout {
      if composing { extras }
      HStack(alignment: .bottom, spacing: 2) {
        if row.recipients.count > 1 {
          Menu {
            Picker("Reply from", selection: recipient) {
              ForEach(row.recipients, id: \.self) { Text(botName($0)).tag($0) }
            }
          } label: {
            HStack(spacing: 4) {
              Text("To " + botName(recipient.wrappedValue)).lineLimit(1).frame(maxWidth: 88)
              Image(systemName: "chevron.down").font(.caption)
            }.font(RelayTokens.font(14, weight: .medium)).padding(7)
              .background(RelayTokens.border, in: RoundedRectangle(cornerRadius: 8)).frame(minHeight: 44)
          }.relayMenu().accessibilityIdentifier("recipient")
        }
        TextField(prompt, text: text, axis: .vertical).textFieldStyle(.plain).lineLimit(1...6)
          .accessibilityIdentifier(row.controlID + ".text").focused($focused).frame(minWidth: 56, minHeight: 44)
          .padding(.horizontal, 6).submitLabel(.send).onSubmit { if ready { submit() } }
          #if os(macOS)
          .onKeyPress(keys: [.return], phases: .down) { press in
            guard press.modifiers.isEmpty else { return .ignored }
            if ready { submit() }
            return .handled
          }
          #endif
        if composing && !voice.active && photo == nil && file == nil {
          Button { voice.start(model: model, thread: row.key) } label: {
            Image(systemName: "mic").font(.system(size: 19)).frame(width: 44, height: 44).contentShape(Circle())
          }.accessibilityLabel("Dictate").help("Dictate")
        }
        Button(action: submit) {
          Image(systemName: composing ? "arrow.up" : "plus").font(.system(size: 17, weight: .bold))
            .foregroundStyle(RelayTokens.background).frame(width: 36, height: 36)
            .background(RelayTokens.accent.opacity(ready ? 1 : 0.45), in: Circle())
            .frame(width: 44, height: 44).contentShape(Circle())
        }.disabled(!ready).accessibilityLabel(composing ? "Send" : "Add").accessibilityIdentifier(row.controlID)
      }
    }.padding(5).relaySurface(27)
  }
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
        .background(RelayTokens.selected, in: RoundedRectangle(cornerRadius: RelayTokens.messageRadius))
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
            }.padding(10).relaySurface()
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
  let connected: () -> Void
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
      TextField("Name", text: $name)
        .accessibilityIdentifier("mcp.name").relayRow().relaySurface()
      if !row.recipients.isEmpty {
        RelayChoice(title: "Transport", symbol: "link", id: "mcp.transport", selection: $transport,
                    options: [("http", "HTTP"), ("stdio", "Local process (stdio)")]).relaySurface()
      }
      if local {
        RelayChoice(title: "Local server", id: "mcp.server", selection: $server,
                    options: row.recipients.map { ($0, $0) }).relaySurface()
      } else {
        TextField("Server URL", text: $endpoint)
          .accessibilityIdentifier("mcp.endpoint").relayRow().relaySurface()
          .autocorrectionDisabled()
          #if os(iOS)
            .keyboardType(.URL).textInputAutocapitalization(.never)
          #endif
        RelayChoice(title: "Authentication", symbol: "key", id: "mcp.authentication", selection: $auth,
                    options: [("none", "None"), ("oauth", "OAuth"), ("bearer", "Bearer token"),
                              ("headers", "Custom headers")]).relaySurface()
        if let label = plan["label"] as? String, !label.isEmpty {
          SecureField(label, text: $credential).autocorrectionDisabled().relayRow().relaySurface()
            #if os(iOS)
              .textInputAutocapitalization(.never)
            #endif
        }
      }
      Button(connecting ? "Connecting…" : "Connect") { Task { await connect() } }
        .accessibilityIdentifier("mcp.setup")
        .buttonStyle(RelayAction(primary: true))
        .disabled(model.busy || name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
          || (local ? !row.recipients.contains(server) : url?.scheme != "https" || url?.host?.isEmpty != false)
          || (plan["required"] as? Bool == true && credential.isEmpty))
    }.textFieldStyle(.plain).pickerStyle(.menu).disabled(connecting)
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
    connected()
  }
}

struct Widget: View {
  let model: Model
  let row: Row
  var inline: Row? = nil
  @State private var disconnect = false
  @State private var showingCall = false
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

  private var action: some View {
    Button { submitAction() } label: {
      if row.controlID == "disconnect" { Label(row.title, systemImage: "rectangle.portrait.and.arrow.right") }
      else if row.controlID == "refresh" { Label(row.title, systemImage: "arrow.clockwise") }
      else { Text(row.title) }
    }.accessibilityIdentifier(row.controlID)
      .confirmationDialog("Disconnect this server and remove bot access?", isPresented: $disconnect) {
        Button("Disconnect", role: .destructive) { submitAction(confirmed: true) }
      }
  }

  private var reply: some View {
    let (bot, status) = model.sender(of: row)
    let statuses = ["queued": "Thinking…", "running": "Thinking…", "waiting": "Waiting for approval",
                    "failed": "Couldn’t reply.", "cancelled": "Stopped"]
    return HStack(alignment: .top, spacing: 10) {
      Avatar(name: bot?.name ?? row.title, avatar: bot?.avatar, size: 32)
      VStack(alignment: .leading, spacing: 5) {
        if model.thread != bot?.id {
          Text(bot?.name ?? row.title).font(RelayTokens.font(.row))
        }
        if !row.detail.isEmpty { MessageText(model: model, text: row.detail, blocks: row.blocks) }
        HStack(alignment: .firstTextBaseline, spacing: 10) {
          if let status { Text(statuses[status] ?? status).foregroundStyle(RelayTokens.secondary) }
          if let inline { Widget(model: model, row: inline).fixedSize() }
        }
      }
    }
  }

  private var grant: some View {
    let modes = [("off", "Off"), ("ask", "Ask first")] + (row.selected ? [("auto", "Allow where safe")] : [])
    return RelayChoice(title: row.title, id: row.controlID,
                       selection: Binding(get: { row.detail }, set: { submitAction(mode: $0) }), options: modes)
  }

  @ViewBuilder var body: some View {
    switch row.kind {
    case "mine": MessageText(model: model, text: row.detail, mine: true)
    case "message": reply
    case "connectChatGPT": Button(row.title) { model.connectChatGPT() }.buttonStyle(RelayAction())
    case "call":
      VStack {
        Button { showingCall.toggle() } label: {
          RelayLabel(title: row.title, chevron: showingCall ? "chevron.up" : "chevron.down").relayRow()
        }.accessibilityIdentifier("expand." + row.controlID)
        if showingCall { Editor(model: model, row: row).id(row.draftKey) }
      }.relaySurface()
    case "grant": grant
    case "button": action.font(RelayTokens.font(15, weight: .semibold)).frame(minHeight: 32)
    case "mcp":
      action.buttonStyle(RelayAction(primary: row.command["approve"] as? Bool == true, danger: row.controlID == "disconnect"))
    case "heading": Text(row.title).relayCaption()
    case "info", "code":
      let detail = Text(verbatim: row.detail).font(row.kind == "code" ? .callout.monospaced() : RelayTokens.font(15))
        .textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
      VStack(alignment: .leading, spacing: 8) {
        if let summary = row.summary {
          if model.page != "inspect" { Text(row.title).font(RelayTokens.font(.row)) }
          DisclosureGroup(summary) {
            if model.page == "inspect" { Text(row.title).relayCaption() }
            detail
          }
        } else if model.page == "inspect" && row.kind == "code" {
          DisclosureGroup(row.title) { detail }
        } else {
          Text(row.title).relayCaption()
          detail
        }
      }.relayRow().padding(.vertical, 6).relaySurface()
    case "link", "manage", "toolEntry", "tile":
      Button { model.follow(row) } label: {
        RelayLabel(title: row.title, symbol: row.symbol, value: row.target == "approvals" ? "" : row.detail,
                   count: row.target == "approvals" ? model.screen?.pending ?? 0 : 0).relayRow()
      }.accessibilityIdentifier(row.target).accessibilityLabel(row.title).accessibilityValue(row.detail)
    default:
      if !row.field.isEmpty { Editor(model: model, row: row).id(row.draftKey) }
    }
  }
}

private struct BotProfile: View {
  let model: Model
  let bot: Bot
  let dismiss: () -> Void
  @State private var name: String
  @State private var avatar: String
  @State private var instructions: String
  @State private var selection: BotModel
  @State private var saving = false

  init(model: Model, bot: Bot, dismiss: @escaping () -> Void) {
    self.model = model
    self.bot = bot
    self.dismiss = dismiss
    _avatar = State(initialValue: bot.avatar ?? "")
    _name = State(initialValue: bot.name)
    _instructions = State(initialValue: bot.instructions ?? "")
    _selection = State(initialValue: BotModel(bot.model ?? ""))
  }

  private var fields: [String: Any] {
    ["kind": "profile", "action": ["botId": bot.id], "busy": saving, "avatar": avatar,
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
    VStack(spacing: 20) {
      BotFields(model: model, id: "bot.update", name: $name, avatar: $avatar, selection: $selection, instructions: $instructions)
      Button("Save changes", action: save).buttonStyle(RelayAction(primary: true))
        .disabled(!model.formReady(fields)).accessibilityIdentifier("bot.update")
    }.disabled(saving)
  }
}

private struct Rows: View {
  private struct Entry: Identifiable {
    let id: String
    let row: Row
    var adjacent: Row?
  }
  let model: Model
  let rows: [Row]
  private var entries: [Entry] {
    // Stable IDs keep a row's dialogs and disclosure with it when polling inserts rows above.
    var seen: [String: Int] = [:]
    var entries: [Entry] = []
    for row in rows {
      if let previous = entries.last, previous.adjacent == nil,
         (previous.row.kind == "message" && ["run.retry", "run.cancel"].contains(row.controlID)
          && row.command["runId"] as? String == previous.row.key) ||
         (previous.row.controlID == "decide" && row.controlID == "decide" && previous.row.key == row.key) {
        entries[entries.count - 1].adjacent = row
        continue
      }
      let count = seen[row.draftKey, default: 0]
      seen[row.draftKey] = count + 1
      entries.append(Entry(id: row.draftKey + "#\(count)", row: row))
    }
    return entries
  }
  var body: some View {
    ForEach(entries) { entry in
      if entry.row.controlID == "decide", let other = entry.adjacent {
        HStack(spacing: 12) {
          Widget(model: model, row: entry.row)
          Widget(model: model, row: other)
        }
      } else {
        Widget(model: model, row: entry.row, inline: entry.adjacent)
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
        }.font(RelayTokens.font(.reply)).padding(.horizontal, pageInset).padding(.top, 20)
          .frame(maxWidth: .infinity, alignment: .leading)
          .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { _ in follow(proxy) }
      }
      .defaultScrollAnchor(.bottom, for: .initialOffset)
      #if os(iOS)
      .simultaneousGesture(TapGesture().onEnded { dismissKeyboard() })
      .scrollDismissesKeyboard(.interactively)
      #endif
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
              .frame(width: 44, height: 44).relaySurface(22).contentShape(Circle())
          }.accessibilityLabel("Latest message").padding(.bottom, 6).transition(.opacity)
        }
      }
      .animation(.easeOut(duration: 0.2), value: following)
    }
  }
}

#if os(iOS)
  private let pageInset = RelayTokens.gutter
  @MainActor private func dismissKeyboard() {
    UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
  }
#else
  private let pageInset = RelayTokens.desktopInset
#endif

private struct Diagnostics: View {
  let model: Model
  @State private var server: [Diagnostic] = []
  @State private var refreshing = false
  @State private var failure: String?
  @State private var selected = ""
  @State private var refresh = 0

  var body: some View {
    VStack(alignment: .leading, spacing: 12) {
      HStack {
        Text("Last 24 hours").font(RelayTokens.font(.row))
        Spacer()
        Button("Refresh", systemImage: "arrow.clockwise") { refresh += 1 }
          .labelStyle(.iconOnly).disabled(refreshing).help("Refresh server events")
      }.relayRow().relaySurface()
      Text("Newest first. Device events stay on this device.").relayCaption()
      if refreshing { ProgressView("Refreshing server events…") }
      if let failure { Text(failure).foregroundStyle(RelayTokens.danger) }
      let feed = model.localEvents.map { ("Device", $0) } + server.map { ("Server", $0) }
      let order = try? clientStep("debug", ["event": "display", "dates": feed.map { $0.1.at },
        "now": Int(Date.now.timeIntervalSince1970 * 1000)])["indices"] as? [Int]
      let recent = (order ?? []).map { feed[$0] }
      let runs = recent.map { $0.1.run?.uuidString ?? "" }
      let choices = Set(runs).subtracting([""]).sorted()
      let active = choices.contains(selected) ? selected : ""
      if !choices.isEmpty {
        RelayChoice(title: "Run", id: "diagnostics.run", selection: Binding(get: { active }, set: { selected = $0 }),
                    options: [("", "All runs")] + choices.map { ($0, String($0.prefix(8))) }).relaySurface()
      }
      let visible = try? clientStep("debug", ["event": "filter", "runs": runs, "selected": active])["indices"] as? [Int]
      let events = (visible ?? []).map { recent[$0] }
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
          if let hint = event.hint(using: model.diagnosticHint) { Text(hint).foregroundStyle(RelayTokens.danger).font(.callout) }
          if let run = event.run {
            Text("Run \(run.uuidString.prefix(8))").font(.caption.monospaced())
          }
          if let attempt = event.attempt {
            Text("Attempt \(attempt.uuidString.prefix(8))").font(.caption.monospaced())
          }
        }
      }.frame(maxWidth: .infinity, alignment: .leading)
    }.task(id: refresh) {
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

private struct MessageRail: View {
  @Bindable var model: Model
  let screen: Screen
  @State private var searching = false
  @FocusState private var focused: Bool

  private func snippet(_ row: Row, match: String?) -> String {
    if let match { return match }
    if let draft = model.drafts[row.draftKey], !draft.isEmpty { return "Draft: " + draft }
    if let item = model.outbox.last(where: { $0.thread == row.key }) {
      return model.sending.contains(item.id) ? "Sending…" : "Not confirmed · Tap to retry"
    }
    if row.activity != nil { return row.detail }
    if row.recipients != [row.key] {
      return screen.bots.filter { row.recipients.contains($0.id) }.map(\.name).joined(separator: ", ")
    }
    return ""
  }

  private func room(_ row: Row, match: String?) -> some View {
    let detail = snippet(row, match: match)
    let bot = screen.bots.first { $0.id == row.key }
    return Button { model.follow(row) } label: {
      HStack(spacing: RelayTokens.control) {
        Avatar(name: row.title, avatar: bot?.avatar, size: 36)
        VStack(alignment: .leading, spacing: 3) {
          Text(row.title).font(RelayTokens.font(.row))
          if !detail.isEmpty { Text(detail).font(RelayTokens.font(14)).foregroundStyle(RelayTokens.secondary) }
        }.lineLimit(1)
        Spacer(minLength: 0)
      }.padding(12).contentShape(Rectangle())
        #if os(macOS)
        .background(row.selected ? RelayTokens.selected : Color.clear, in: RoundedRectangle(cornerRadius: RelayTokens.radius))
        #endif
    }.accessibilityAddTraits(row.selected ? .isSelected : [])
      .accessibilityLabel(row.title + (detail.isEmpty ? "" : ", " + detail))
  }

  var body: some View {
    let result = model.filtered(screen)
    VStack(spacing: 0) {
      HStack(spacing: 0) {
        Text("Messages").font(RelayTokens.font(.section)).accessibilityAddTraits(.isHeader)
        Spacer(minLength: 0)
        Button {
          searching.toggle()
          if !searching { model.search = "" }
        } label: {
          Image(systemName: searching ? "xmark" : "magnifyingglass").frame(width: 44, height: 44).contentShape(Rectangle())
        }.accessibilityLabel(searching ? "Close search" : "Search messages").keyboardShortcut("f").help("Search messages")
        Menu {
          Button("New bot", systemImage: "person.badge.plus") { model.open("new") }.keyboardShortcut("n")
          Button("New group", systemImage: "person.2") { model.open("group") }.disabled(screen.bots.isEmpty)
        } label: {
          Image(systemName: "plus").frame(width: 44, height: 44).contentShape(Rectangle())
        }.relayMenu().accessibilityLabel("New conversation").help("New conversation")
      }.font(.system(size: 19)).padding(.trailing, -10).padding(.horizontal, pageInset).frame(height: 64)
      if searching {
        TextField("Search messages", text: $model.search).textFieldStyle(.plain).autocorrectionDisabled()
          .accessibilityIdentifier("chat.search").focused($focused).onAppear { focused = true }
          .padding(.horizontal, 12).frame(minHeight: 44).relaySurface().padding(.horizontal, pageInset).padding(.bottom, 8)
      }
      ScrollView {
        LazyVStack(spacing: 4) {
          if screen.inbox.isEmpty { Rows(model: model, rows: screen.rows) }
          else if result.rooms.isEmpty { Text("No matches").foregroundStyle(RelayTokens.secondary).padding() }
          ForEach(result.rooms, id: \.key) { row in room(row, match: result.matches[row.key]) }
        }.padding(.horizontal, pageInset - 12)
      }
    }
  }
}

private struct Conversation: View {
  let model: Model
  let screen: Screen
  @Binding var profile: Bot?
  @State private var floor: CGFloat = 0

  private var back: some View {
    Button {
      if model.requestingApp { model.open("apps") } else { model.navigate(["event": "back"]) }
    } label: {
      Image(systemName: "chevron.left").frame(width: 44, height: 44).contentShape(Rectangle())
    }.accessibilityLabel(model.requestingApp ? "Apps" : "All conversations").padding(.leading, -12)
  }

  private var more: some View {
    Image(systemName: "ellipsis").frame(width: 44, height: 44).contentShape(Rectangle())
  }

  private var bar: some View {
    HStack(spacing: 4) {
      #if os(iOS)
        back
      #else
        if model.requestingApp { back }
      #endif
      Text(screen.title).lineLimit(1).accessibilityAddTraits(.isHeader)
      Spacer()
      if let bot = screen.bots.first(where: { $0.id == model.thread }) {
        Button { profile = bot } label: { more }.accessibilityLabel("Edit bot").help("Edit bot")
      } else if let room = screen.inbox.first(where: { $0.key == model.thread }) {
        Menu {
          ForEach(screen.bots.filter { room.recipients.contains($0.id) }) { bot in
            Button("Edit \(bot.name)") { profile = bot }
          }
        } label: { more }.relayMenu().accessibilityLabel("Edit bot").help("Edit bot")
      }
    }.font(RelayTokens.font(.section)).padding(.trailing, -10).padding(.horizontal, pageInset)
      #if os(macOS)
      .frame(height: 64)
      #else
      .frame(height: RelayTokens.header)
      #endif
  }

  private var footer: some View {
    VStack(spacing: 8) {
      if let credentials = model.credentials, let bot = screen.bots.first(where: { $0.id == model.thread }),
        let account = try? clientStep("accounts", ["event": "account", "apple": true,
          "provider": String(BotModel(bot.model ?? "").provider.prefix.dropLast()),
          "connected": credentials.connected, "listed": screen.rows.contains(where: { $0.kind == "connectChatGPT" })]),
        account["showLogin"] as? Bool == true {
        Button("Connect ChatGPT", systemImage: "person.crop.circle.badge.plus") { model.connectChatGPT() }
          .font(RelayTokens.font(.metadata)).frame(minHeight: 44)
      }
      if screen.pending > 0 {
        Button("Approvals (\(screen.pending))", systemImage: "checkmark.shield") { model.open("approvals") }
          .font(RelayTokens.font(.metadata)).frame(minHeight: 44)
      }
      if let composer = screen.rows.last, composer.kind == "compose" {
        Editor(model: model, row: composer).id(composer.key)
      }
    }.padding(.horizontal, pageInset).padding(.bottom, pageInset)
      .onGeometryChange(for: CGFloat.self) { $0.frame(in: .global).minY } action: { floor = $0 }
  }

  var body: some View {
    VStack(spacing: 0) {
      bar
      Divider()
      Chat(model: model, rows: screen.rows.filter { $0.kind != "compose" }, floor: floor)
      footer
    }.frame(maxWidth: .infinity, maxHeight: .infinity)
  }
}

struct NotificationSwitch: View {
  let title: String
  @Binding var enabled: Bool

  var body: some View {
    HStack(spacing: 8) {
      RelayLabel(title: title, symbol: "bell", chevron: nil).accessibilityHidden(true)
      Toggle(title, isOn: $enabled).labelsHidden().toggleStyle(.switch)
        .accessibilityLabel(title).accessibilityIdentifier("notification.settings")
    }
  }
}

private struct MenuRows: View {
  let model: Model
  let rows: [Row]

  @ViewBuilder var body: some View {
    if !rows.isEmpty {
      VStack(spacing: 0) {
        ForEach(rows.indices, id: \.self) { i in
          let row = rows[i]
          if i > 0 { Divider().padding(.leading, row.symbol == nil ? 16 : 50) }
          switch row.target {
          case "notifications":
            #if os(macOS)
              NotificationSwitch(title: row.title, enabled: Binding(get: { model.alerts.enabled }, set: { _ in
                Task { await model.alerts.toggle(model: model) }
              })).relayRow().accessibilityHint("Task completion alerts while Relay is open")
            #elseif RELAY_ACCESS
              NotificationSettings(model: model, title: row.title).relayRow()
            #else
              EmptyView()
            #endif
          case "accounts", "diagnostics":
            Button {
              if row.target == "accounts" { model.showingAccounts = true } else { model.showingDiagnostics = true }
            } label: { RelayLabel(title: row.title, symbol: row.symbol).relayRow() }
              .accessibilityIdentifier(row.target == "accounts" ? "account.manage" : row.target)
          default: Widget(model: model, row: row)
          }
        }
      }.relaySurface()
    }
  }
}

private struct MemoryPage: View {
  let model: Model
  let screen: Screen

  private func memory(_ row: Row) -> some View {
    let actions = screen.rows.filter { $0.command["memoryId"] as? String == row.key }
    let readers = actions.filter { $0.controlID == "memory.revoke" }.compactMap { action in
      screen.bots.first { $0.id == action.command["botId"] as? String }?.name
    }
    return HStack(spacing: 8) {
      Text(verbatim: row.detail).textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
      Spacer(minLength: 0)
      if !readers.isEmpty {
        Text(readers.joined(separator: ", ")).font(RelayTokens.font(.metadata))
          .foregroundStyle(RelayTokens.secondary).lineLimit(1)
      }
      if !actions.isEmpty {
        Menu {
          ForEach(actions.indices, id: \.self) { i in Widget(model: model, row: actions[i]) }
        } label: {
          Image(systemName: "ellipsis").frame(width: 44, height: 44).contentShape(Rectangle())
        }.relayMenu().accessibilityLabel("Manage memory").accessibilityValue(row.title)
          .accessibilityIdentifier("memory.more").padding(.trailing, -10)
      }
    }.relayRow()
  }

  @ViewBuilder var body: some View {
    if let input = screen.rows.first(where: { $0.kind == "input" }), let id = input.command["botId"] as? String {
      RelayChoice(title: "Bot", symbol: "person", id: "memory.bot", selection: Binding(get: { id }, set: { value in
        model.memoryBot = value
        do { try model.render() } catch { model.notice = error.localizedDescription }
      }), options: screen.bots.map { ($0.id, $0.name) }).relaySurface()
      Editor(model: model, row: input).id(input.draftKey)
      let memories = screen.rows.filter { $0.kind == "message" }
      if !memories.isEmpty {
        VStack(spacing: 8) {
          Text("Memories").relayCaption()
          VStack(spacing: 0) {
            ForEach(memories, id: \.key) { row in
              if row.key != memories.first?.key { Divider().padding(.leading, 16) }
              memory(row)
            }
          }.relaySurface()
        }
      }
    } else { Rows(model: model, rows: screen.rows) }
  }
}

struct Root: View {
  @Environment(\.scenePhase) private var phase
  @State private var profile: Bot?
  @State private var confirmSignOut = false
  @State private var addingConnection = false

  private func closeDetail() {
    profile = nil
    addingConnection = false
    model.showingAccounts = false
    model.showingDiagnostics = false
  }

  private func goBack() {
    if profile != nil || addingConnection || model.showingAccounts || model.showingDiagnostics { closeDetail() }
    else if model.requestingApp { model.open("apps") }
    else { model.navigate(["event": "back"]) }
  }

  private func tab(_ section: String, _ name: String, _ symbol: String) -> some View {
    let on = model.section == section
    let pending = section == "settings" ? model.screen?.pending ?? 0 : 0
    return Button {
      closeDetail()
      model.navigate(["event": "tab", "target": section])
    } label: {
      Image(systemName: symbol).font(.system(size: 20, weight: .medium))
        .foregroundStyle(on ? RelayTokens.foreground : RelayTokens.secondary)
        .frame(width: 48, height: 44)
        .background(on ? RelayTokens.selected : Color.clear, in: Capsule())
        .overlay(alignment: .topTrailing) {
          if pending > 0 { Circle().fill(RelayTokens.accent).frame(width: 7, height: 7).padding(6) }
        }.contentShape(Rectangle())
    }.accessibilityLabel(name).help(name).accessibilityAddTraits(on ? .isSelected : [])
      .accessibilityValue(pending > 0 ? "\(pending) pending approvals" : "")
  }

  private var header: some View {
    ZStack {
      HStack(spacing: 10) {
        RelayMark()
        #if os(macOS)
          Text("Relay").font(RelayTokens.font(23, weight: .bold)).tracking(-0.8)
        #endif
        Spacer()
        tab("settings", "Settings", "gearshape").keyboardShortcut(",").padding(.trailing, -10)
      }
      HStack(spacing: 6) {
        tab("chat", "Messages", "bubble.left").keyboardShortcut("1")
        tab("apps", "Apps", "square.grid.2x2").keyboardShortcut("2")
      }
    }.padding(.horizontal, pageInset).frame(height: RelayTokens.header)
  }

  private func backButton(_ caption: String) -> some View {
    Button(action: goBack) {
      HStack(spacing: 5) {
        Image(systemName: "chevron.left").font(.system(size: 13, weight: .semibold))
        Text(caption).font(RelayTokens.font(15, weight: .medium))
      }.frame(minHeight: 44).contentShape(Rectangle())
    }.foregroundStyle(RelayTokens.secondary).accessibilityIdentifier("Back").keyboardShortcut("[")
  }

  private func page<Content: View>(_ title: String, back: String? = nil, editor: Bool = false,
                                   @ViewBuilder content: () -> Content) -> some View {
    ScrollView {
      VStack(alignment: .leading, spacing: 20) {
        if editor {
          ZStack {
            HStack { backButton(back ?? "Messages"); Spacer() }
            Text(title).font(RelayTokens.font(.section)).accessibilityAddTraits(.isHeader)
          }
        } else {
          VStack(alignment: .leading, spacing: 8) {
            if let back { backButton(back) }
            Text(title).font(RelayTokens.font(.title)).tracking(-1.2).accessibilityAddTraits(.isHeader)
          }
        }
        content()
      }.frame(maxWidth: 520, alignment: .leading).padding(.horizontal, pageInset)
        .padding(.vertical, pageInset).frame(maxWidth: .infinity)
    }.scrollDismissesKeyboard(.interactively).id(title)
  }

  @ViewBuilder private var settings: some View {
    let rows = model.screen?.rows ?? []
    ForEach(rows.indices, id: \.self) { i in
      if rows[i].kind == "heading" {
        let items = rows.dropFirst(i + 1).prefix { $0.kind != "heading" && $0.target != "signout" }
        VStack(spacing: 8) {
          Text(rows[i].title).relayCaption()
          MenuRows(model: model, rows: Array(items))
        }
      }
    }
    // Keep account recovery and sign-out reachable even before a snapshot loads.
    if model.screen == nil {
      Button("Accounts") { model.showingAccounts = true }.buttonStyle(RelayAction())
      Button("Diagnostics") { model.showingDiagnostics = true }.buttonStyle(RelayAction())
    }
    #if RELAY_ACCESS
      if rows.contains(where: { $0.target == "signout" }) || model.screen == nil {
        Button("Sign out", systemImage: "rectangle.portrait.and.arrow.right") { confirmSignOut = true }
          .buttonStyle(RelayAction(danger: true)).accessibilityIdentifier("account.logout")
          .confirmationDialog("Sign out of Relay?", isPresented: $confirmSignOut, titleVisibility: .visible) {
            Button("Sign out", role: .destructive, action: signOut)
          } message: { Text("Unsent drafts on this device will be lost.") }
      }
    #endif
  }

  @ViewBuilder private func connections(_ screen: Screen) -> some View {
    let rows = model.filtered(screen).rows
    let list = rows.filter { ["manage", "toolEntry", "grant"].contains($0.kind) }
    let tools = model.page == "inspect" && model.tool.isEmpty
    if tools {
      TextField("Search tools", text: $model.toolSearch).textFieldStyle(.plain).autocorrectionDisabled()
        .accessibilityIdentifier("tool.search").padding(.horizontal, 16).frame(minHeight: 48).relaySurface()
    }
    if let heading = rows.first(where: { $0.kind == "heading" }) {
      VStack(spacing: 8) {
        Text(heading.title).relayCaption()
        MenuRows(model: model, rows: list)
        if tools && list.isEmpty { Text(model.toolSearch.isEmpty ? "No tools" : "No matches").relayCaption() }
      }
    }
    Rows(model: model, rows: rows.filter { !["heading", "setup", "manage", "toolEntry", "grant"].contains($0.kind) })
    if let setup = rows.first(where: { $0.kind == "setup" }) {
      Button(setup.title, systemImage: "plus") { addingConnection = true }.buttonStyle(RelayAction())
        .accessibilityIdentifier("connection.add")
    }
  }

  private var backLabel: String {
    if model.back.hasPrefix("#inspect/") { return "Tools" }
    if model.back == "#connections" { return "Connections" }
    if model.back == "#inbox" { return "Messages" }
    return "Settings"
  }

  @ViewBuilder private func content(_ screen: Screen) -> some View {
    switch model.page {
    case "chat", "inbox":
      #if os(macOS)
        HStack(spacing: 0) {
          MessageRail(model: model, screen: screen).frame(width: 268).background(RelayTokens.surface.opacity(0.35))
          Divider()
          if screen.inbox.isEmpty { Spacer() }
          else { Conversation(model: model, screen: screen, profile: $profile).id(model.thread) }
        }
      #else
        if model.page == "inbox" || screen.inbox.isEmpty { MessageRail(model: model, screen: screen) }
        else { Conversation(model: model, screen: screen, profile: $profile).id(model.thread) }
      #endif
    case "apps":
      if let request = screen.rows.first(where: { $0.target == "request" }) {
        VStack(spacing: 16) {
          Text(request.detail).foregroundStyle(RelayTokens.secondary)
          Button(request.title, systemImage: "bubble.left") { model.follow(request) }
            .buttonStyle(RelayAction()).frame(width: 200).accessibilityIdentifier("app.request")
        }.padding(.bottom, 80)
      }
    case "new", "group":
      page(screen.title, back: model.requestingApp ? "Apps" : "Messages", editor: true) {
        Rows(model: model, rows: screen.rows)
      }
    case "memory": page(screen.title, back: backLabel) { MemoryPage(model: model, screen: screen) }
    case "connections", "inspect":
      if addingConnection, let setup = screen.rows.first(where: { $0.kind == "setup" }) {
        page(setup.title, back: "Connections") { MCPSetup(model: model, row: setup) { addingConnection = false } }
      } else {
        page(screen.title, back: backLabel) { connections(screen) }
      }
    default: page(screen.title, back: backLabel) { Rows(model: model, rows: screen.rows) }
    }
  }

  private var workspace: some View {
    VStack(spacing: 0) {
      header
      Divider()
      if !model.notice.isEmpty {
        Text(model.notice).font(RelayTokens.font(.metadata)).padding(8).textSelection(.enabled)
      }
      Group {
        if let profile {
          page("Edit bot", editor: true) { BotProfile(model: model, bot: profile) { self.profile = nil } }
        } else if model.showingAccounts {
          page("Accounts", back: "Settings") { WorkspaceAccounts(model: model) }
        } else if model.showingDiagnostics {
          page("Diagnostics", back: "Settings") { Diagnostics(model: model) }
        } else if model.page == "settings" {
          page("Settings") { settings }
        } else if let screen = model.screen {
          content(screen)
        } else { ProgressView().accessibilityLabel("Loading") }
      }.frame(maxWidth: .infinity, maxHeight: .infinity)
    }.background(RelayTokens.background).foregroundStyle(RelayTokens.foreground)
      .font(RelayTokens.font(16)).buttonStyle(.plain).tint(RelayTokens.accent).contentShape(Rectangle())
  }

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
    workspace
      #if os(iOS)
      .simultaneousGesture(DragGesture().onEnded { drag in
        let delta = drag.translation
        guard drag.startLocation.x <= 24, delta.width >= 80, delta.width > abs(delta.height) * 2 else { return }
        goBack()
      })
      #endif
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
      .task(id: phase) { if phase == .active { await model.refreshCredential() } }
      #if !RELAY_ACCESS
        .sheet(isPresented: $model.connecting) { ChatGPTLogin(model: model) }
      #endif
      .task(id: syncing) {
        guard syncing else { return }
        await model.poll()
      }
  }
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
