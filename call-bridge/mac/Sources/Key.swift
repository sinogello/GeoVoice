import CryptoKit
import Foundation

/// The key pair with which this Mac proves itself to a server, one for each address. The private key is made in the Secure Enclave and cannot
/// leave it. What is kept here is only of use to the chip that has made it. See "The key of a device" in PROTOCOL.md.
nonisolated enum Key {
  private typealias Chip = SecureEnclave.P256.Signing.PrivateKey
  /// Between the app and the chip there is a service of the system. If that does not answer, the app must not stand still with it.
  private static let queue = DispatchQueue(label: "key")
  private static func name(_ server: URL) -> String { "key \(server.absoluteString)" }

  /// The answer to what the server asks. nil: this Mac has no such chip, or what is kept is of no use to it.
  static func sign(_ challenge: String, for server: URL) async -> [String: String]? {
    await inTurn {
      guard let key = try? kept(for: server) ?? make(for: server),
            let signature = try? key.signature(for: Data("geovoice login \(challenge)".utf8)) else { return nil }
      return ["key": key.publicKey.derRepresentation.base64EncodedString(), "signature": signature.rawRepresentation.base64EncodedString()]
    }
  }

  /// The next login gets a new one.
  static func forget(_ server: URL) async {
    await inTurn { UserDefaults.standard.removeObject(forKey: name(server)) }
  }

  private static func inTurn<T: Sendable>(_ act: @escaping @Sendable () -> T) async -> T {
    await withCheckedContinuation { next in queue.async { next.resume(returning: act()) } }
  }

  private static func make(for server: URL) throws -> Chip {
    // Also while the screen is locked: a call has to ring then, too.
    let access = SecAccessControlCreateWithFlags(nil, kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly, .privateKeyUsage, nil)!
    let key = try Chip(accessControl: access), blob = key.dataRepresentation
    UserDefaults.standard.set(Data(SHA256.hash(data: blob)) + blob, forKey: name(server))
    return key
  }

  /// A checksum stands before it: over one that is damaged CryptoKit ends the app, and the service of the system falls over. One from another Mac
  /// does no harm, the chip of this one just does not sign with it.
  private static func kept(for server: URL) throws -> Chip? {
    guard let all = UserDefaults.standard.data(forKey: name(server)) else { return nil }
    let blob = Data(all.dropFirst(32))
    guard SHA256.hash(data: blob) == all.prefix(32) else { throw CocoaError(.coderReadCorrupt) }
    return try Chip(dataRepresentation: blob)
  }
}
