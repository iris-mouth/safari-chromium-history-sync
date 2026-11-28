import Foundation
import Security

public enum KeychainRootSecret {
    private static let service = ProductIdentity.keychainService
    private static let account = "root-v1"

    public static func loadLegacy() throws -> Data {
        let query: [CFString: Any] = [
            kSecClass: kSecClassGenericPassword,
            kSecAttrService: service,
            kSecAttrAccount: account,
            kSecReturnData: true,
            kSecMatchLimit: kSecMatchLimitOne,
        ]
        var result: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        if status == errSecSuccess, let data = result as? Data { return data }
        throw IPCError.keyUnavailable(status)
    }
}
