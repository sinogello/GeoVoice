import WebKit

/// The page of the server in a web view. What the two say to each other is in server/public/host.js.
class Page: NSObject, WKScriptMessageHandler, WKScriptMessageHandlerWithReply, WKNavigationDelegate, WKUIDelegate {
  /// The address the owner has set, else the one build.sh has written into Info.plist. For a test: GeoVoice -server https://…
  static var server: URL? {
    let text = UserDefaults.standard.string(forKey: "server") ?? Bundle.main.object(forInfoDictionaryKey: "GeoVoiceServer") as? String
    return text.flatMap { try? Address.read($0) }
  }

  let view: WKWebView
  /// `what` is now like this. All is nothing again when the page is loaded anew.
  var heard: (_ what: String, _ value: Any?) -> Void = { _, _ in }
  /// The server cannot be reached. The page is asked for again until it comes. Or there is no address to ask.
  var missing: (Bool) -> Void = { _ in }
  private(set) var server: URL?
  private var retry: Task<Void, Error>?, check: Task<Void, Error>?

  init(server: URL?, store: WKWebsiteDataStore = .default()) {
    self.server = server
    let setup = WKWebViewConfiguration()
    setup.applicationNameForUserAgent = "GeoVoice/\(Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") ?? "")"
    setup.websiteDataStore = store
    setup.preferences.inactiveSchedulingPolicy = .none   // a call has to ring while the window is closed
    setup.mediaTypesRequiringUserActionForPlayback = []
    view = WebView(frame: .zero, configuration: setup)
    super.init()
    setup.userContentController.add(self, name: "geovoice")
    setup.userContentController.addScriptMessageHandler(self, contentWorld: .page, name: "key")
    view.navigationDelegate = self
    view.uiDelegate = self
    view.pageZoom = 0.88   // the page is made for a finger
  }

  func load() {
    retry?.cancel()
    check?.cancel()
    guard let server else { return missing(true) }
    // What is there already is asked for anew, with all its files: WebKit does not try a script again that it has failed to get.
    if view.backForwardList.currentItem?.url.isOn(server) == true { view.reloadFromOrigin() } else { view.load(URLRequest(url: server, timeoutInterval: 15)) }
  }

  /// The page of the old server is there until that of the new one has come, but it is not heard any more.
  func move(to server: URL) {
    self.server = server
    load()
  }

  /// Calls a function of the page, if it is there.
  func ask(_ what: String, _ rest: Any...) {
    view.callAsyncJavaScript("window.geovoice?.[what]?.(...rest)", arguments: ["what": what, "rest": rest], in: nil, in: .page)
  }

  /// The Mac has slept, or the network has changed.
  func wake() {
    if retry == nil { ask("wake") } else { load() }
  }

  func userContentController(_: WKUserContentController, didReceive message: WKScriptMessage) {
    guard message.frameInfo.request.url?.isOn(server) == true, let body = message.body as? [String: Any], let what = body["what"] as? String else { return }
    heard(what, body["value"].flatMap { $0 is NSNull ? nil : $0 })
  }

  /// The page passes on what the server wants to have signed, or says that this login is over.
  func userContentController(_: WKUserContentController, didReceive message: WKScriptMessage,
                             replyHandler answer: @escaping @MainActor (Any?, String?) -> Void) {
    guard message.frameInfo.isMainFrame, let server, message.frameInfo.request.url?.isOn(server) == true else { return answer(nil, nil) }
    let challenge = message.body as? String
    Task {
      if let challenge { return answer(await Key.sign(challenge, for: server), nil) }
      await Key.forget(server)
      answer(nil, nil)
    }
  }

  private func failed() {
    missing(true)
    retry?.cancel()
    retry = Task {
      try await Task.sleep(for: .seconds(4))
      load()
    }
  }

  // MARK: WebKit asks

  func webView(_: WKWebView, decidePolicyFor action: WKNavigationAction) async -> WKNavigationActionPolicy {
    action.request.url?.isOn(server) == true ? .allow : .cancel
  }

  func webView(_: WKWebView, decidePolicyFor answer: WKNavigationResponse) async -> WKNavigationResponsePolicy {
    guard let status = (answer.response as? HTTPURLResponse)?.statusCode, status >= 400 else { return .allow }
    return .cancel   // didFail… follows
  }

  func webView(_: WKWebView, didCommit _: WKNavigation!) {
    for what in ["ring", "call"] { heard(what, nil) }
    check(after: 60)   // if a file hangs, neither didFinish nor didFail comes
  }

  func webView(_: WKWebView, didFinish _: WKNavigation!) {
    retry?.cancel()
    retry = nil
    missing(false)
    check(after: 5)
  }

  /// On a bad line its scripts get lost. Then nothing would ever ring, and the window may be closed.
  private func check(after seconds: Double) {
    check?.cancel()
    check = Task {
      try await Task.sleep(for: .seconds(seconds))
      if try await view.evaluateJavaScript("!!window.geovoice") as? Bool != true { failed() }
    }
  }

  func webView(_: WKWebView, didFailProvisionalNavigation _: WKNavigation!, withError error: Error) {
    if (error as? URLError)?.code != .cancelled { failed() }   // cancelled: by another load()
  }

  func webView(_: WKWebView, didFail _: WKNavigation!, withError error: Error) {
    if (error as? URLError)?.code != .cancelled { failed() }
  }

  func webViewWebContentProcessDidTerminate(_: WKWebView) {
    for what in ["ring", "call"] { heard(what, nil) }
    load()
  }

  func webView(_: WKWebView, decideMediaCapturePermissionsFor _: WKSecurityOrigin, initiatedBy frame: WKFrameInfo,
               type: WKMediaCaptureType) async -> WKPermissionDecision {
    frame.request.url?.isOn(server) == true && type == .microphone ? .grant : .deny   // macOS asks the owner itself, once
  }
}

private final class WebView: WKWebView {
  /// Loading the page again would end a call.
  override func willOpenMenu(_ menu: NSMenu, with event: NSEvent) {
    super.willOpenMenu(menu, with: event)
    for item in menu.items where item.identifier?.rawValue == "WKMenuItemIdentifierReload" { menu.removeItem(item) }
  }
}
