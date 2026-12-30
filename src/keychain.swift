// Standalone ReachBot.ai credential store. Adapted from ReachBot, MIT, JessicJ 2026.
import Foundation
import Security
func emit(_ value: [String: Any]) {
    if let data = try? JSONSerialization.data(withJSONObject: value) { FileHandle.standardOutput.write(data) }
}
do {
    let input = FileHandle.standardInput.readDataToEndOfFile()
    guard input.count <= 131072,
          let request = try JSONSerialization.jsonObject(with: input) as? [String: String],
          let operation = request["operation"], let account = request["account"], !account.isEmpty else { throw NSError(domain: "input", code: 1) }
    let query: [String: Any] = [kSecClass as String: kSecClassGenericPassword,
        kSecAttrService as String: "ReachBot.ai Gmail", kSecAttrAccount as String: account]
    if operation == "read" {
        var lookup = query
        lookup[kSecReturnData as String] = true
        lookup[kSecMatchLimit as String] = kSecMatchLimitOne
        var result: CFTypeRef?
        let status = SecItemCopyMatching(lookup as CFDictionary, &result)
        if status == errSecItemNotFound { emit(["ok": true, "missing": true]) }
        else if status == errSecSuccess, let data = result as? Data, let value = String(data: data, encoding: .utf8) { emit(["ok": true, "value": value]) }
        else { emit(["ok": false]) }
    } else if operation == "write", let value = request["value"], let bytes = value.data(using: .utf8) {
        let update: [String: Any] = [kSecValueData as String: bytes]
        var status = SecItemUpdate(query as CFDictionary, update as CFDictionary)
        if status == errSecItemNotFound {
            var create = query
            create[kSecValueData as String] = bytes
            create[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
            status = SecItemAdd(create as CFDictionary, nil)
        }
        emit(["ok": status == errSecSuccess])
    } else if operation == "remove" {
        let status = SecItemDelete(query as CFDictionary)
        emit(["ok": status == errSecSuccess || status == errSecItemNotFound])
    } else { emit(["ok": false]) }
} catch { emit(["ok": false]) }
