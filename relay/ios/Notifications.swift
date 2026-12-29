import SwiftUI
import UIKit
import UserNotifications

@MainActor final class RelayAppDelegate: NSObject, UIApplicationDelegate, ObservableObject {
  @Published private(set) var enabled = UserDefaults.standard.bool(forKey: "completionAlerts")
  @Published private(set) var message = ""
  private weak var model: Model?
  private var update: Task<Void, Never>?
  private let installation = UserDefaults.standard.string(forKey: "pushInstallation") ?? UUID().uuidString

  func restore(model: Model) async {
    if enabled {
      self.model = model
      let settings = await UNUserNotificationCenter.current().notificationSettings()
      guard self.model === model, enabled else { return }
      if settings.authorizationStatus == .authorized || settings.authorizationStatus == .provisional {
        UIApplication.shared.registerForRemoteNotifications()
      } else {
        await signOut(model: model)
      }
    } else if UserDefaults.standard.string(forKey: "pushInstallation") != nil {
      await signOut(model: model)
    }
  }

  func enable(model: Model) async {
    self.model = model
    message = ""
    let allowed = try? await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound])
    guard self.model === model, !model.access.expired else { return }
    guard allowed == true else {
      message = "Allow notifications for Relay in iPhone Settings."
      return
    }
    enabled = true
    UserDefaults.standard.set(true, forKey: "completionAlerts")
    message = "Registering this iPhone…"
    UIApplication.shared.registerForRemoteNotifications()
  }

  func signOut(model: Model) async {
    self.model = nil
    message = ""
    guard enabled || UserDefaults.standard.string(forKey: "pushInstallation") != nil else { return }
    enabled = false
    UserDefaults.standard.set(false, forKey: "completionAlerts")
    UIApplication.shared.unregisterForRemoteNotifications()
    UNUserNotificationCenter.current().removeAllDeliveredNotifications()
    await send(model: model, token: nil).value
  }

  func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
    guard enabled, let model else { return }
    UserDefaults.standard.set(installation, forKey: "pushInstallation")
    _ = send(model: model, token: deviceToken.map { String(format: "%02x", $0) }.joined())
  }

  func application(_ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: Error) {
    if enabled { message = "Registration failed. Turn alerts off and on to retry." }
  }

  // Serialize token changes so that disconnect always removes the last registration.
  private func send(model: Model, token: String?) -> Task<Void, Never> {
    let previous = update
    let task = Task {
      await previous?.value
      var request = URLRequest(url: model.access.origin.appending(path: "api/notifications"), timeoutInterval: 10)
      request.httpMethod = "POST"
      request.setValue("application/json", forHTTPHeaderField: "Content-Type")
      do {
        let body: [String: String?] = ["installation": installation, "token": token]
        request.httpBody = try JSONEncoder().encode(body)
        let (_, response) = try await model.access.data(for: request)
        guard (response as? HTTPURLResponse)?.statusCode == 204 else { throw URLError(.badServerResponse) }
        if token == nil && !enabled { UserDefaults.standard.removeObject(forKey: "pushInstallation") }
        message = ""
      } catch {
        message = token == nil ? "Removal pending. Relay will retry at next sign-in."
          : "Alerts unavailable. Turn alerts off and on to retry."
      }
    }
    update = task
    return task
  }
}

struct NotificationSettings: View {
  let model: Model
  @EnvironmentObject private var notifications: RelayAppDelegate

  var body: some View {
    VStack(alignment: .leading, spacing: 6) {
      Toggle("Task completion alerts", isOn: Binding(get: { notifications.enabled }, set: { on in
        Task {
          if on { await notifications.enable(model: model) }
          else { await notifications.signOut(model: model) }
        }
      }))
      Text(notifications.message.isEmpty ? "Alerts don’t include task or reply text." : notifications.message)
        .font(.footnote).foregroundStyle(.secondary)
    }
  }
}
