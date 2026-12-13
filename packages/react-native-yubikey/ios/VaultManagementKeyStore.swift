import Foundation
import Security

/**
 * Device-only copy of a Vault card's PIV management key, keyed by YubiKey serial.
 *
 * The first enrollment still replaces the factory management key with CSPRNG
 * bytes that never cross the JS bridge. Those bytes used to be discarded, which
 * made a second retired slot impossible to generate. They now live in the
 * keychain (`WhenUnlockedThisDeviceOnly`) so a later enrollment on THIS device
 * can authenticate and write an empty retired slot.
 *
 * A phone that does not hold this secret cannot admin the card. Signing never
 * needs it. Reset deletes it. The bytes are never logged.
 */
enum VaultManagementKeyStore {
  private static let service = "com.bsv.wallet.vault.piv-mgmt"

  static func load(serial: String) -> Data? {
    let query: [String: Any] = [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: service,
      kSecAttrAccount as String: serial,
      kSecReturnData as String: true,
      kSecMatchLimit as String: kSecMatchLimitOne
    ]
    var item: CFTypeRef?
    let status = SecItemCopyMatching(query as CFDictionary, &item)
    guard status == errSecSuccess, let data = item as? Data, !data.isEmpty else { return nil }
    return data
  }

  static func save(serial: String, key: Data) throws {
    delete(serial: serial)
    let query: [String: Any] = [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: service,
      kSecAttrAccount as String: serial,
      kSecValueData as String: key,
      kSecAttrAccessible as String: kSecAttrAccessibleWhenUnlockedThisDeviceOnly
    ]
    let status = SecItemAdd(query as CFDictionary, nil)
    guard status == errSecSuccess else {
      throw NSError(
        domain: "YubiKeyPiv",
        code: 1,
        userInfo: [NSLocalizedDescriptionKey: "VAULT_ERR:driver-unavailable:could not store the PIV management key"]
      )
    }
  }

  static func delete(serial: String) {
    let query: [String: Any] = [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: service,
      kSecAttrAccount as String: serial
    ]
    SecItemDelete(query as CFDictionary)
  }
}
