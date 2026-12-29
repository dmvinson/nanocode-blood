#if os(macOS) && RELAY_PREVIEW && !RELAY_ACCESS
import Foundation

final class PreviewImage {
  private let handle: UnsafeMutableRawPointer
  let view: BloodRender
  let hint: BloodRender

  init?(_ path: String) {
    guard let handle = dlopen(path, RTLD_NOW | RTLD_LOCAL | RTLD_FIRST) else { return nil }
    guard let symbol = dlsym(handle, "relay_view"), let diagnostic = dlsym(handle, "relay_diagnostic_hint") else {
      dlclose(handle)
      return nil
    }
    self.handle = handle
    view = unsafeBitCast(symbol, to: BloodRender.self)
    hint = unsafeBitCast(diagnostic, to: BloodRender.self)
  }

  deinit { dlclose(handle) }
}

extension Model {
  func watchPreview() async {
    guard let dir = ProcessInfo.processInfo.environment["RELAY_PREVIEW_DIR"] else { return }
    var last = 0
    while !Task.isCancelled {
      try? await Task.sleep(for: .milliseconds(250))
      guard screen != nil, let text = try? String(contentsOfFile: dir + "/current", encoding: .utf8),
        let generation = Int(text), generation > last else { continue }
      last = generation
      guard let candidate = PreviewImage("\(dir)/\(generation).dylib") else {
        NSLog("Preview: cannot load build %d", generation)
        continue
      }
      // Main-actor render only publishes a Screen after decoding succeeds.
      let previous = preview
      preview = candidate
      do {
        try render()
        NSLog("Preview: loaded build %d", generation)
      } catch {
        preview = previous
        NSLog("Preview: rejected build %d: %@", generation, error.localizedDescription)
      }
    }
  }
}
#endif
