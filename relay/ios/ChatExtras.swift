import AVFoundation
import ImageIO
import PhotosUI
import Speech
import SwiftUI
import UniformTypeIdentifiers

struct ChatExtras: View {
  let model: Model
  let thread: String

  var body: some View {
    // A reused composer must not inherit a picker, pending import or recording.
    ComposerTools(model: model, thread: thread).id(thread)
  }
}

private struct ComposerTools: View {
  let model: Model
  let thread: String
  @Environment(\.scenePhase) private var phase
  @State private var showPhotos = false
  @State private var showFiles = false
  @State private var photo: PhotosPickerItem?
  @State private var file: URL?
  @State private var voice = Dictation()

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
        Button { photo = nil; file = nil } label: {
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
      }
      if let attachment = model.attachments[thread] {
        let name = attachment["name"] ?? "Attachment"
        Button { model.attachments[thread] = nil } label: {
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
      .fileImporter(isPresented: $showFiles, allowedContentTypes: [.text]) { result in
        switch result {
        case .success(let url): file = url
        case .failure: model.notice = "Couldn’t open the selected file."
        }
      }
      .task(id: photo) {
        guard let photo else { return }
        await attach { try await Attachment.image(photo) }
        if !Task.isCancelled { self.photo = nil }
      }
      .task(id: file) {
        guard let file else { return }
        await attach { try await Attachment.text(file) }
        if !Task.isCancelled { self.file = nil }
      }
      .onDisappear { voice.leave(); photo = nil; file = nil }
      .onChange(of: phase) { _, phase in
        if phase == .background { voice.leave() }
      }
      .onReceive(NotificationCenter.default.publisher(for: AVAudioSession.interruptionNotification)) { _ in
        if voice.listening {
          voice.cancel()
          model.notice = "Dictation was interrupted. Please try again."
        }
      }
  }

  private func attach(_ load: () async throws -> [String: String]) async {
    do {
      let value = try await load()
      guard !Task.isCancelled, model.attachments[thread] == nil else { return }
      model.attachments[thread] = value
    } catch {
      if !Task.isCancelled { model.notice = error.localizedDescription }
    }
  }
}

private enum Attachment: LocalizedError {
  case invalidImage, invalidText, tooLarge
  static let limit = 128 * 1024

  var errorDescription: String? {
    switch self {
    case .invalidImage: "Couldn’t prepare this photo. Try another image."
    case .invalidText: "Choose a nonempty UTF-8 text file."
    case .tooLarge: "Choose a text file no larger than 128 KiB."
    }
  }

  static func text(_ url: URL) async throws -> [String: String] {
    let scoped = url.startAccessingSecurityScopedResource()
    defer { if scoped { url.stopAccessingSecurityScopedResource() } }
    let handle = try FileHandle(forReadingFrom: url)
    defer { try? handle.close() }
    var data = Data()
    while let chunk = try handle.read(upToCount: limit + 1 - data.count), !chunk.isEmpty {
      data.append(chunk)
      guard data.count <= limit else { throw Attachment.tooLarge }
    }
    guard !data.isEmpty, !data.contains(0), String(data: data, encoding: .utf8) != nil else {
      throw Attachment.invalidText
    }
    return ["name": url.lastPathComponent, "type": "text/plain", "data": data.base64EncodedString()]
  }

  static func image(_ item: PhotosPickerItem) async throws -> [String: String] {
    guard let data = try await item.loadTransferable(type: Data.self),
      let source = CGImageSourceCreateWithData(data as CFData, nil) else { throw Attachment.invalidImage }
    for size in [1600, 1024, 768, 512, 320] {
      try Task.checkCancellation()
      let options: [CFString: Any] = [
        kCGImageSourceCreateThumbnailFromImageAlways: true,
        kCGImageSourceCreateThumbnailWithTransform: true,
        kCGImageSourceThumbnailMaxPixelSize: size
      ]
      guard let pixels = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary) else {
        throw Attachment.invalidImage
      }
      // Encode only oriented pixels, never copy the source's EXIF or GPS dictionaries.
      for quality in [0.82, 0.55] {
        let output = NSMutableData()
        guard let dest = CGImageDestinationCreateWithData(output, UTType.jpeg.identifier as CFString, 1, nil)
        else { throw Attachment.invalidImage }
        CGImageDestinationAddImage(dest, pixels, [kCGImageDestinationLossyCompressionQuality: quality] as CFDictionary)
        if CGImageDestinationFinalize(dest), output.length <= limit {
          return ["name": "Photo.jpg", "type": "image/jpeg", "data": (output as Data).base64EncodedString()]
        }
      }
    }
    throw Attachment.invalidImage
  }
}

@MainActor @Observable private final class Dictation {
  private(set) var listening = false
  private var session: UUID?
  var active: Bool { session != nil }
  private var engine: AVAudioEngine?
  private var request: SFSpeechAudioBufferRecognitionRequest?
  private var recognition: SFSpeechRecognitionTask?
  private var timeout: Task<Void, Never>?
  private var transcript = ""
  private var complete: ((String, String?) -> Void)?

  func start(model: Model, thread: String) {
    guard !active else { return }
    let id = UUID()
    session = id
    complete = { text, error in
      if let error { model.notice = error }
      guard !text.isEmpty else { return }
      // Never replace a draft with partial results or restore a pre-recording snapshot.
      let key = "compose:" + thread
      let draft = model.drafts[key] ?? ""
      let space = draft.last?.isWhitespace == false ? " " : ""
      model.drafts[key] = draft + space + text
    }
    Task { [self] in
      guard session == id else { return }
      guard let recognizer = SFSpeechRecognizer(locale: .current), recognizer.supportsOnDeviceRecognition else {
        finish("On-device dictation isn’t available for this language.")
        return
      }
      let status: SFSpeechRecognizerAuthorizationStatus = await withCheckedContinuation { continuation in
        SFSpeechRecognizer.requestAuthorization { continuation.resume(returning: $0) }
      }
      guard session == id else { return }
      guard status == .authorized else {
        finish(status == .restricted ? "Speech recognition is restricted on this device."
          : "Allow Speech Recognition for Relay in Settings to dictate.")
        return
      }
      let allowed = await AVAudioApplication.requestRecordPermission()
      guard session == id else { return }
      guard allowed else { finish("Allow microphone access for Relay in Settings to dictate."); return }
      guard recognizer.isAvailable else { finish("Dictation is currently unavailable."); return }
      do {
        let audio = AVAudioSession.sharedInstance()
        try audio.setCategory(.record, mode: .measurement)
        try audio.setActive(true)
        let engine = AVAudioEngine()
        self.engine = engine
        let input = engine.inputNode
        let format = input.outputFormat(forBus: 0)
        guard format.channelCount > 0, format.sampleRate > 0 else {
          finish("No microphone is available.")
          return
        }
        let request = SFSpeechAudioBufferRecognitionRequest()
        request.requiresOnDeviceRecognition = true
        request.shouldReportPartialResults = true
        self.request = request
        recognition = Self.recognize(recognizer, request, input, format) { [weak self] text, final, failed in
          guard let self, self.session == id else { return }
          if let text, !text.isEmpty { self.transcript = text }
          if final || failed { self.finish() }
        }
        listening = true
        engine.prepare()
        try engine.start()
      } catch { finish("Couldn’t start the microphone. Please try again.") }
    }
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
    if listening { engine.inputNode.removeTap(onBus: 0) }
    listening = false
    request?.endAudio()
    self.engine = nil
    try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
  }

  func stop() {
    guard listening else { return }
    endAudio()
    // Allow the final words to arrive, but don't hang if the recognizer never finishes.
    timeout = Task {
      try? await Task.sleep(for: .seconds(3))
      if !Task.isCancelled { finish() }
    }
  }

  // Leaving a stopped dictation should keep the text already recognized.
  func leave() {
    if timeout != nil && !transcript.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
      finish()
    } else {
      cancel()
    }
  }

  private func finish(_ error: String? = nil) {
    let text = transcript.trimmingCharacters(in: .whitespacesAndNewlines)
    let insert = complete
    cancel()
    insert?(text, error ?? (text.isEmpty ? "No speech recognized. Please try again." : nil))
  }

  func cancel() {
    session = nil
    timeout?.cancel()
    timeout = nil
    endAudio()
    recognition?.cancel()
    recognition = nil
    request = nil
    transcript = ""
    complete = nil
  }
}
