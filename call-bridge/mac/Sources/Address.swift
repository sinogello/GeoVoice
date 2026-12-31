import AppKit
import Network

/// The address of the server: https://, a host, and a port if it is not the usual one. http only for a test on this Mac.
enum Address {
  struct Wrong: Error { let why: String }

  static func read(_ typed: String) throws(Wrong) -> URL {
    // A Chinese keyboard makes ：／／ and 。 of the signs.
    let text = typed.precomposedStringWithCompatibilityMapping.lowercased().replacing("。", with: ".").replacing("、", with: "/")
      .trimmingCharacters(in: .whitespacesAndNewlines.union(CharacterSet(charactersIn: "./")))
    let unclear = Wrong(why: "看不懂这个地址。写到域名、IP 或端口为止，后面不要带别的。")
    guard let (_, scheme, name, port) = text.wholeMatch(of: #/(?:(https?)://)?([\w.-]+|\[[\da-f:]+\])(?::(\d+))?/#)?.output else { throw unclear }
    let host = name.first == "[" ? IPv6Address(String(name.dropFirst().dropLast())).map { "[\($0)]" } ?? "" : String(name)   // the shortest form, as WebKit has it
    let secure = scheme != "http", usual: UInt16 = secure ? 443 : 80
    guard secure || host == "localhost" || host == "127.0.0.1" else { throw Wrong(why: "要用 https://，用 http 的话麦克风和登录都不能用。") }
    // For macOS 1.2.3 is an IP address too: it fills in what is missing, 1.2.0.3.
    guard host.contains(where: { !$0.isNumber && $0 != "." }) || IPv4Address(host).map({ "\($0)" }) == host,
          let port = UInt16(port ?? "\(usual)"),
          let url = URL(string: "\(secure ? "https" : "http")://\(host)\(port == usual ? "" : ":\(port)")") else { throw unclear }
    return url
  }
}

extension URL {
  /// Protocol, host and port are the same.
  func isOn(_ server: URL?) -> Bool {
    scheme == server?.scheme && host(percentEncoded: false) == server?.host(percentEncoded: false) && port == server?.port
  }
}

/// The panel in which the owner sees the address and changes it.
final class AddressPanel: NSPanel {
  /// A test puts in one that takes its own certificate.
  static var session = {
    let setup = URLSessionConfiguration.ephemeral
    setup.timeoutIntervalForResource = 8
    return URLSession(configuration: setup)
  }()
  private let server: URL?, take: (URL, _ answers: Bool) -> Void
  private let field: NSTextField
  private let words = NSTextField(wrappingLabelWithString: "")
  private let wait = wheel(beside: "正在连接…")
  private let save = NSButton(title: "保存", target: nil, action: #selector(check))
  private var asking: Task<Void, Never>?

  /// `take` gets an address that is not `server`, and whether the server has answered there.
  init(_ server: URL?, take: @escaping (URL, _ answers: Bool) -> Void) {
    (self.server, self.take) = (server, take)
    field = NSTextField(string: server?.absoluteString ?? "")
    super.init(contentRect: .zero, styleMask: .titled, backing: .buffered, defer: true)
    isReleasedWhenClosed = false
    preventsApplicationTerminationWhenModal = false
    let title = NSTextField(labelWithString: "服务器地址"), cancel = NSButton(title: "取消", target: self, action: #selector(leave))
    title.font = .boldSystemFont(ofSize: NSFont.systemFontSize)
    field.placeholderString = "https://"
    words.font = .systemFont(ofSize: NSFont.smallSystemFontSize)
    say(wrong: nil)
    wait.isHidden = true
    save.target = self
    save.keyEquivalent = "\r"
    cancel.keyEquivalent = "\u{1b}"
    let last = NSStackView(), all = NSStackView()
    last.setViews([wait], in: .leading)
    last.setViews([cancel, save], in: .trailing)
    all.orientation = .vertical
    all.setViews([title, field, words], in: .top)
    all.setViews([last], in: .bottom)   // the buttons stay where they are when the words get shorter
    all.alignment = .leading
    all.spacing = 10
    all.edgeInsets = NSEdgeInsets(top: 20, left: 20, bottom: 20, right: 20)
    for view in [field, words, last] { view.widthAnchor.constraint(equalToConstant: 360).isActive = true }
    contentView = all
    setContentSize(all.fittingSize)
    initialFirstResponder = field
  }

  /// Without a change.
  @objc func leave() {
    asking?.cancel()
    if let attachedSheet { endSheet(attachedSheet) }
    sheetParent?.endSheet(self)
  }

  @objc private func check() {
    let new: URL
    do { new = try Address.read(field.stringValue) } catch { return say(wrong: error.why) }
    guard new != server else { return leave() }
    say(wrong: nil)
    busy(true)
    asking = Task {
      let trouble = await Self.trouble(at: new)
      guard !Task.isCancelled else { return }
      busy(false)
      if let trouble, await !insists(on: trouble) {
        makeFirstResponder(field)
      } else {
        leave()
        take(new, trouble == nil)
      }
    }
  }

  private func say(wrong: String?) {
    let first = "GeoVoice 要连到你自己的服务器。还没有的话，先照 github.com/sinogello/GeoVoice 上的安装说明部署一台。\n\n这里填在浏览器里打开网页用的地址。"
    words.stringValue = "\(wrong ?? (server == nil ? first : "就是在浏览器里打开网页用的地址。"))\n例如 https://example.com 或 https://203.0.113.10:8443"
    words.textColor = wrong == nil ? .secondaryLabelColor : .systemRed
  }

  private func busy(_ on: Bool) {
    wait.isHidden = !on
    save.isEnabled = !on
    field.isEnabled = !on
  }

  /// What the owner has to know before this address is taken. nil: healthz says "ok" and nothing else, as only the server does.
  private static func trouble(at new: URL) async -> (what: String, why: String)? {
    var question = URLRequest(url: new.appending(path: "healthz"))
    question.setValue(new.absoluteString, forHTTPHeaderField: "Origin")   // the server serves a page only at its own address
    guard let (said, answer) = try? await session.data(for: question) else {
      return ("连不上这个地址", "可能是地址填错了，也可能是服务器没有开、证书不对，或者这台 Mac 没有联网。")
    }
    let status = (answer as? HTTPURLResponse)?.statusCode
    if status == 200, answer.url?.isOn(new) == true, said == Data("ok".utf8) { return nil }
    if status == 421 { return ("服务器用的是另一个地址", "从这个地址能连到服务器，但不能打电话，也收不到短信。请填平时在浏览器里打开网页的那个地址。") }
    return ("这里不像是 GeoVoice 的服务器", "这个地址有回应，但内容不对。可能是域名、IP 或端口填错了，也可能是服务器还没有准备好。")
  }

  private func insists(on trouble: (what: String, why: String)) async -> Bool {
    let alert = NSAlert()
    alert.messageText = trouble.what
    alert.informativeText = trouble.why
    alert.addButton(withTitle: "返回修改")
    alert.addButton(withTitle: "仍然使用")
    alert.window.preventsApplicationTerminationWhenModal = false
    return await alert.beginSheetModal(for: self) == .alertSecondButtonReturn
  }
}

/// Something goes on, and takes a while.
func wheel(beside text: String) -> NSStackView {
  let wheel = NSProgressIndicator(), words = NSTextField(labelWithString: text)
  wheel.style = .spinning
  wheel.controlSize = .small
  wheel.startAnimation(nil)
  words.textColor = .secondaryLabelColor
  return NSStackView(views: [wheel, words])
}
