import AVFoundation
import ImageIO
import PhotosUI
import Speech
import SwiftUI
import UniformTypeIdentifiers

struct ChatExtras: View {
  let model: Model
  let thread: String
  @Binding var photo: PhotosPickerItem?
  @Binding var file: URL?
  let voice: Dictation
  @Environment(\.scenePhase) private var phase
  @State private var showPhotos = false
  @State private var showFiles = false

  var body: some View {
    HStack(spacing: 0) {
      if voice.active {
        Button(action: voice.cancel) {
          Image(systemName: "xmark").frame(width: 44, height: 44)
        }.accessibilityLabel("Cancel dictation")
        if voice.listening {
          Button(action: voice.stop) {
            Image(systemName: "stop.circle.fill").font(.title2).frame(width: 44, height: 44)
          }.accessibilityLabel("Stop and insert dictation")
        } else {
          ProgressView().frame(width: 44, height: 44).accessibilityLabel("Dictation")
        }
      } else if photo != nil || file != nil {
        Button { apply(["event": "cancelImport"]) } label: {
          ZStack {
            ProgressView().controlSize(.large)
            Image(systemName: "xmark").font(.caption2)
          }.frame(width: 44, height: 44)
        }.accessibilityLabel("Cancel attachment")
      } else {
        Menu {
          if model.attachments[thread] == nil {
            Button("Photo", systemImage: "photo") { showPhotos = true }
            Button("Text file", systemImage: "doc.plaintext") { showFiles = true }
          }
          Button("Dictate", systemImage: "mic") { voice.start(model: model, thread: thread) }
        } label: {
          Image(systemName: "plus").font(.body.weight(.medium))
            .frame(width: 44, height: 44).contentShape(Circle())
        }.accessibilityLabel("Composer options")
        #if os(macOS)
          .menuStyle(.borderlessButton).menuIndicator(.hidden).fixedSize().help("Composer options")
        #endif
      }
      if let attachment = model.attachments[thread] {
        let name = attachment["name"] ?? "Attachment"
        Button { apply(["event": "remove"]) } label: {
          HStack(spacing: 4) {
            Image(systemName: attachment["type"] == "text/plain" ? "doc.text" : "photo")
            Text(name).lineLimit(1).truncationMode(.middle).frame(maxWidth: 72)
            Image(systemName: "xmark.circle.fill")
          }.font(.caption).padding(7).background(.primary.opacity(0.1), in: Capsule())
            .frame(minHeight: 44).contentShape(Rectangle())
        }.accessibilityLabel("Remove \(name)")
      }
    }.buttonStyle(.plain).tint(.primary).symbolRenderingMode(.monochrome)
      .photosPicker(isPresented: $showPhotos, selection: $photo, matching: .images)
      #if RELAY_PARITY
      .onChange(of: showFiles) {
        guard showFiles else { return }
        showFiles = false
        file = ParityApp.document
      }
      #else
      .fileImporter(isPresented: $showFiles, allowedContentTypes: [.text]) { result in
        switch result {
        case .success(let url): file = url
        case .failure: apply(["event": "importError"])
        }
      }
      #endif
      .task(id: photo) {
        guard let photo else { return }
        do {
          var next = try clientStep("media", ["event": "photo"])
          let source = try await photo.loadTransferable(type: Data.self)
          while next["effect"] as? String == "encode", let size = next["size"] as? Int,
            let quality = next["quality"] as? Int, let attempt = next["attempt"] as? Int {
            try Task.checkCancellation()
            let data = await Self.jpeg(source, size: size, quality: quality)
            next = apply(["event": "jpeg", "attempt": attempt, "failed": data == nil,
              "bytes": data?.count ?? 0], data)
          }
        } catch { apply(["event": "importError", "error": error.localizedDescription]) }
        if !Task.isCancelled { self.photo = nil }
      }
      .task(id: file) {
        guard let file else { return }
        do {
          let plan = try clientStep("media", ["event": "read"])
          guard let limit = plan["limit"] as? Int else { return }
          let data = try await Self.read(file, limit: limit)
          apply(["event": "file", "bytes": data.count, "name": file.lastPathComponent,
            "nul": data.contains(0), "utf8": String(data: data, encoding: .utf8) != nil], data)
        } catch { apply(["event": "importError", "error": error.localizedDescription]) }
        if !Task.isCancelled { self.file = nil }
      }
      .onDisappear { voice.leave(); apply(["event": "cancelImport"]) }
      .onChange(of: phase) { _, phase in
        if phase == .background { voice.leave() }
      }
      #if os(iOS)
        .onReceive(NotificationCenter.default.publisher(for: AVAudioSession.interruptionNotification)) { _ in
          voice.interrupt()
        }
      #else
        .onReceive(NotificationCenter.default.publisher(for: .AVAudioEngineConfigurationChange)
          .receive(on: RunLoop.main)) { note in
          if note.object as? AVAudioEngine === voice.engine { voice.interrupt() }
        }
      #endif
  }

  @discardableResult private func apply(_ event: [String: Any], _ data: Data? = nil) -> [String: Any] {
    var input = event
    input["cancelled"] = Task.isCancelled
    input["attached"] = model.attachments[thread] != nil
    do {
      let result = try clientStep("media", input)
      if let message = result["message"] as? String, !message.isEmpty { model.notice = message }
      switch result["effect"] as? String {
      case "clear": photo = nil; file = nil
      case "remove": model.attachments[thread] = nil
      case "attach":
        if let data, let name = result["name"] as? String, let mime = result["mime"] as? String {
          model.attachments[thread] = ["name": name, "type": mime, "data": data.base64EncodedString()]
        }
      default: break
      }
      return result
    } catch { model.notice = error.localizedDescription; return [:] }
  }

  private nonisolated static func read(_ url: URL, limit: Int) async throws -> Data {
    let scoped = url.startAccessingSecurityScopedResource()
    defer { if scoped { url.stopAccessingSecurityScopedResource() } }
    let handle = try FileHandle(forReadingFrom: url)
    defer { try? handle.close() }
    var data = Data()
    while data.count < limit, let chunk = try handle.read(upToCount: limit - data.count), !chunk.isEmpty {
      data.append(chunk)
    }
    return data
  }

  // Encode only oriented pixels, never copy the source's EXIF or GPS dictionaries.
  private nonisolated static func jpeg(_ data: Data?, size: Int, quality: Int) async -> Data? {
    let options: [CFString: Any] = [
      kCGImageSourceCreateThumbnailFromImageAlways: true,
      kCGImageSourceCreateThumbnailWithTransform: true,
      kCGImageSourceThumbnailMaxPixelSize: size
    ]
    let output = NSMutableData()
    guard let data, let source = CGImageSourceCreateWithData(data as CFData, nil),
      let pixels = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary),
      let dest = CGImageDestinationCreateWithData(output, UTType.jpeg.identifier as CFString, 1, nil)
    else { return nil }
    CGImageDestinationAddImage(dest, pixels, [kCGImageDestinationLossyCompressionQuality: Double(quality) / 100] as CFDictionary)
    return CGImageDestinationFinalize(dest) ? output as Data : Data()
  }
}

@MainActor @Observable final class Dictation {
  private var voice: [String: String] = [:]
  var listening: Bool { voice["phase"] == "listening" }
  var active: Bool { !(voice["session"] ?? "").isEmpty }
  private weak var model: Model?
  private var key = ""
  private(set) var engine: AVAudioEngine?
  private var request: SFSpeechAudioBufferRecognitionRequest?
  private var recognition: SFSpeechRecognitionTask?
  private var timeout: Task<Void, Never>?

  @discardableResult private func step(_ event: [String: Any]) -> String {
    var input = event
    input["voice"] = voice
    if input["session"] == nil { input["session"] = voice["session"] }
    input["draft"] = model?.drafts[key] ?? ""
    do {
      let result = try clientStep("media", input)
      voice = result["voice"] as? [String: String] ?? [:]
      let effect = result["effect"] as? String ?? ""
      if let message = result["message"] as? String, !message.isEmpty { model?.notice = message }
      switch effect {
      case "insert", "release":
        release()
        if effect == "insert" { model?.drafts[key] = result["draft"] as? String }
      case "endAudio":
        endAudio()
        if let seconds = result["seconds"] as? Int, let id = voice["session"] {
          timeout = Task {
            do { try await Task.sleep(for: .seconds(seconds)) } catch { return }
            step(["event": "timeout", "session": id])
          }
        }
      default: break
      }
      return effect
    } catch {
      voice = [:]
      release()
      model?.notice = error.localizedDescription
      return ""
    }
  }

  func start(model: Model, thread: String) {
    self.model = model
    key = "compose:" + thread
    let id = UUID().uuidString
    let recognizer = SFSpeechRecognizer(locale: .current)
    guard step(["event": "start", "session": id, "available": recognizer?.supportsOnDeviceRecognition == true]) == "speech",
      let recognizer else { return }
    Task { [self] in
      let status: SFSpeechRecognizerAuthorizationStatus = await withCheckedContinuation { continuation in
        SFSpeechRecognizer.requestAuthorization { continuation.resume(returning: $0) }
      }
      guard step(["event": "speech", "session": id, "allowed": status == .authorized,
        "restricted": status == .restricted]) == "microphone" else { return }
      #if os(macOS)
        let allowed = await AVCaptureDevice.requestAccess(for: .audio)
      #else
        let allowed = await AVAudioApplication.requestRecordPermission()
      #endif
      guard step(["event": "microphone", "session": id, "allowed": allowed,
        "available": recognizer.isAvailable]) == "open" else { return }
      do {
        #if os(iOS)
          let audio = AVAudioSession.sharedInstance()
          try audio.setCategory(.record, mode: .measurement)
          try audio.setActive(true)
        #endif
        let engine = AVAudioEngine()
        self.engine = engine
        let input = engine.inputNode
        let format = input.outputFormat(forBus: 0)
        guard step(["event": "audio", "session": id,
          "available": format.channelCount > 0 && format.sampleRate > 0]) == "record" else { return }
        let request = SFSpeechAudioBufferRecognitionRequest()
        request.requiresOnDeviceRecognition = true
        request.shouldReportPartialResults = true
        self.request = request
        recognition = Self.recognize(recognizer, request, input, format) { [weak self] text, final, failed in
          self?.step(["event": "result", "session": id, "text": text ?? "", "final": final, "failed": failed])
        }
        engine.prepare()
        try engine.start()
      } catch { step(["event": "audioError", "session": id]) }
    }
  }

  func stop() { step(["event": "stop"]) }
  func leave() { step(["event": "leave"]) }
  func cancel() { step(["event": "cancel"]) }
  func interrupt() { step(["event": "interrupt"]) }

  private func release() {
    timeout?.cancel()
    timeout = nil
    endAudio()
    recognition?.cancel()
    recognition = nil
    request = nil
  }

  // The input tap runs on an audio thread. Only send value snapshots to the UI.
  private nonisolated static func recognize(
    _ recognizer: SFSpeechRecognizer, _ request: SFSpeechAudioBufferRecognitionRequest,
    _ input: AVAudioInputNode, _ format: AVAudioFormat,
    update: @escaping @MainActor @Sendable (String?, Bool, Bool) -> Void
  ) -> SFSpeechRecognitionTask {
    input.installTap(onBus: 0, bufferSize: 1024, format: format) { buffer, _ in request.append(buffer) }
    return recognizer.recognitionTask(with: request) { result, error in
      let text = result?.bestTranscription.formattedString
      let final = result?.isFinal == true
      let failed = error != nil
      Task { @MainActor in update(text, final, failed) }
    }
  }

  private func endAudio() {
    guard let engine else { return }
    engine.stop()
    if recognition != nil { engine.inputNode.removeTap(onBus: 0) }
    request?.endAudio()
    self.engine = nil
    #if os(iOS)
      try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    #endif
  }
}
