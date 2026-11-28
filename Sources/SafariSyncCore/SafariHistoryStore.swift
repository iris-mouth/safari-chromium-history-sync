import CSQLite
import CryptoKit
import Darwin
import Foundation

public enum DeliveryDisposition: String, Codable, Sendable {
    case applied
    case alreadyApplied
}

public struct DeliveryReceipt: Codable, Equatable, Sendable {
    public let eventID: String
    public let visitID: Int64
    public let generation: Int64
    public let disposition: DeliveryDisposition
    public let deliveredAt: Date
}

public struct SafariArrivalCursor: Codable, Equatable, Sendable {
    public let databaseIdentity: String
    public let visitID: Int64
    public let rowAuthenticator: Data

    public init(databaseIdentity: String, visitID: Int64, rowAuthenticator: Data) {
        self.databaseIdentity = databaseIdentity
        self.visitID = visitID
        self.rowAuthenticator = rowAuthenticator
    }
}

public struct SafariCursorInspection: Codable, Equatable, Sendable {
    public let identityMatches: Bool
    public let anchorState: String
    /// A comparison of native IDs only; this is not a count of undelivered visits.
    public let visitsAfterCursorID: Int64
    public let matchedAnchorUnixTime: Double?
    public let latestLaterUnixTime: Double?
}

public struct SafariVisit: Codable, Equatable, Sendable {
    public let visitID: Int64
    public let url: URL
}

public enum SafariHistoryError: Error, Equatable {
    case databaseUnavailable(String)
    case incompatibleSchema(String)
    case historyIdentityChanged
    case historyAnchorInvalid
    case sqlite(code: Int32, message: String)
    case invalidURL

    public var isTransientContention: Bool {
        switch self {
        case let .sqlite(code, _):
            code == SQLITE_BUSY || code == SQLITE_LOCKED
        default:
            false
        }
    }
}

public final class SafariHistoryStore: @unchecked Sendable {
    private let databaseURL: URL
    private let ledgerURL: URL
    private let schema: SafariHistorySchema
    private let lock = NSLock()

    public init(databaseURL: URL, ledgerURL: URL? = nil, schema: SafariHistorySchema = .historyV1) {
        self.databaseURL = databaseURL
        self.schema = schema
        self.ledgerURL = ledgerURL ?? databaseURL
            .deletingLastPathComponent()
            .appendingPathComponent("SafariSync-delivery-ledger.sqlite")
    }

    public func validateAccessAndSchema() throws {
        try lock.withLock {
            let db = try Connection(path: databaseURL.path)
            defer { db.close() }
            try validateSchema(db)
        }
    }

    public func arrivalBaseline() throws -> SafariArrivalCursor {
        try lock.withLock {
            let db = try Connection(path: databaseURL.path)
            defer { db.close() }
            try validateSchema(db)
            let query = try db.prepare("""
              SELECT hv.id, hi.url, hv.visit_time
              FROM history_visits hv JOIN history_items hi ON hi.id = hv.history_item
              ORDER BY hv.id DESC LIMIT 1
              """)
            defer { sqlite3_finalize(query) }
            switch sqlite3_step(query) {
            case SQLITE_ROW:
                let id = sqlite3_column_int64(query, 0)
                let url = columnText(query, index: 1)
                let time = sqlite3_column_double(query, 2)
                return SafariArrivalCursor(
                    databaseIdentity: try databaseIdentity(),
                    visitID: id,
                    rowAuthenticator: rowDigest(id: id, url: url, time: time)
                )
            case SQLITE_DONE:
                return SafariArrivalCursor(
                    databaseIdentity: try databaseIdentity(),
                    visitID: 0,
                    rowAuthenticator: rowDigest(id: 0, url: "EMPTY", time: 0)
                )
            default: throw db.error()
            }
        }
    }

    func currentVisits(_ visits: [(id: Int64, url: URL, milliseconds: Double)],
                       cursor: SafariArrivalCursor) throws -> Set<Int64> {
        try lock.withLock {
            guard try databaseIdentity() == cursor.databaseIdentity else { throw SafariHistoryError.historyIdentityChanged }
            let db = try Connection(path: databaseURL.path, readOnly: true)
            defer { db.close() }
            try db.exec("BEGIN")
            defer { try? db.exec("ROLLBACK") }
            try validateSchema(db)
            try validateAnchor(cursor, db: db)
            let query = try db.prepare("SELECT i.url,v.visit_time FROM history_visits v JOIN history_items i ON i.id=v.history_item WHERE v.id=?")
            defer { sqlite3_finalize(query) }
            var current = Set<Int64>()
            for visit in visits {
                sqlite3_reset(query)
                sqlite3_bind_int64(query, 1, visit.id)
                switch sqlite3_step(query) {
                case SQLITE_ROW:
                    let milliseconds = (sqlite3_column_double(query, 1) + 978_307_200) * 1000
                    if URL(string: columnText(query, index: 0)) == visit.url && abs(milliseconds - visit.milliseconds) < 0.001 {
                        current.insert(visit.id)
                    }
                case SQLITE_DONE: break
                default: throw db.error()
                }
            }
            guard try databaseIdentity() == cursor.databaseIdentity else { throw SafariHistoryError.historyIdentityChanged }
            return current
        }
    }

    /// Diagnostic only: never advances the cursor or returns URLs, titles or keys.
    public func inspectCursor(_ cursor: SafariArrivalCursor) throws -> SafariCursorInspection {
        try lock.withLock {
            let identity = try databaseIdentity()
            let db = try Connection(path: databaseURL.path, readOnly: true)
            defer { db.close() }
            try db.exec("PRAGMA query_only=ON")
            try db.exec("BEGIN")
            defer { try? db.exec("ROLLBACK") }
            try validateSchema(db)
            let anchor: String
            var anchorTime: Double?
            if cursor.visitID == 0 {
                anchor = rowDigest(id: 0, url: "EMPTY", time: 0) == cursor.rowAuthenticator ? "matches" : "changed"
            } else {
                let query = try db.prepare("""
                  SELECT hi.url, hv.visit_time FROM history_visits hv
                  JOIN history_items hi ON hi.id=hv.history_item WHERE hv.id=?
                  """)
                defer { sqlite3_finalize(query) }
                sqlite3_bind_int64(query, 1, cursor.visitID)
                switch sqlite3_step(query) {
                case SQLITE_DONE: anchor = "missing"
                case SQLITE_ROW:
                    let visitTime = sqlite3_column_double(query, 1)
                    let value = rowDigest(id: cursor.visitID, url: columnText(query, index: 0),
                                        time: visitTime)
                    anchor = value == cursor.rowAuthenticator ? "matches" : "changed"
                    let unixTime = visitTime + 978_307_200
                    if anchor == "matches", unixTime.isFinite { anchorTime = unixTime }
                default: throw db.error()
                }
            }
            let count = try db.prepare("SELECT count(*),max(visit_time) FROM history_visits WHERE id>?")
            defer { sqlite3_finalize(count) }
            sqlite3_bind_int64(count, 1, cursor.visitID)
            guard sqlite3_step(count) == SQLITE_ROW else { throw db.error() }
            guard try databaseIdentity() == identity else { throw SafariHistoryError.historyIdentityChanged }
            let latestValue = sqlite3_column_double(count, 1) + 978_307_200
            let latest: Double? = sqlite3_column_type(count, 1) != SQLITE_NULL && latestValue.isFinite ? latestValue : nil
            return SafariCursorInspection(identityMatches: identity == cursor.databaseIdentity,
                                          anchorState: anchor, visitsAfterCursorID: sqlite3_column_int64(count, 0),
                                          matchedAnchorUnixTime: anchorTime, latestLaterUnixTime: latest)
        }
    }

    public func newVisits(
        after cursor: SafariArrivalCursor,
        limit: Int = 128
    ) throws -> (events: [SafariVisit], cursor: SafariArrivalCursor) {
        try lock.withLock {
            let currentIdentity = try databaseIdentity()
            guard cursor.databaseIdentity == currentIdentity else {
                throw SafariHistoryError.historyIdentityChanged
            }
            let db = try Connection(path: databaseURL.path)
            defer { db.close() }
            try validateSchema(db)
            try validateAnchor(cursor, db: db)
            let query = try db.prepare("""
              SELECT hv.id, hi.url, hv.visit_time
              FROM history_visits hv JOIN history_items hi ON hi.id = hv.history_item
              WHERE hv.id > ? ORDER BY hv.id ASC LIMIT ?
              """)
            defer { sqlite3_finalize(query) }
            sqlite3_bind_int64(query, 1, cursor.visitID)
            sqlite3_bind_int(query, 2, Int32(max(1, min(limit, 128))))
            var events: [SafariVisit] = []
            var next = cursor
            while true {
                let result = sqlite3_step(query)
                if result == SQLITE_DONE { return (events, next) }
                guard result == SQLITE_ROW else { throw db.error() }
                let id = sqlite3_column_int64(query, 0)
                let source = columnText(query, index: 1)
                let time = sqlite3_column_double(query, 2)
                if let url = URL(string: source), ["http", "https"].contains(url.scheme ?? "") {
                    events.append(SafariVisit(visitID: id, url: url))
                }
                next = SafariArrivalCursor(
                    databaseIdentity: cursor.databaseIdentity,
                    visitID: id,
                    rowAuthenticator: rowDigest(id: id, url: source, time: time)
                )
            }
        }
    }

    public func insertBrowserVisit(
        eventID: String,
        url: URL,
        title: String?,
        deliveredAt: Date,
        validating cursor: SafariArrivalCursor? = nil
    ) throws -> DeliveryReceipt {
        guard ["http", "https"].contains(url.scheme?.lowercased() ?? "") else {
            throw SafariHistoryError.invalidURL
        }
        return try lock.withLock {
            let ledger = try DeliveryLedger(url: ledgerURL)
            if cursor == nil, let receipt = try ledger.entry(eventID)?.completedReceipt(eventID) {
                return receipt
            }
            let db = try Connection(path: databaseURL.path)
            defer { db.close() }
            try db.exec("BEGIN IMMEDIATE")
            do {
                try validateSchema(db)
                if let cursor {
                    guard cursor.databaseIdentity == (try databaseIdentity()) else {
                        throw SafariHistoryError.historyIdentityChanged
                    }
                    try validateAnchor(cursor, db: db)
                }
                let entry = try ledger.entry(eventID)
                if let receipt = entry?.completedReceipt(eventID) {
                    try db.exec("COMMIT")
                    return receipt
                }
                let safariTime = entry?.safariTime ?? deliveredAt.timeIntervalSinceReferenceDate
                if let entry, let existing = try existingVisit(db, url: url.absoluteString, entry: entry) {
                    try db.exec("COMMIT")
                    try ledger.complete(eventID: eventID, visitID: existing.id, generation: existing.generation)
                    return DeliveryReceipt(
                        eventID: eventID,
                        visitID: existing.id,
                        generation: existing.generation,
                        disposition: .alreadyApplied,
                        deliveredAt: Date(timeIntervalSinceReferenceDate: safariTime)
                    )
                }

                let itemID = try ensureHistoryItem(db, url: url.absoluteString)
                let generation = try nextGeneration(db)
                let statement = try db.prepare("""
                    INSERT INTO history_visits (
                      history_item, visit_time, title, load_successful, http_non_get,
                      synthesized, redirect_source, redirect_destination, origin,
                      generation, attributes, score
                    ) VALUES (?, ?, ?, 1, 0, 0, NULL, NULL, 0, ?, 0, 0)
                    """)
                defer { sqlite3_finalize(statement) }
                sqlite3_bind_int64(statement, 1, itemID)
                sqlite3_bind_double(statement, 2, safariTime)
                bindText(statement, index: 3, value: title ?? url.absoluteString)
                sqlite3_bind_int64(statement, 4, generation)
                try stepDone(statement, db: db)
                let visitID = sqlite3_last_insert_rowid(db.handle)

                let update = try db.prepare("""
                    UPDATE history_items
                    SET visit_count = visit_count + 1,
                        should_recompute_derived_visit_counts = 1
                    WHERE id = ?
                    """)
                defer { sqlite3_finalize(update) }
                sqlite3_bind_int64(update, 1, itemID)
                try stepDone(update, db: db)
                try ledger.stage(eventID: eventID, safariTime: safariTime, visitID: visitID, generation: generation)
                try db.exec("COMMIT")
                try ledger.complete(eventID: eventID, visitID: visitID, generation: generation)
                return DeliveryReceipt(
                    eventID: eventID,
                    visitID: visitID,
                    generation: generation,
                    disposition: .applied,
                    deliveredAt: Date(timeIntervalSinceReferenceDate: safariTime)
                )
            } catch {
                try? db.exec("ROLLBACK")
                throw error
            }
        }
    }

    public func needsCloudTrigger() throws -> Bool {
        try lock.withLock {
            let db = try Connection(path: databaseURL.path)
            defer { db.close() }
            try validateSchema(db)
            let values = try generations(db)
            return values.current > values.synced
        }
    }

    func committedReceipts(_ deliveries: [CloudDelivery], validating cursor: SafariArrivalCursor) throws -> [DeliveryReceipt] {
        guard !deliveries.isEmpty else { return [] }
        return try lock.withLock {
            let ledger = try DeliveryLedger(url: ledgerURL)
            let db = try Connection(path: databaseURL.path, readOnly: true)
            defer { db.close() }
            try db.exec("BEGIN")
            defer { try? db.exec("ROLLBACK") }
            guard try databaseIdentity() == cursor.databaseIdentity else { throw SafariHistoryError.historyIdentityChanged }
            try validateSchema(db)
            try validateAnchor(cursor, db: db)
            var receipts: [DeliveryReceipt] = []
            for delivery in deliveries {
                guard let entry = try ledger.entry(delivery.id) else { continue }
                if let receipt = entry.completedReceipt(delivery.id) {
                    receipts.append(receipt)
                } else if let existing = try existingVisit(db, url: delivery.url.absoluteString, entry: entry) {
                    try ledger.complete(eventID: delivery.id, visitID: existing.id, generation: existing.generation)
                    receipts.append(DeliveryReceipt(eventID: delivery.id, visitID: existing.id, generation: existing.generation,
                        disposition: .alreadyApplied, deliveredAt: Date(timeIntervalSinceReferenceDate: entry.safariTime)))
                }
            }
            guard try databaseIdentity() == cursor.databaseIdentity else { throw SafariHistoryError.historyIdentityChanged }
            return receipts
        }
    }

    public func cloudSnapshot(deliveries: [CloudDelivery]) throws -> SafariCloudSnapshot {
        try lock.withLock {
            let db = try Connection(path: databaseURL.path)
            defer { db.close() }
            try db.exec("BEGIN")
            defer { try? db.exec("ROLLBACK") }
            try validateSchema(db)
            let checkpoint = try generations(db).synced
            var matching = Set<String>()
            for entry in deliveries {
                guard let rawID = entry.destinationVisitID, let id = Int64(rawID),
                      let time = entry.destinationTime, let generation = entry.generation else { continue }
                let query = try db.prepare("""
                  SELECT hi.url, hv.visit_time, hv.generation FROM history_visits hv
                  JOIN history_items hi ON hi.id = hv.history_item WHERE hv.id = ?
                  """)
                defer { sqlite3_finalize(query) }
                sqlite3_bind_int64(query, 1, id)
                let result = sqlite3_step(query)
                guard result == SQLITE_ROW || result == SQLITE_DONE else { throw db.error() }
                if result == SQLITE_ROW, columnText(query, index: 0) == entry.url.absoluteString,
                   abs(sqlite3_column_double(query, 1) - time.timeIntervalSinceReferenceDate) < 0.000001,
                   sqlite3_column_int64(query, 2) == generation {
                    matching.insert(rawID)
                }
            }
            return SafariCloudSnapshot(databaseIdentity: try databaseIdentity(), checkpoint: checkpoint,
                matchingVisitIDs: matching)
        }
    }

    private func validateSchema(_ db: Connection) throws {
        try schema.validate(db)
        _ = try generations(db)
    }

    private func generations(_ db: Connection) throws -> (current: Int64, synced: Int64) {
        let statement = try db.prepare("""
          SELECT key, value FROM metadata
          WHERE key IN ('current_generation', 'last_synced_generation')
          """)
        defer { sqlite3_finalize(statement) }
        var values: [String: Int64] = [:]
        while true {
            let result = sqlite3_step(statement)
            if result == SQLITE_DONE { break }
            guard result == SQLITE_ROW else { throw db.error() }
            let type = sqlite3_column_type(statement, 1)
            let raw = sqlite3_column_text(statement, 1)
            let count = Int(sqlite3_column_bytes(statement, 1))
            let text = raw.map { String(decoding: UnsafeBufferPointer(start: $0, count: count), as: UTF8.self) }
            guard type == SQLITE_INTEGER || type == SQLITE_TEXT,
                  let text, let value = Int64(text), value >= 0, value < Int64.max else {
                throw SafariHistoryError.incompatibleSchema("invalid history generation")
            }
            values[columnText(statement, index: 0)] = value
        }
        guard let current = values["current_generation"], let synced = values["last_synced_generation"] else {
            throw SafariHistoryError.incompatibleSchema("missing history generation")
        }
        return (current, synced)
    }

    func migratedCursor(_ cursor: SafariArrivalCursor, secret: Data) throws -> SafariArrivalCursor {
        try lock.withLock {
            let db = try Connection(path: databaseURL.path, readOnly: true)
            defer { db.close() }
            try validateSchema(db)
            let bytes = try anchorBytes(cursor, db: db)
            let digest: Data
            if let bytes, HMAC<SHA256>.isValidAuthenticationCode(cursor.rowAuthenticator, authenticating: bytes,
                                                                 using: SymmetricKey(data: secret)) {
                digest = Data(SHA256.hash(data: bytes))
            } else {
                let invalidAnchorDigest = Data()
                digest = invalidAnchorDigest
            }
            return SafariArrivalCursor(databaseIdentity: cursor.databaseIdentity, visitID: cursor.visitID, rowAuthenticator: digest)
        }
    }

    private func validateAnchor(_ cursor: SafariArrivalCursor, db: Connection) throws {
        guard let bytes = try anchorBytes(cursor, db: db), Data(SHA256.hash(data: bytes)) == cursor.rowAuthenticator else {
            throw SafariHistoryError.historyAnchorInvalid
        }
    }

    private func anchorBytes(_ cursor: SafariArrivalCursor, db: Connection) throws -> Data? {
        if cursor.visitID == 0 { return rowBytes(id: 0, url: "EMPTY", time: 0) }
        let query = try db.prepare("""
          SELECT hi.url, hv.visit_time FROM history_visits hv
          JOIN history_items hi ON hi.id = hv.history_item WHERE hv.id = ?
          """)
        defer { sqlite3_finalize(query) }
        sqlite3_bind_int64(query, 1, cursor.visitID)
        switch sqlite3_step(query) {
        case SQLITE_ROW: return rowBytes(id: cursor.visitID, url: columnText(query, index: 0), time: sqlite3_column_double(query, 1))
        case SQLITE_DONE: return nil
        default: throw db.error()
        }
    }

    private func databaseIdentity() throws -> String {
        var info = stat()
        guard stat(databaseURL.path, &info) == 0 else {
            throw SafariHistoryError.databaseUnavailable(databaseURL.path)
        }
        return "\(info.st_dev):\(info.st_ino)"
    }

    private func rowBytes(id: Int64, url: String, time: Double) -> Data {
        Data("\(id)\n\(url)\n\(time.bitPattern)".utf8)
    }

    private func rowDigest(id: Int64, url: String, time: Double) -> Data {
        Data(SHA256.hash(data: rowBytes(id: id, url: url, time: time)))
    }

    private func ensureHistoryItem(_ db: Connection, url: String) throws -> Int64 {
        let insert = try db.prepare("""
          INSERT OR IGNORE INTO history_items (
            url, domain_expansion, visit_count, daily_visit_counts,
            weekly_visit_counts, autocomplete_triggers,
            should_recompute_derived_visit_counts, visit_count_score, status_code
          ) VALUES (?, NULL, 0, X'', NULL, NULL, 1, 0, 0)
          """)
        defer { sqlite3_finalize(insert) }
        bindText(insert, index: 1, value: url)
        try stepDone(insert, db: db)

        let query = try db.prepare("SELECT id FROM history_items WHERE url = ?")
        defer { sqlite3_finalize(query) }
        bindText(query, index: 1, value: url)
        guard sqlite3_step(query) == SQLITE_ROW else { throw db.error() }
        return sqlite3_column_int64(query, 0)
    }

    private func existingVisit(_ db: Connection, url: String, entry: DeliveryLedger.Entry) throws -> (id: Int64, generation: Int64)? {
        guard entry.canRecover else { return nil }
        let query = try db.prepare("""
          SELECT hv.id, hv.generation
          FROM history_visits hv JOIN history_items hi ON hi.id = hv.history_item
          WHERE hi.url = ? AND hv.visit_time = ? AND (? IS NULL OR (hv.id = ? AND hv.generation = ?))
          ORDER BY hv.id DESC LIMIT 1
          """)
        defer { sqlite3_finalize(query) }
        bindText(query, index: 1, value: url)
        sqlite3_bind_double(query, 2, entry.safariTime)
        if let id = entry.visitID, let generation = entry.generation {
            sqlite3_bind_int64(query, 3, id)
            sqlite3_bind_int64(query, 4, id)
            sqlite3_bind_int64(query, 5, generation)
        }
        let result = sqlite3_step(query)
        if result == SQLITE_DONE { return nil }
        guard result == SQLITE_ROW else { throw db.error() }
        return (sqlite3_column_int64(query, 0), sqlite3_column_int64(query, 1))
    }

    private func nextGeneration(_ db: Connection) throws -> Int64 {
        let values = try generations(db)
        let next = max(values.current, values.synced) + 1
        let update = try db.prepare("""
          INSERT INTO metadata(key, value) VALUES ('current_generation', ?)
          ON CONFLICT(key) DO UPDATE SET value = excluded.value
          """)
        defer { sqlite3_finalize(update) }
        sqlite3_bind_int64(update, 1, next)
        try stepDone(update, db: db)
        return next
    }
}

private final class DeliveryLedger {
    struct Entry {
        let safariTime: Double
        let visitID: Int64?
        let generation: Int64?
        let applied: Bool
        let canRecover: Bool

        func completedReceipt(_ eventID: String) -> DeliveryReceipt? {
            guard applied, let visitID, let generation else { return nil }
            return DeliveryReceipt(eventID: eventID, visitID: visitID, generation: generation,
                                   disposition: .alreadyApplied, deliveredAt: Date(timeIntervalSinceReferenceDate: safariTime))
        }
    }

    private let db: Connection
    init(url: URL) throws {
        db = try Connection(path: url.path, create: true)
        try db.exec("""
          CREATE TABLE IF NOT EXISTS deliveries (
            event_id TEXT PRIMARY KEY,
            safari_time REAL NOT NULL,
            state TEXT NOT NULL,
            visit_id INTEGER,
            generation INTEGER
          )
          """)
    }

    func stage(eventID: String, safariTime: Double, visitID: Int64, generation: Int64) throws {
        // A newer reservation can reuse a visit ID and generation after a Safari rollback.
        // Replacing the entry makes its ledger rowid reflect the latest reservation order.
        let statement = try db.prepare("""
          INSERT OR REPLACE INTO deliveries(event_id, safari_time, state, visit_id, generation)
          VALUES (?, ?, 'APPLYING', ?, ?)
          """)
        defer { sqlite3_finalize(statement) }
        bindText(statement, index: 1, value: eventID)
        sqlite3_bind_double(statement, 2, safariTime)
        sqlite3_bind_int64(statement, 3, visitID)
        sqlite3_bind_int64(statement, 4, generation)
        try stepDone(statement, db: db)
    }

    func complete(eventID: String, visitID: Int64, generation: Int64) throws {
        let statement = try db.prepare("""
          UPDATE deliveries SET state = 'APPLIED', visit_id = ?, generation = ?
          WHERE event_id = ?
          """)
        defer { sqlite3_finalize(statement) }
        sqlite3_bind_int64(statement, 1, visitID)
        sqlite3_bind_int64(statement, 2, generation)
        bindText(statement, index: 3, value: eventID)
        try stepDone(statement, db: db)
    }

    func entry(_ eventID: String) throws -> Entry? {
        let query = try db.prepare("""
          SELECT d.safari_time, d.visit_id, d.generation, d.state,
                 CASE WHEN d.state='APPLYING' THEN NOT EXISTS(
                   SELECT 1 FROM deliveries newer WHERE newer.rowid>d.rowid AND newer.visit_id=d.visit_id
                     AND newer.generation=d.generation AND newer.safari_time=d.safari_time
                 ) ELSE 0 END
          FROM deliveries d WHERE d.event_id=?
          """)
        defer { sqlite3_finalize(query) }
        bindText(query, index: 1, value: eventID)
        let result = sqlite3_step(query)
        if result == SQLITE_DONE { return nil }
        guard result == SQLITE_ROW else { throw db.error() }
        return Entry(safariTime: sqlite3_column_double(query, 0),
                     visitID: sqlite3_column_type(query, 1) == SQLITE_NULL ? nil : sqlite3_column_int64(query, 1),
                     generation: sqlite3_column_type(query, 2) == SQLITE_NULL ? nil : sqlite3_column_int64(query, 2),
                     applied: columnText(query, index: 3) == "APPLIED", canRecover: sqlite3_column_int(query, 4) != 0)
    }
}

final class Connection {
    fileprivate var handle: OpaquePointer?
    init(path: String, create: Bool = false, readOnly: Bool = false) throws {
        precondition(!(create && readOnly))
        let flags = readOnly ? SQLITE_OPEN_READONLY : SQLITE_OPEN_READWRITE | (create ? SQLITE_OPEN_CREATE : 0)
        guard sqlite3_open_v2(path, &handle, flags, nil) == SQLITE_OK else {
            close()
            throw SafariHistoryError.databaseUnavailable(path)
        }
        sqlite3_busy_timeout(handle, 5_000)
    }
    deinit { close() }
    func close() { sqlite3_close(handle); handle = nil }
    func exec(_ sql: String) throws {
        guard sqlite3_exec(handle, sql, nil, nil, nil) == SQLITE_OK else { throw error() }
    }
    func prepare(_ sql: String) throws -> OpaquePointer? {
        var statement: OpaquePointer?
        guard sqlite3_prepare_v2(handle, sql, -1, &statement, nil) == SQLITE_OK else { throw error() }
        return statement
    }
    func error() -> SafariHistoryError {
        SafariHistoryError.sqlite(
            code: sqlite3_errcode(handle),
            message: String(cString: sqlite3_errmsg(handle))
        )
    }
}

private func bindText(_ statement: OpaquePointer?, index: Int32, value: String) {
    sqlite3_bind_text(statement, index, value, -1, unsafeBitCast(-1, to: sqlite3_destructor_type.self))
}

private func stepDone(_ statement: OpaquePointer?, db: Connection) throws {
    guard sqlite3_step(statement) == SQLITE_DONE else { throw db.error() }
}

private func columnText(_ statement: OpaquePointer?, index: Int32) -> String {
    guard let raw = sqlite3_column_text(statement, index) else { return "" }
    return String(cString: raw)
}
