import AVFoundation
import SwiftUI

/// A call that comes in: a panel above everything else, on every desktop, and a ring tone.
final class Ring {
  struct Call: Equatable {
    let id: String, who: String, line: String, hint: String

    init?(_ value: Any?) {
      guard let value = value as? [String: Any], let id = value["id"] as? String else { return nil }
      self.id = id
      (who, line, hint) = (value["who"] as? String ?? "", value["line"] as? String ?? "", value["hint"] as? String ?? "")
    }
  }

  var answer: (String) -> Void = { _ in }
  var decline: (String) -> Void = { _ in }
  /// The call that rings, as the page says. nil: none, or it has been taken, declined or given up.
  var call: Call? {
    didSet {
      if call?.id != oldValue?.id { since = .now }
      if call != oldValue { draw() }
    }
  }
  var loud = true { didSet { draw() } }
  private var since = ContinuousClock.now
  private(set) var panel: NSPanel?
  private(set) lazy var tone = Self.tone()

  private func draw() {
    guard let call else {
      panel?.orderOut(nil)
      panel = nil
      tone?.stop()
      return
    }
    let view = Host(rootView: RingView(call: call, answer: { [weak self] in self?.press(self?.answer) }, decline: { [weak self] in self?.press(self?.decline) }))
    let panel = panel ?? Self.panel()
    panel.contentView = view
    panel.setContentSize(view.fittingSize)
    if let screen = NSScreen.main?.visibleFrame {   // the one the owner is working on
      panel.setFrameTopLeftPoint(NSPoint(x: screen.maxX - panel.frame.width - 14, y: screen.maxY - 14))
    }
    panel.orderFrontRegardless()
    self.panel = panel
    if !loud { tone?.stop() } else if tone?.isPlaying == false {
      tone?.currentTime = 0
      tone?.play()
    }
  }

  /// Gone at once. If it did not work the page says so, and it is there again.
  private func press(_ act: ((String) -> Void)?) {
    guard let id = call?.id, since.duration(to: .now) > .milliseconds(500) else { return }   // else the click was meant for what was there before
    call = nil
    act?(id)
  }

  private static func panel() -> NSPanel {
    let panel = NSPanel(contentRect: .zero, styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
    panel.level = .statusBar
    panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary]
    panel.hidesOnDeactivate = false
    panel.canHide = false   // it comes also while the program is hidden
    panel.worksWhenModal = true   // and while it asks something
    panel.isOpaque = false
    panel.backgroundColor = .clear
    panel.hasShadow = true
    panel.isReleasedWhenClosed = false
    return panel
  }

  /// The one of macOS. Without it a system sound, again and again.
  private static func tone() -> AVAudioPlayer? {
    let files = ["/System/Library/PrivateFrameworks/ToneLibrary.framework/Versions/A/Resources/Ringtones/Opening.m4r", "/System/Library/Sounds/Submarine.aiff"]
    let tone = files.lazy.compactMap { try? AVAudioPlayer(contentsOf: URL(fileURLWithPath: $0)) }.first
    tone?.numberOfLoops = -1
    return tone
  }
}

/// The panel never has the focus, so its first click counts.
private final class Host: NSHostingView<RingView> {
  override func acceptsFirstMouse(for _: NSEvent?) -> Bool { true }
}

struct RingView: View {
  let call: Ring.Call
  let answer: () -> Void, decline: () -> Void

  var body: some View {
    VStack(alignment: .leading, spacing: 14) {
      HStack(spacing: 12) {
        Image(systemName: "phone.arrow.down.left.fill").font(.system(size: 20)).foregroundStyle(.white)
          .frame(width: 46, height: 46).background(.green.gradient, in: .circle)
        VStack(alignment: .leading, spacing: 1) {
          Text("来电").font(.system(size: 12)).foregroundStyle(.secondary)
          Text(call.who).font(.system(size: 20, weight: .semibold)).monospacedDigit().lineLimit(1).minimumScaleFactor(0.6)
          Text("打给 \(call.line)").font(.system(size: 12)).monospacedDigit().foregroundStyle(.secondary).lineLimit(1)
        }
      }
      if !call.hint.isEmpty {
        Text(call.hint).font(.system(size: 12)).foregroundStyle(.orange).fixedSize(horizontal: false, vertical: true)
      }
      HStack(spacing: 10) {
        button("拒接", "phone.down.fill", .red, decline)
        button("接听", "phone.fill", .green, answer)
      }
    }
    .padding(16)
    .frame(width: 320)
    .background(.regularMaterial, in: .rect(cornerRadius: 20))
    .overlay { RoundedRectangle(cornerRadius: 20).strokeBorder(.primary.opacity(0.1)) }
  }

  private func button(_ name: String, _ icon: String, _ color: Color, _ press: @escaping () -> Void) -> some View {
    Button(action: press) {
      Label(name, systemImage: icon).font(.system(size: 14, weight: .semibold)).foregroundStyle(.white)
        .frame(maxWidth: .infinity, minHeight: 38).background(color.gradient, in: .rect(cornerRadius: 11)).contentShape(.rect)
    }
    .buttonStyle(.plain)
  }
}
