import SwiftUI

struct Bot: Decodable, Identifiable { let id, name: String }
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
  let kind, title, detail, target, key, field: String
  let selected: Bool
  let action: [String: Argument]
  let recipients: [String]
  var command: [String: Any] { action.mapValues(\.value) }
  var draftKey: String { kind + ":" + key + ":" + title }
}
struct Screen: Decodable {
  let title: String
  let inbox, rows: [Row]
  let bots: [Bot]
  let pending: Int
}

@MainActor @Observable final class Model {
  #if RELAY_ACCESS
    let access: WorkspaceAccess
    var base: String { access.origin.absoluteString }
    init(access: WorkspaceAccess) { self.access = access }
  #else
    let base = ProcessInfo.processInfo.environment["RELAY_URL"] ?? "http://localhost:8787"
  #endif
  private var state: [String: Any] = [:]
  private var busy = false
  var screen: Screen?
  var page = ProcessInfo.processInfo.environment["RELAY_PAGE"] ?? "chat"
  var thread = "scout"
  var connection = ""
  var tool = ""
  var drafts: [String: String] = [:]
  var notice = ""
  var search = ""
  func open(_ route: String, _ id: String? = nil, tool: String = "") {
    search = ""
    page = route
    if route == "chat", let id { thread = id }
    connection = route == "inspect" ? id ?? "" : ""
    self.tool = tool
    do { try render() } catch { notice = error.localizedDescription }
  }
  func render() throws {
    guard !state.isEmpty else { return }
    let data = try JSONSerialization.data(withJSONObject: [
      "state": state, "page": page, "thread": thread, "connection": connection, "tool": tool,
    ])
    var buffer = [UInt8](repeating: 0, count: max(16384, data.count * 2))
    let used = try data.withUnsafeBytes { bytes -> Int in
      let input = bytes.bindMemory(to: UInt8.self).baseAddress
      while true {
        let size = Int(relay_view(input, data.count, &buffer, buffer.count))
        guard size > 0 else { throw URLError(.cannotParseResponse) }
        if size <= buffer.count { return size }
        buffer = [UInt8](repeating: 0, count: size)
      }
    }
    screen = try JSONDecoder().decode(Screen.self, from: Data(buffer.prefix(used)))
  }
  @discardableResult func sync(_ command: [String: Any]? = nil, mcp: Bool = false) async -> Bool {
    if busy { return false }
    busy = command != nil
    defer { if command != nil { busy = false } }
    let since = (state["revision"] as? Int).map { "?since=\($0)" } ?? ""
    do {
      let path = mcp ? "/api/mcp" : command == nil ? "/api/state" + since : "/api/command"
      guard let url = URL(string: base + path),
        url.scheme == "https" || ["localhost", "127.0.0.1"].contains(url.host)
      else { throw URLError(.badURL) }
      var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData)
      #if !RELAY_ACCESS
        if let token = ProcessInfo.processInfo.environment["RELAY_TOKEN"] {
          req.setValue("Bearer " + token, forHTTPHeaderField: "Authorization")
        }
      #endif
      if let command {
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try JSONSerialization.data(withJSONObject: command)
      }
      #if RELAY_ACCESS
        let (data, response) = try await access.data(for: req)
      #else
        let (data, response) = try await URLSession.shared.data(for: req)
      #endif
      let code = (response as? HTTPURLResponse)?.statusCode
      if code == 204 { return true }
      if code == 401 || (command == nil && code == 403) {
        state = [:]
        screen = nil
        drafts.removeAll()
        throw URLError(.userAuthenticationRequired)
      }
      if mcp, let code, (200...299).contains(code) {
        busy = false
        notice = ""
        if command?["type"] as? String == "disconnect" { open("connections") }
        if command?["type"] as? String == "call" { open("approvals") }
        await sync()
        return true
      }
      guard let next = try JSONSerialization.jsonObject(with: data) as? [String: Any],
        let revision = next["revision"] as? Int, code == 200
      else {
        notice =
          (try? JSONDecoder().decode([String: String].self, from: data))?["error"]
          ?? "Unable to sync"
        return false
      }
      if revision > (state["revision"] as? Int ?? -1) {
        state = next
        try render()
      }
      if command != nil || since.isEmpty { notice = "" }
      return true
    } catch {
      notice = error.localizedDescription
      return false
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

struct Editor: View {
  let model: Model
  let row: Row
  @State var amount = ""
  @State var recipient = ""
  @State var members = Set<String>()
  var body: some View {
    let text = Binding(
      get: { model.drafts[row.draftKey] ?? row.detail }, set: { model.drafts[row.draftKey] = $0 })
    VStack(alignment: .leading) {
      if row.kind == "group" {
        ForEach(model.screen?.bots ?? []) { bot in
          Toggle(
            bot.name,
            isOn: Binding(
              get: { members.contains(bot.id) },
              set: { on in
                if on { members.insert(bot.id) } else { members.remove(bot.id) }
              }))
        }
      }
      if row.recipients.count > 1 {
        Picker("Reply from", selection: $recipient) {
          ForEach(row.recipients, id: \.self) { id in
            Text(model.screen?.bots.first { $0.id == id }?.name ?? id).tag(id)
          }
        }.onAppear { recipient = row.recipients[0] }
      }
      HStack {
        if row.kind == "call" {
          TextEditor(text: text).font(.body.monospaced()).frame(height: 72)
            .accessibilityLabel("JSON arguments · " + row.title)
        } else if row.kind == "editor" {
          TextEditor(text: text).frame(minHeight: 220).accessibilityLabel(row.title)
        } else {
          TextField(row.title, text: text, axis: .vertical).lineLimit(1...6).textFieldStyle(.plain)
        }
        if row.kind == "cost" { TextField("Amount", text: $amount).frame(width: 80) }
        Button(row.kind == "call" ? row.title : row.kind == "compose" ? "Send" : row.kind == "editor" ? "Save" : "Add") {
          var cmd = row.command
          let value = text.wrappedValue
          cmd[row.field] = value
          if row.kind == "call" {
            guard let args = try? JSONSerialization.jsonObject(with: Data(value.utf8)) as? [String: Any] else {
              model.notice = "Arguments must be a JSON object."
              return
            }
            cmd[row.field] = args
          }
          if row.kind == "cost" {
            guard let cost = Double(amount), cost > 0 else {
              model.notice = "Enter a positive amount"
              return
            }
            cmd["cost"] = cost
          }
          if row.kind == "group" { cmd["botIds"] = Array(members) }
          if !recipient.isEmpty { cmd["botId"] = recipient }
          Task {
            if await model.sync(cmd, mcp: row.kind == "call"), model.drafts[row.draftKey] == value {
              model.drafts[row.draftKey] = nil
              amount = ""
            }
          }
        }.padding(.horizontal, 12).padding(.vertical, 6).foregroundStyle(.black)
          .background(.white, in: RoundedRectangle(cornerRadius: 8))
          .opacity(row.kind != "editor" && text.wrappedValue.isEmpty ? 0.55 : 1)
          .disabled(
            row.kind != "editor"
              && text.wrappedValue.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
      }
    }.padding(12).background(.white.opacity(0.07), in: RoundedRectangle(cornerRadius: 12))
  }
}

struct Widget: View {
  let model: Model
  let row: Row
  @State private var disconnect = false
  #if os(macOS)
    private static let coast = Bundle.main.url(forResource: "coast", withExtension: "png")
      .flatMap(NSImage.init(contentsOf:)).map(Image.init(nsImage:))
  #else
    private static let coast: Image? = Image("coast")
  #endif
  var body: some View {
    if !row.field.isEmpty {
      Editor(model: model, row: row).id(row.draftKey)
    } else if row.kind == "setup" {
      if let url = URL(string: model.base + "/#connections") {
        Link("Connect a server in your browser ↗", destination: url)
      }
    } else if row.kind == "grant" {
      Picker(row.title, selection: Binding(get: { row.detail }, set: { mode in
        var cmd = row.command
        cmd["mode"] = mode
        Task { await model.sync(cmd, mcp: true) }
      })) {
        Text("Off").tag("off")
        Text("Ask every time").tag("ask")
        if row.selected { Text("Run automatically").tag("auto") }
      }.pickerStyle(.segmented).grayscale(1)
    } else if row.kind == "info" || row.kind == "code" {
      VStack(alignment: .leading, spacing: 6) {
        Text(row.title).font(.headline)
        Text(verbatim: row.detail).font(row.kind == "code" ? .body.monospaced() : .body)
          .textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
      }.padding(12).frame(maxWidth: .infinity, alignment: .leading)
        .background(.white.opacity(0.05), in: RoundedRectangle(cornerRadius: 9))
    } else if row.kind == "mine" {
      Text(row.detail).textSelection(.enabled).padding(12).background(
        .white.opacity(0.1), in: RoundedRectangle(cornerRadius: 14)
      ).frame(maxWidth: .infinity, alignment: .trailing)
    } else if row.kind == "message" {
      HStack(alignment: .top, spacing: 12) {
        Avatar(name: row.title)
        VStack(alignment: .leading, spacing: 6) {
          Text(row.title).bold()
          Text(row.detail).textSelection(.enabled)
        }
      }
    } else if row.kind == "hero" || row.kind == "poster" {
      Button {
        if !row.target.isEmpty { model.open(row.target) }
      } label: {
        VStack(alignment: .leading, spacing: 8) {
          Text(row.title).font(.largeTitle.bold())
          Text(row.detail)
        }.padding().frame(maxWidth: .infinity, minHeight: 185, alignment: .leading)
          .background {
            Self.coast?.resizable().interpolation(.none).scaledToFill().overlay(
              LinearGradient(colors: [.black, .clear], startPoint: .leading, endPoint: .trailing))
          }
          .clipShape(RoundedRectangle(cornerRadius: 14))
      }
    } else if row.kind == "heading" || row.kind == "amount" {
      HStack {
        Text(row.title).font(.headline)
        Spacer()
        Text(row.detail).foregroundStyle(.secondary)
      }
    } else {
      Button {
        if row.kind == "thread" {
          model.open("chat", row.key)
        } else if row.target == "inspect" {
          model.open("inspect", row.key, tool: row.kind == "toolEntry" ? row.title : "")
        } else if !row.target.isEmpty {
          model.open(row.target)
        } else if row.kind == "fixture" {
          Task { await model.sync(["type": "connect", "name": "Demo tools", "target": ["type": "fixture"]], mcp: true) }
        } else if row.command["type"] as? String == "disconnect" {
          disconnect = true
        } else {
          Task { await model.sync(row.command, mcp: row.kind == "mcp") }
        }
      } label: {
        HStack(spacing: 10) {
          if row.kind == "thread" { Avatar(name: row.title) }
          if row.kind == "tile" {
            Image(
              systemName: [
                "trip": "mountain.2", "pack": "checklist", "expenses": "wallet.pass",
                "notes": "book",
              ][row.target] ?? "square"
            ).font(.title2)
          }
          if row.kind == "check" || row.kind == "choice" {
            Image(systemName: row.selected ? "checkmark.square.fill" : "square")
          }
          VStack(alignment: .leading, spacing: 4) {
            Text(row.title).fontWeight(.medium)
            if !row.detail.isEmpty { Text(row.detail).foregroundStyle(.secondary).lineLimit(1) }
          }
          if !row.target.isEmpty {
            Spacer()
            Image(systemName: "arrow.up.right")
          }
        }.padding(12).frame(maxWidth: .infinity, alignment: .leading)
          .background(
            .white.opacity(row.selected ? 0.12 : 0.04), in: RoundedRectangle(cornerRadius: 9))
      }.accessibilityAddTraits(row.selected ? .isSelected : [])
        .confirmationDialog("Disconnect this server and remove bot access?", isPresented: $disconnect) {
          Button("Disconnect", role: .destructive) { Task { await model.sync(row.command, mcp: true) } }
        }
    }
  }
}

struct Root: View {
  #if RELAY_ACCESS
    @State var model: Model
  #else
    @State var model = Model()
  #endif
  var body: some View {
    VStack(spacing: 0) {
      HStack(spacing: 20) {
        Text("Relay").font(.title2.bold())
        Spacer()
        Button("Messages") { model.open("chat") }
        Button("Apps") { model.open("apps") }
        Button("Approvals \(model.screen?.pending ?? 0)") { model.open("approvals") }
      }.padding()
      Divider()
      if !model.notice.isEmpty { Text(model.notice).padding() }
      if let screen = model.screen {
        HStack(spacing: 0) {
          #if os(macOS)
            if ["chat", "new", "memory", "approvals"].contains(model.page) {
              VStack {
                HStack {
                  Text("Messages").font(.title2.bold())
                  Spacer()
                  Button("＋") { model.open("new") }.accessibilityLabel("New conversation")
                }
                TextField("Search conversations", text: $model.search).textFieldStyle(
                  .roundedBorder)
                ScrollView {
                  ForEach(
                    screen.inbox.filter {
                      model.search.isEmpty
                        || ($0.title + $0.detail).localizedCaseInsensitiveContains(model.search)
                    }, id: \.key
                  ) { row in Widget(model: model, row: row) }
                }
                Button("Private memory ↗") { model.open("memory") }
              }.padding().frame(width: 270).background(.white.opacity(0.025))
              Divider()
            }
          #endif
          VStack(alignment: .leading, spacing: 16) {
            HStack {
              if ["trip", "expenses", "pack", "notes", "connections", "inspect"].contains(model.page) {
                Button("← Apps") { model.open("apps") }
              }
              Text(screen.title).font(.title.bold())
              Spacer()
              if model.page == "apps" {
                TextField("Find an app", text: $model.search).frame(maxWidth: 170)
              }
              if let tool = screen.rows.first(where: { $0.kind == "tool" }) {
                Button(tool.title) { Task { await model.sync(tool.command) } }.foregroundStyle(
                  .secondary)
              }
            }
            ScrollView {
              VStack(alignment: .leading, spacing: 14) {
                ForEach(screen.rows.indices, id: \.self) { i in
                  let row = screen.rows[i]
                  if !["tool", "compose", "remove", "tile"].contains(row.kind)
                    && (model.page != "apps" || model.search.isEmpty || (row.kind == "manage" && row.title.localizedCaseInsensitiveContains(model.search)))
                  {
                    HStack {
                      Widget(model: model, row: row)
                      if i + 1 < screen.rows.count, screen.rows[i + 1].kind == "remove" {
                        let remove = screen.rows[i + 1]
                        Button {
                          Task { await model.sync(remove.command) }
                        } label: {
                          Image(systemName: "xmark").padding(10)
                        }.accessibilityLabel(remove.title)
                      }
                    }
                  }
                }
                LazyVGrid(columns: [GridItem(.adaptive(minimum: 190))]) {
                  ForEach(
                    screen.rows.filter {
                      $0.kind == "tile"
                        && (model.search.isEmpty
                          || $0.title.localizedCaseInsensitiveContains(model.search))
                    }, id: \.target
                  ) { row in
                    Widget(model: model, row: row)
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
        Spacer()
        ProgressView()
        Spacer()
      }
    }.background(Color(white: 0.045)).preferredColorScheme(.dark).buttonStyle(.plain)
      .task {
        while !Task.isCancelled {
          await model.sync()
          try? await Task.sleep(for: .seconds(1.2))
        }
      }
  }
}

@main struct Relay: App {
  var body: some Scene {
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
  }
}
