import Foundation

// Hold the POST until the driver either exits abruptly or delivers a receipt by GET.
private final class Peer: URLProtocol {
  static let (posts, send) = AsyncStream<Peer>.makeStream()
  static var receipt = ""
  override class func canInit(with request: URLRequest) -> Bool { true }
  override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
  override func stopLoading() {}
  override func startLoading() {
    if request.httpMethod == "POST" {
      Peer.send.yield(self)
      return
    }
    precondition(request.url?.path == "/api/state" && !Peer.receipt.isEmpty)
    let snapshot: [String: Any] = ["revision": 4, "bots": [], "threads": [], "runs": [], "pack": [],
      "camps": [], "campId": "", "expenses": [], "note": "", "memories": [], "approvals": [],
      "messages": [["id": "m", "threadId": "room", "author": "user", "text": "", "clientId": Peer.receipt]]]
    let response = HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil,
      headerFields: ["Content-Type": "application/json"])!
    client!.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
    client!.urlProtocol(self, didLoad: try! JSONSerialization.data(withJSONObject: snapshot))
    client!.urlProtocolDidFinishLoading(self)
  }
}

@main struct OutboxReplay {
  @MainActor static func main() async throws {
    alarm(30)
    let home = URL(filePath: ProcessInfo.processInfo.environment["CFFIXED_USER_HOME"]!).resolvingSymlinksInPath()
    precondition(URL.applicationSupportDirectory.resolvingSymlinksInPath().path.hasPrefix(home.path + "/"))
    let origin = URL(string: "https://outbox.invalid")!
    let config = URLSessionConfiguration.ephemeral
    config.protocolClasses = [Peer.self]
    let cookie = HTTPCookie(properties: [.name: "fixture", .value: "fixture", .domain: origin.host!, .path: "/"])!
    let model = Model(access: WorkspaceAccess(origin: origin, cookie: cookie, config: config))
    let phase = CommandLine.arguments[1]
    let file = ["name": "note.txt", "type": "text/plain", "data": "YWJj"]
    let action = ["type": "message.send", "threadId": "room", "botId": "bot", "text": ""]
    let key = "compose:room"
    let receipt = home.appending(path: "receipt")
    if phase == "verify" {
      precondition(model.outbox.isEmpty && model.drafts[key] == "edited" && model.attachments.isEmpty)
      print("Apple outbox: blocked send, recovery, restart, retry without storage and late callback passed")
      return
    }
    // Fail atomic replacements without damaging the previous file or lowering the hard limit.
    func blockWrites() -> rlimit {
      signal(SIGXFSZ, SIG_IGN)
      var original = rlimit()
      precondition(getrlimit(RLIMIT_FSIZE, &original) == 0)
      var limit = rlimit(rlim_cur: 1, rlim_max: original.rlim_max)
      precondition(setrlimit(RLIMIT_FSIZE, &limit) == 0)
      return original
    }
    if phase == "queue" {
      precondition(model.outbox.isEmpty)
      model.attachments["room"] = file
      var original = blockWrites()
      model.enqueue(action, composing: true)
      precondition(model.sending.isEmpty && model.outbox.isEmpty && model.attachments["room"] == file)
      precondition(model.notice.contains("storage"))
      let previous = SavedDrafts.load()
      precondition(previous.outbox.isEmpty && previous.attachments["room"] == file)
      precondition(setrlimit(RLIMIT_FSIZE, &original) == 0)
      model.enqueue(action, composing: true)
      precondition(model.notice.isEmpty && model.attachments.isEmpty && model.outbox.count == 1)
      let committed = SavedDrafts.load()
      precondition(committed.attachments.isEmpty && committed.outbox.map(\.id) == [model.outbox[0].id])
      try model.outbox[0].id.write(to: receipt, atomically: true, encoding: .utf8)
    } else {
      let id = try String(contentsOf: receipt, encoding: .utf8)
      precondition(model.sending.isEmpty && model.attachments.isEmpty && model.outbox.count == 1)
      let item = model.outbox[0]
      precondition(item.id == id && item.action == action && item.attachment == file && item.thread == "room")
      precondition(model.drafts[key] == nil)
      if phase == "retry" {
        _ = blockWrites()
        model.drafts[key] = "volatile"
        model.attachments["room"] = file
        var edited = action
        edited["text"] = "volatile"
        model.enqueue(edited, composing: true)
        precondition(model.sending.isEmpty && model.outbox.map(\.id) == [id])
        precondition(model.drafts[key] == "volatile" && model.attachments["room"] == file)
        model.enqueue(["type": "run.retry", "runId": "volatile"])
        precondition(model.sending.isEmpty && model.outbox.map(\.id) == [id])
      }
      model.enqueue(item.action, retryID: item.id)
    }
    var posts = Peer.posts.makeAsyncIterator()
    let post = await posts.next()!
    let id = model.outbox[0].id
    precondition(model.sending == [id] && post.request.url?.path == "/api/command")
    let body: Any
    if let data = post.request.httpBody { body = try JSONSerialization.jsonObject(with: data) }
    else {
      let stream = post.request.httpBodyStream!
      stream.open()
      defer { stream.close() }
      body = try JSONSerialization.jsonObject(with: stream)
    }
    let sent = body as! [String: Any]
    precondition(sent["clientId"] as? String == id && sent["attachment"] as? [String: String] == file)
    if phase == "queue" { _exit(0) } // No reply or lifecycle hooks.
    if phase == "retry" {
      precondition(model.drafts[key] == "volatile" && model.attachments["room"] == file)
      _exit(0)
    }
    precondition(phase == "settle")
    model.drafts[key] = "edited"
    Peer.receipt = id
    let ok = await model.sync()
    precondition(ok && model.outbox.isEmpty && model.sending == [id])
    post.client!.urlProtocol(post, didFailWithError: URLError(.networkConnectionLost))
    while !model.sending.isEmpty { await Task.yield() }
    precondition(model.outbox.isEmpty && model.drafts[key] == "edited")
    _exit(0)
  }
}
