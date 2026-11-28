import CryptoKit
import Darwin
import Foundation

final class SyncStateStore<State: Codable> {
    let url: URL
    let legacyURL: URL
    private var countURL: URL { url.appendingPathExtension("unresolved-count") }
    private var legacyCountURL: URL { legacyURL.appendingPathExtension("unresolved-count") }

    init(url: URL) {
        self.url = url
        self.legacyURL = url.deletingPathExtension().appendingPathExtension("sealed")
    }

    func load() throws -> State? {
        guard let data = try readPrivateFile(url) else {
            if FileManager.default.fileExists(atPath: legacyURL.path) { throw IPCError.invalidFrame }
            return nil
        }
        return try JSONDecoder().decode(State.self, from: data)
    }

    func legacyState(secret: Data) throws -> State {
        let key = SymmetricKey(data: SHA256.hash(data: secret + Data("agent-state-v1".utf8)))
        let box = try AES.GCM.SealedBox(combined: Data(contentsOf: legacyURL))
        return try JSONDecoder().decode(State.self, from: AES.GCM.open(box, using: key))
    }

    func save(_ state: State) throws {
        try writePrivateFile(JSONEncoder().encode(state), to: url)
    }

    func saveLastKnownUnresolvedCount(_ count: Int) throws {
        try writePrivateFile(Data(String(count).utf8), to: countURL)
    }

    func lastKnownUnresolvedCount() -> Int {
        let data = (try? readPrivateFile(countURL)) ?? (try? Data(contentsOf: legacyCountURL))
        return max(0, data.flatMap { String(data: $0, encoding: .utf8) }.flatMap(Int.init) ?? 0)
    }

    func finishMigration() throws {
        for item in [legacyCountURL, legacyURL] {
            if unlink(item.path) != 0 && errno != ENOENT { throw POSIXError(.init(rawValue: errno) ?? .EIO) }
        }
    }

    private func readPrivateFile(_ url: URL) throws -> Data? {
        let fd = open(url.path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK)
        guard fd >= 0 else {
            if errno == ENOENT { return nil }
            throw POSIXError(.init(rawValue: errno) ?? .EIO)
        }
        let file = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
        var metadata = stat()
        guard fstat(fd, &metadata) == 0, metadata.st_mode & S_IFMT == S_IFREG,
              metadata.st_uid == getuid(), metadata.st_mode & 0o777 == 0o600 else { throw IPCError.unsafeDirectory }
        return try file.readToEnd() ?? Data()
    }

    private func writePrivateFile(_ data: Data, to url: URL) throws {
        var name = Array((url.path + ".XXXXXX").utf8CString)
        let fd = mkstemp(&name)
        guard fd >= 0 else { throw POSIXError(.init(rawValue: errno) ?? .EIO) }
        defer { unlink(name) }
        let file = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
        try file.write(contentsOf: data)
        try file.synchronize()
        try file.close()
        guard rename(name, url.path) == 0 else { throw POSIXError(.init(rawValue: errno) ?? .EIO) }
    }
}
