import AppKit
import UserNotifications

/// New SMS and missed calls as notifications of macOS. Which ones are new, the page decides.
final class Notices: NSObject, UNUserNotificationCenterDelegate {
  /// The owner has clicked one of this thread, or without a thread one about a missed call.
  var open: (String?) -> Void = { _ in }
  private var center: UNUserNotificationCenter { .current() }

  func start() {
    center.delegate = self
    let copy = UNNotificationAction(identifier: "copy", title: "复制验证码")
    center.setNotificationCategories([UNNotificationCategory(identifier: "code", actions: [copy], intentIdentifiers: [])])
  }

  func ask() async {
    do { _ = try await center.requestAuthorization(options: [.alert, .sound, .badge]) } catch { NSLog("通知不能用：\(error)") }
  }

  func show(_ news: [[String: Any]]) {
    for (index, sms) in news.enumerated() {
      let note = UNMutableNotificationContent()
      note.title = sms["who"] as? String ?? ""
      note.subtitle = (sms["line"] as? String).flatMap { $0.isEmpty ? nil : "发到 \($0)" } ?? ""
      note.body = sms["text"] as? String ?? ""
      note.sound = index == 0 ? .default : nil
      note.threadIdentifier = sms["thread"] as? String ?? ""
      note.userInfo = sms.filter { ["thread", "seq", "code"].contains($0.key) && !($0.value is NSNull) }
      if note.userInfo["code"] != nil { note.categoryIdentifier = "code" }
      center.add(UNNotificationRequest(identifier: sms["id"] as? String ?? UUID().uuidString, content: note, trigger: nil))
    }
  }

  func showMissed(_ calls: [[String: Any]]) {
    for (index, call) in calls.enumerated() {
      let note = UNMutableNotificationContent()
      note.title = "未接来电 \(call["who"] ?? "")"
      note.body = "打给 \(call["line"] ?? "")"
      note.sound = index == 0 ? .default : nil
      note.threadIdentifier = "missed"
      center.add(UNNotificationRequest(identifier: "missed \(call["id"] ?? UUID())", content: note, trigger: nil))
    }
  }

  /// These SMS have been read, here or on another device.
  func forget(upTo seen: Int) { forget { $0 != nil && $0! <= seen } }

  /// The owner knows of the missed calls. Only an SMS has a `seq`.
  func forgetMissed() { forget { $0 == nil } }

  func forgetAll() { center.removeAllDeliveredNotifications() }

  private func forget(_ known: @escaping @Sendable (_ seq: Int?) -> Bool) {
    center.getDeliveredNotifications { @Sendable all in
      let read = all.filter { known($0.request.content.userInfo["seq"] as? Int) }
      UNUserNotificationCenter.current().removeDeliveredNotifications(withIdentifiers: read.map(\.request.identifier))
    }
  }

  nonisolated func userNotificationCenter(_: UNUserNotificationCenter, willPresent _: UNNotification) async -> UNNotificationPresentationOptions {
    [.banner, .list, .sound]
  }

  nonisolated func userNotificationCenter(_: UNUserNotificationCenter, didReceive answer: UNNotificationResponse) async {
    let info = answer.notification.request.content.userInfo, action = answer.actionIdentifier
    let code = info["code"] as? String, thread = info["thread"] as? String
    await MainActor.run {
      if action == "copy", let code {
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(code, forType: .string)
      } else if action == UNNotificationDefaultActionIdentifier {
        open(thread)
      }
    }
  }
}
