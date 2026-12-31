import AppKit
import AVFoundation
import Network
import ServiceManagement

/// The window with the page, the menu, and what goes on outside the window: calls that ring, notifications, the number on the icon.
class App: NSObject, NSApplicationDelegate, NSMenuItemValidation {
  let page: Page
  let ring = Ring(), notices = Notices()
  let window = Window(contentRect: NSRect(x: 0, y: 0, width: 1000, height: 700), styleMask: [.titled, .closable, .miniaturizable, .resizable], backing: .buffered, defer: false)
  private(set) var call: (muted: Bool, awake: NSObjectProtocol)?
  private var greeted = false   // the page has been there, and logged in
  private var later: [() -> Void] = []
  private let waiting = NSStackView()
  private let network = NWPathMonitor()
  private var way: [AnyHashable] = []   // the interfaces and gateways to the network, empty without one
  private var always: NSObjectProtocol?

  init(page: Page) {
    self.page = page
    super.init()
  }

  func applicationDidFinishLaunching(_: Notification) {
    UserDefaults.standard.register(defaults: ["ringing": true])
    NSApp.mainMenu = menu()
    furnish()
    ring.loud = UserDefaults.standard.bool(forKey: "ringing")
    ring.answer = { [unowned self] id in
      show()
      page.ask("answer", id)
    }
    ring.decline = { [unowned self] in page.ask("decline", $0) }
    notices.open = { [unowned self] thread in
      show()
      whenThere { if let thread { self.page.ask("open", thread) } else { self.page.ask("tab", "phone") } }
    }
    notices.start()
    page.heard = { [unowned self] in heard($0, $1) }
    page.missing = { [unowned self] gone in
      page.view.isHidden = gone
      waiting.isHidden = !gone
      waiting.views[0].isHidden = page.server == nil   // nothing is tried without an address
    }
    // Else macOS slows a program down whose window is closed, and a call would ring late.
    always = ProcessInfo.processInfo.beginActivity(options: .userInitiatedAllowingIdleSystemSleep, reason: "来电随时要能响")
    NSWorkspace.shared.notificationCenter.addObserver(self, selector: #selector(wake), name: NSWorkspace.didWakeNotification, object: nil)
    network.pathUpdateHandler = { [weak self] path in
      DispatchQueue.main.async { self?.online(by: path) }
    }
    page.load()
    network.start(queue: .global())
    if page.server == nil { askForServer() } else if !openedAtLogin { show() }
  }

  /// macOS has opened it when the owner logged in. Then it only waits for calls.
  var openedAtLogin: Bool {
    let event = NSAppleEventManager.shared().currentAppleEvent
    return event?.eventID == AEEventID(kAEOpenApplication) && event?.paramDescriptor(forKeyword: AEKeyword(keyAEPropData))?.enumCodeValue == OSType(keyAELaunchedAsLogInItem)
  }

  private func heard(_ what: String, _ value: Any?) {
    switch what {
    case "ring": ring.call = Ring.Call(value)
    case "call": call(value as? [String: Any])
    case "unread": unread(value as? Int ?? 0)
    case "seen": notices.forget(upTo: value as? Int ?? 0)
    case "sms": notices.show(value as? [[String: Any]] ?? [])
    case "missed": notices.showMissed(value as? [[String: Any]] ?? [])
    case "missedSeen": if value as? Bool == true { notices.forgetMissed() }
    case "server": askForServer()
    case "login":   // nothing rings any more, and with the window closed nobody would see that
      if value != nil, !window.isVisible { window.isMiniaturized ? window.deminiaturize(nil) : window.orderFrontRegardless() }
    default: break
    }
  }

  private func call(_ now: [String: Any]?) {
    window.calls = now != nil
    if let now {
      let awake = call?.awake ?? ProcessInfo.processInfo.beginActivity(options: [.userInitiated, .idleDisplaySleepDisabled], reason: "通话中")
      call = (now["muted"] as? Bool ?? false, awake)
      (window.attachedSheet as? AddressPanel)?.leave()   // it covers the call, and another address would end it
    } else if let old = call {
      ProcessInfo.processInfo.endActivity(old.awake)
      call = nil
    }
  }

  private func unread(_ count: Int) {
    NSApp.dockTile.badgeLabel = count == 0 ? nil : count > 99 ? "99+" : String(count)
    guard !greeted else { return }
    greeted = true
    Task { await askForPermissions() }
    later.forEach { $0() }
    later = []
  }

  /// After the login, and not when the first call rings.
  func askForPermissions() async {
    _ = await AVCaptureDevice.requestAccess(for: .audio)
    await notices.ask()   // only a banner: as long as nobody has answered it, nothing goes on here
  }

  private func whenThere(_ act: @escaping () -> Void) {
    if greeted { act() } else { later.append(act) }
  }

  @objc private func wake() { page.wake() }

  /// macOS also calls this once a minute or so when nothing has changed, and the page would connect anew each time. `==` on the paths does not
  /// notice that, it says they differ.
  private func online(by path: NWPath) {
    let now = path.status == .satisfied ? path.availableInterfaces.map(AnyHashable.init) + path.gateways.map(AnyHashable.init) : []
    if now != way, !now.isEmpty { page.wake() }
    way = now
  }

  @objc func askForServer() {
    guard call == nil else { return }
    show()
    guard window.attachedSheet == nil else { return }
    window.beginSheet(AddressPanel(page.server) { [unowned self] in move(to: $0, answers: $1) })
  }

  /// Of the old server only the login is left, in the store.
  private func move(to server: URL, answers: Bool) {
    UserDefaults.standard.set(server.absoluteString, forKey: "server")
    ring.call = nil
    notices.forgetAll()
    NSApp.dockTile.badgeLabel = nil
    page.move(to: server)
    page.missing(true)
    waiting.isHidden = answers   // then the page will be there in a moment
  }

  // MARK: The window

  private func furnish() {
    let box = NSView()
    waiting.setViews([wheel(beside: "连不上服务器，正在重试…"), NSButton(title: "服务器地址…", target: self, action: #selector(askForServer))], in: .center)
    waiting.orientation = .vertical
    waiting.spacing = 16
    waiting.isHidden = true
    page.view.isHidden = true   // else it is white until the page has come
    for view in [page.view, waiting] {
      view.translatesAutoresizingMaskIntoConstraints = false
      box.addSubview(view)
    }
    NSLayoutConstraint.activate([
      page.view.topAnchor.constraint(equalTo: box.topAnchor), page.view.bottomAnchor.constraint(equalTo: box.bottomAnchor),
      page.view.leadingAnchor.constraint(equalTo: box.leadingAnchor), page.view.trailingAnchor.constraint(equalTo: box.trailingAnchor),
      waiting.centerXAnchor.constraint(equalTo: box.centerXAnchor), waiting.centerYAnchor.constraint(equalTo: box.centerYAnchor),
    ])
    window.contentView = box
    window.title = "GeoVoice"
    window.titleVisibility = .hidden
    window.titlebarAppearsTransparent = true
    window.backgroundColor = NSColor(name: nil) {   // --frame in wide.css
      $0.bestMatch(from: [.aqua, .darkAqua]) == .darkAqua ? NSColor(srgbRed: 9 / 255, green: 11 / 255, blue: 12 / 255, alpha: 1)
        : NSColor(srgbRed: 226 / 255, green: 231 / 255, blue: 233 / 255, alpha: 1)
    }
    window.contentMinSize = NSSize(width: 760, height: 540)   // below that the page would change to its layout for a phone
    window.isReleasedWhenClosed = false
    window.tabbingMode = .disallowed
    window.initialFirstResponder = page.view
    window.center()
    window.setFrameAutosaveName("main")
  }

  @objc func show() {
    if NSApp.isHidden { NSApp.unhide(nil) }
    if window.isMiniaturized { window.deminiaturize(nil) }
    window.makeKeyAndOrderFront(nil)
    window.orderFrontRegardless()   // after a click on the panel another program is still the active one
    window.makeFirstResponder(page.view)
    NSApp.activate()
  }

  func applicationShouldTerminateAfterLastWindowClosed(_: NSApplication) -> Bool { false }

  func applicationShouldHandleReopen(_: NSApplication, hasVisibleWindows: Bool) -> Bool {
    show()
    return false
  }

  func applicationShouldTerminate(_: NSApplication) -> NSApplication.TerminateReply {
    guard call != nil else { return .terminateNow }
    let alert = NSAlert()
    alert.messageText = "正在通话"
    alert.informativeText = "退出会挂断电话。"
    alert.addButton(withTitle: "挂断并退出")
    alert.addButton(withTitle: "取消")
    guard alert.runModal() == .alertFirstButtonReturn else { return .terminateCancel }
    page.ask("hangUp")
    DispatchQueue.main.asyncAfter(deadline: .now() + 1) { NSApp.reply(toApplicationShouldTerminate: true) }   // time to say so
    return .terminateLater
  }

  // MARK: The menu

  private func menu() -> NSMenu {
    func item(_ title: String, _ action: Selector, _ key: String = "", _ mask: NSEvent.ModifierFlags = .command) -> NSMenuItem {
      let item = NSMenuItem(title: title, action: action, keyEquivalent: key)
      item.keyEquivalentModifierMask = mask
      if responds(to: action) { item.target = self }
      return item
    }
    func menu(_ title: String, _ items: [NSMenuItem]) -> NSMenuItem {
      let top = NSMenuItem(), menu = NSMenu(title: title)
      menu.items = items
      top.submenu = menu
      return top
    }
    let bar = NSMenu(), windows = menu("窗口", [
      item("最小化", #selector(NSWindow.performMiniaturize), "m"), item("缩放", #selector(NSWindow.performZoom)), .separator(),
      item("GeoVoice", #selector(show), "0"),
    ])
    bar.items = [
      menu("GeoVoice", [
        item("关于 GeoVoice", #selector(about)), .separator(),
        item("设置…", #selector(showSettings), ","), item("服务器地址…", #selector(askForServer)),
        item("来电时响铃", #selector(toggleRinging)), item("登录这台 Mac 时自动打开", #selector(toggleLogin)), .separator(),
        item("隐藏 GeoVoice", #selector(NSApplication.hide), "h"), item("隐藏其他", #selector(NSApplication.hideOtherApplications), "h", [.command, .option]),
        item("全部显示", #selector(NSApplication.unhideAllApplications)), .separator(),
        item("退出 GeoVoice", #selector(NSApplication.terminate), "q"),
      ]),
      menu("文件", [item("写短信", #selector(write), "n"), .separator(), item("关闭窗口", #selector(NSWindow.performClose), "w")]),
      menu("编辑", [
        item("撤销", Selector(("undo:")), "z"), item("重做", Selector(("redo:")), "z", [.command, .shift]), .separator(),
        item("剪切", #selector(NSText.cut), "x"), item("拷贝", #selector(NSText.copy(_:)), "c"), item("粘贴", #selector(NSText.paste), "v"),
        item("全选", #selector(NSText.selectAll), "a"),
      ]),
      menu("显示", [
        item("电话", #selector(showCalls), "1"), item("短信", #selector(showSms), "2"), .separator(),
        item("重新载入", #selector(reload), "r"), .separator(),
        item("进入或退出全屏幕", #selector(NSWindow.toggleFullScreen), "f", [.command, .control]),
      ]),
      menu("通话", [
        item("接听", #selector(answer)), item("拒接", #selector(decline)), .separator(),
        item("静音", #selector(mute), "m", [.command, .shift]), item("挂断", #selector(hangUp)),
      ]),
      windows,
    ]
    NSApp.windowsMenu = windows.submenu
    return bar
  }

  func validateMenuItem(_ item: NSMenuItem) -> Bool {
    switch item.action {
    case #selector(toggleRinging): item.state = ring.loud ? .on : .off
    case #selector(toggleLogin): item.state = SMAppService.mainApp.status == .enabled ? .on : .off
    case #selector(reload), #selector(askForServer): return call == nil
    case #selector(answer), #selector(decline): return ring.call != nil
    case #selector(mute):
      item.state = call?.muted == true ? .on : .off
      return call != nil
    case #selector(hangUp): return call != nil
    default: break
    }
    return true
  }

  /// The version and the copyright macOS adds from Info.plist.
  @objc private func about() { NSApp.orderFrontStandardAboutPanel(options: [.credits: licence]) }

  var licence: NSAttributedString {
    let middle = NSMutableParagraphStyle()
    middle.alignment = .center
    let plain: [NSAttributedString.Key: Any] = [.font: NSFont.systemFont(ofSize: NSFont.smallSystemFontSize), .foregroundColor: NSColor.labelColor, .paragraphStyle: middle]
    let text = NSMutableAttributedString(string: "这是自由软件：可以按照 GNU Affero 通用公共许可证（AGPL）第 3 版使用、修改和分发它。它没有任何担保。\n\n", attributes: plain)
    func link(_ title: String, _ to: URL?) { text.append(NSAttributedString(string: title, attributes: to.map { plain.merging([.link: $0]) { $1 } } ?? plain)) }
    link("源代码", URL(string: "https://github.com/sinogello/GeoVoice"))
    text.append(NSAttributedString(string: "　", attributes: plain))
    link("许可证全文", Bundle.main.url(forResource: "LICENSE", withExtension: "txt"))
    return text
  }

  @objc private func toggleRinging() {
    ring.loud.toggle()
    UserDefaults.standard.set(ring.loud, forKey: "ringing")
  }

  @objc private func toggleLogin() {
    let login = SMAppService.mainApp
    // Opened where it was downloaded to, it runs from a place that macOS makes up anew each time, and at the next login nothing would be there.
    if login.status != .enabled, Bundle.main.bundlePath.contains("/AppTranslocation/") {
      let alert = NSAlert()
      alert.messageText = "先把 GeoVoice 放进“应用程序”"
      alert.informativeText = "退出它，把它拖进“应用程序”文件夹，再从那里打开。不然下次登录这台 Mac 时找不到它。"
      alert.window.preventsApplicationTerminationWhenModal = false
      show()
      return alert.beginSheetModal(for: window.attachedSheet ?? window)
    }
    do {
      switch login.status {
      case .enabled: try login.unregister()
      case .requiresApproval: break
      default: try login.register()
      }
    } catch {
      NSAlert(error: error).runModal()
    }
    if login.status == .requiresApproval { SMAppService.openSystemSettingsLoginItems() }   // the owner has switched it off there
  }

  @objc private func write() {
    show()
    page.ask("write")
  }

  @objc private func showCalls() {
    show()
    page.ask("tab", "phone")
  }

  @objc private func showSms() {
    show()
    page.ask("tab", "sms")
  }

  @objc private func showSettings() {
    show()
    page.ask("tab", "settings")
  }

  @objc private func reload() { page.load() }
  @objc private func answer() { if let id = ring.call?.id { ring.answer(id) } }
  @objc private func decline() { if let id = ring.call?.id { ring.decline(id) } }
  @objc private func mute() { page.ask("mute") }
  @objc private func hangUp() { page.ask("hangUp") }
}

/// WebKit opens the microphone only in a window that can be seen, and for macOS one that others cover completely cannot. So during a call it says it can.
final class Window: NSWindow {
  var calls = false {
    didSet { if calls != oldValue { NotificationCenter.default.post(name: NSWindow.didChangeOcclusionStateNotification, object: self) } }
  }
  override var occlusionState: NSWindow.OcclusionState { calls ? .visible : super.occlusionState }
}
