import SwiftUI
import UserNotifications

private func requestAlerts() async throws -> Bool {
  #if RELAY_PARITY
    return false
  #else
    return try await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound])
  #endif
}

#if os(macOS)
@MainActor @Observable final class CompletionAlerts {
  private(set) var enabled = UserDefaults.standard.bool(forKey: "completionAlerts") {
    didSet { UserDefaults.standard.set(enabled, forKey: "completionAlerts") }
  }

  func disable() {
    enabled = false
    UNUserNotificationCenter.current().removeAllDeliveredNotifications()
  }

  func toggle(model: Model) async {
    if enabled { disable(); return }
    do {
      enabled = try await requestAlerts()
      if !enabled { model.notice = "Allow notifications for Relay in System Settings." }
    } catch { model.notice = error.localizedDescription }
  }

  func refresh() async {
    guard enabled else { return }
    let settings = await UNUserNotificationCenter.current().notificationSettings()
    if settings.authorizationStatus == .denied { enabled = false }
  }

  func deliver(before: Any?, after: Any?) {
    guard enabled, let before, let after,
      let plan = try? clientStep("media", ["event": "snapshot", "enabled": enabled,
        "focused": NSApp.isActive, "before": before, "after": after]),
      plan["effect"] as? String == "notify", let body = plan["message"] as? String else { return }
    let content = UNMutableNotificationContent()
    content.title = "Relay"
    content.body = body
    content.sound = .default
    UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: "completion", content: content, trigger: nil))
  }
}
#else
import UIKit

@MainActor final class RelayAppDelegate: NSObject, UIApplicationDelegate, ObservableObject {
  @Published private(set) var enabled = UserDefaults.standard.bool(forKey: "completionAlerts")
  @Published private(set) var message = ""
  private weak var model: Model?
  private var update: Task<Void, Never>?
  private let installation = UserDefaults.standard.string(forKey: "pushInstallation") ?? UUID().uuidString

  @discardableResult private func step(_ event: [String: Any], model: Model?) -> String {
    var input = event
    input["enabled"] = enabled
    input["installed"] = UserDefaults.standard.string(forKey: "pushInstallation") != nil
    input["current"] = model != nil && self.model === model
    input["expired"] = model?.access.expired
    do {
      let result = try clientStep("media", input)
      let effect = result["effect"] as? String ?? ""
      if effect != "none" && effect != "upload" { message = result["message"] as? String ?? "" }
      switch effect {
      case "settings", "authorize": self.model = model
      case "enable":
        enabled = true
        UserDefaults.standard.set(true, forKey: "completionAlerts")
        fallthrough
      case "register": UIApplication.shared.registerForRemoteNotifications()
      case "disconnect": self.model = nil
      case "unregister":
        self.model = nil
        enabled = false
        UserDefaults.standard.set(false, forKey: "completionAlerts")
        UIApplication.shared.unregisterForRemoteNotifications()
        UNUserNotificationCenter.current().removeAllDeliveredNotifications()
      case "upload": UserDefaults.standard.set(installation, forKey: "pushInstallation")
      case "forget": UserDefaults.standard.removeObject(forKey: "pushInstallation")
      default: break
      }
      return effect
    } catch { message = error.localizedDescription; return "" }
  }

  func restore(model: Model) async {
    var effect = step(["event": "restore"], model: model)
    if effect == "settings" {
      let settings = await UNUserNotificationCenter.current().notificationSettings()
      effect = step(["event": "settings", "allowed": settings.authorizationStatus == .authorized,
        "provisional": settings.authorizationStatus == .provisional], model: model)
    }
    if effect == "unregister" { await send(model: model, token: nil).value }
  }

  func enable(model: Model) async {
    guard step(["event": "enable"], model: model) == "authorize" else { return }
    let allowed = try? await requestAlerts()
    step(["event": "authorization", "allowed": allowed == true], model: model)
  }

  func signOut(model: Model) async {
    if step(["event": "disable"], model: model) == "unregister" { await send(model: model, token: nil).value }
  }

  func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
    guard let model, step(["event": "token"], model: model) == "upload" else { return }
    _ = send(model: model, token: deviceToken.map { String(format: "%02x", $0) }.joined())
  }

  func application(_ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: Error) {
    step(["event": "registrationError"], model: model)
  }

  // Serialize token changes so that disconnect always removes the last registration.
  private func send(model: Model, token: String?) -> Task<Void, Never> {
    let previous = update
    let task = Task {
      await previous?.value
      var request = URLRequest(url: model.access.origin.appending(path: "api/notifications"), timeoutInterval: 10)
      request.httpMethod = "POST"
      request.setValue("application/json", forHTTPHeaderField: "Content-Type")
      var status = 0
      do {
        let body: [String: String?] = ["installation": installation, "token": token]
        request.httpBody = try JSONEncoder().encode(body)
        let (_, response) = try await model.access.data(for: request)
        status = (response as? HTTPURLResponse)?.statusCode ?? 0
      } catch { status = 0 }
      step(["event": "response", "removing": token == nil, "status": status], model: model)
    }
    update = task
    return task
  }
}

struct NotificationSettings: View {
  let model: Model
  let title: String
  @EnvironmentObject private var notifications: RelayAppDelegate

  var body: some View {
    VStack(alignment: .leading, spacing: 6) {
      NotificationSwitch(title: title, enabled: Binding(get: { notifications.enabled }, set: { on in
        Task {
          if on { await notifications.enable(model: model) }
          else { await notifications.signOut(model: model) }
        }
      })).accessibilityHint("Alerts don’t include task or reply text.")
      if !notifications.message.isEmpty {
        Text(notifications.message).font(RelayTokens.font(.metadata)).foregroundStyle(RelayTokens.secondary)
      }
    }
  }
}
#endif
