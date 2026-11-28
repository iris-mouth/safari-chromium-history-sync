import CSQLite
import Foundation
import SafariSyncCore

enum DeliveryQueueTests {
    static func repeatedSafariDeliveries() throws {
        let fixture = try HistoryFixture()
        let url = URL(string: "https://repeat.example/")!
        let time = Date(timeIntervalSinceReferenceDate: 900_000_000)
        func apply(_ event: String) throws -> DeliveryReceipt {
            let store = SafariHistoryStore(databaseURL: fixture.url, ledgerURL: fixture.ledgerURL)
            return try store.insertBrowserVisit(eventID: event, url: url, title: event, deliveredAt: time)
        }
        try fixture.insertSafariVisit(url: url.absoluteString)
        let first = try apply("first")
        let second = try apply("second")
        try expect(try fixture.scalarInt("SELECT count(*) FROM history_visits"), 3, "two arrivals and the preexisting native visit")
        try expect(first.visitID != second.visitID, true, "distinct arrivals receive distinct IDs")
        try execute("UPDATE deliveries SET state='APPLYING' WHERE event_id='first'", at: fixture.ledgerURL)
        let retry = try apply("first")
        try expect(retry.visitID, first.visitID, "recovery finds the original row despite a later same-time visit")
        try expect(retry.generation, first.generation, "recovery keeps its original generation")
        try expect(retry.disposition, .alreadyApplied, "recovery recognizes the committed write")
        try expect(try fixture.scalarInt("SELECT count(*) FROM history_visits"), 3, "retry never adds a fourth visit")
        try execute("""
            INSERT INTO deliveries(event_id,safari_time,state,visit_id,generation)
            VALUES('rolled-back',900000000,'APPLYING',\(second.visitID + 1),\(second.generation + 1))
            """, at: fixture.ledgerURL)
        let later = try apply("later")
        let interrupted = try apply("rolled-back")
        try expect(interrupted.visitID != later.visitID, true, "a rolled-back intent cannot claim a later event that reused its row")
    }

    static func reportsUnreadableVisits() throws {
        let fixture = try HistoryFixture()
        let store = SafariHistoryStore(databaseURL: fixture.url, ledgerURL: fixture.ledgerURL)
        let cursor = try store.arrivalBaseline()
        try fixture.insertSafariVisit(url: "https://cursor.example/")
        let pageSize = try fixture.scalarInt("PRAGMA page_size")
        let rootPage = try fixture.scalarInt("SELECT rootpage FROM sqlite_schema WHERE name='history_visits'")
        let file = try FileHandle(forWritingTo: fixture.url)
        try file.seek(toOffset: UInt64((rootPage - 1) * pageSize))
        try file.write(contentsOf: Data([0]))
        try file.close()
        for check in ["baseline", "arrivals"] {
            do {
                if check == "baseline" { _ = try store.arrivalBaseline() }
                else { _ = try store.newVisits(after: cursor) }
                throw IntegrationFailure.assertion("\(check) accepted an unreadable visit table")
            } catch SafariHistoryError.sqlite(let code, _) { try expect(code, SQLITE_CORRUPT, "surface the SQLite read failure") }
        }
    }

    static func rejectsFutureACK() throws {
        let fixture = try HistoryFixture()
        let agent = CloudDeliveryTests.service(fixture)
        _ = try agent.selectProfile(CloudDeliveryTests.profile)
        try fixture.insertSafariVisit(url: "https://ack.example/one")
        let pull = ["operation": "pull", "stream": "safariToBrowser"]
        let first = (try CloudDeliveryTests.exchange(agent, pull)["events"] as! [[String: Any]])[0]
        let receipt = ["eventId": first["eventId"]!, "sequence": first["sequence"]!,
                       "visitId": "confirmed", "visitTime": Date().timeIntervalSince1970 * 1000]
        let response = try CloudDeliveryTests.exchange(agent, ["operation": "ack", "stream": "safariToBrowser",
            "throughSequence": 99, "localReceipts": [receipt]])
        try expect(response["code"] as? String, "INVALID_RECEIPT", "unissued sequence is rejected")
        try expect(try agent.status().pendingSafariToBrowser, 1, "unissued sequence leaves current work queued")
        var state = try JSONSerialization.jsonObject(with: Data(contentsOf: fixture.stateURL)) as! [String: Any]
        state["browserACKSequences"] = [CloudDeliveryTests.profile: 99]
        try JSONSerialization.data(withJSONObject: state).write(to: fixture.stateURL)
        let retry = try CloudDeliveryTests.exchange(agent, ["operation": "ack", "stream": "safariToBrowser",
            "throughSequence": first["sequence"]!, "localReceipts": [receipt]])
        try expect(retry["status"] as? String, "ACKNOWLEDGED", "valid ACK repairs a previously advanced watermark")
        try expect(try agent.status().pendingSafariToBrowser, 0, "valid ACK releases queued work")
    }

    static func fullJournalReturnsPartialPage() throws {
        let fixture = try HistoryFixture()
        let agent = CloudDeliveryTests.service(fixture)
        _ = try agent.selectProfile(CloudDeliveryTests.profile)
        for id in 1...3 { try fixture.insertSafariVisit(url: "https://capacity.example/\(id)") }
        let pull: [String: Any] = ["operation": "pull", "stream": "safariToBrowser"]
        _ = try CloudDeliveryTests.exchange(agent, pull.merging(["limit": 1]) { _, value in value })
        var state = try JSONSerialization.jsonObject(with: Data(contentsOf: fixture.stateURL)) as! [String: Any]
        var cloud = state["cloud"] as! [String: Any]
        var rows = cloud["deliveries"] as! [[String: Any]]
        var filler = rows[0]
        for n in 0..<(CloudDeliveryCoordinator.capacity - 2) {
            filler["id"] = "held-\(n)"
            rows.append(filler)
        }
        cloud["deliveries"] = rows
        state["cloud"] = cloud
        try JSONSerialization.data(withJSONObject: state).write(to: fixture.stateURL)
        let page = try CloudDeliveryTests.exchange(agent, pull)
        let urls = (page["events"] as! [[String: Any]]).compactMap { $0["url"] as? String }
        try expect(urls, ["https://capacity.example/1", "https://capacity.example/2"], "already reserved and last free slot are deliverable")
        try expect(page["hasMore"] as? Bool, true, "unreserved tail stays queued")
        try expect(try agent.status().pendingSafariToBrowser, 3, "backpressure does not discard visits")
    }

    static func skipsOversizedVisits() throws {
        let pair = try Pair()
        let huge = "https://oversize.example/" + String(repeating: "x", count: 512 * 1024)
        try pair.safari.insertSafariVisit(url: huge)
        try pair.safari.insertSafariVisit(url: "https://fits.example/")
        let time = Int64(Date().timeIntervalSince1970 * 1_000_000) + 11_644_473_600_000_000 + 1_000_000
        try pair.chromium.exec("""
            INSERT INTO urls VALUES(1,'\(huge)',NULL),(2,'https://fits-chromium.example/',NULL);
            INSERT INTO visits SELECT id,id,\(time)+id FROM urls;
            """)
        try pair.collector.collectAll()
        try expect(try pair.collector.statuses().reduce(0) { $0 + $1.count }, 4, "large visits remain available in the Viewer")
        let confirm = try JSONSerialization.jsonObject(with: JSONEncoder().encode(pair.collector.browserCandidates())) as! [[String: Any]]
        try expect(confirm.compactMap { $0["url"] as? String }, ["https://fits-chromium.example/"], "normal confirmation follows an oversized Chromium URL")
        let collection = pair.directory.appendingPathComponent("collection.sqlite")
        try execute("CREATE TRIGGER fail_finish BEFORE DELETE ON delivery_candidates BEGIN SELECT RAISE(ABORT,'interrupted'); END", at: collection)
        do {
            _ = try pair.pull(limit: 128, confirmed: confirm.map { $0["event"] as! String })
            throw IntegrationFailure.assertion("collection completion should be interrupted")
        } catch HistoryCollectionError.sqlite { }
        try execute("DROP TRIGGER fail_finish", at: collection)
        let page = try pair.pull(limit: 128, confirmed: confirm.map { $0["event"] as! String })
        let urls = (page["events"] as! [[String: Any]]).compactMap { $0["url"] as? String }
        try expect(urls, ["https://fits.example/"], "normal Safari visit reaches the page")
        try expect(try pair.agent.status().unrecoverableCount, 2, "one oversized visit per direction counted")
        _ = try pair.pull()
        try expect(try pair.agent.status().unrecoverableCount, 2, "retry does not count the same skip again")
        try expect(try pair.safari.scalarInt("SELECT COUNT(*) FROM history_visits"), 3, "confirmed normal Chromium visit reaches Safari")
    }

    private final class Pair {
        let safari: HistoryFixture
        let chromium: HistoryFixture
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent("delivery-queue-\(UUID())")
        let collector: HistoryCollector
        let agent: AgentService
        let revision: String
        let profile = "edge:queue"

        init() throws {
            safari = try HistoryFixture()
            chromium = try HistoryFixture()
            collector = try HistoryCollector(databaseURL: directory.appendingPathComponent("collection.sqlite"))
            agent = AgentService(history: SafariHistoryStore(databaseURL: safari.url, ledgerURL: safari.ledgerURL),
                                 stateURL: safari.stateURL, collector: collector)
            try chromium.exec("CREATE TABLE urls(id INTEGER PRIMARY KEY,url TEXT,title TEXT); CREATE TABLE visits(id INTEGER PRIMARY KEY,url INTEGER,visit_time INTEGER)")
            try collector.configure([
                HistoryCollectionSource(id: "safari:default", browser: .safari, browserType: "Safari", profileName: "", path: safari.url.path),
                HistoryCollectionSource(id: "edge:test", browser: .chromium, browserType: "Edge", profileName: "Test", path: chromium.url.path)
            ], pairEnabled: true)
            try collector.collectAll()
            guard let pair = try collector.pair() else { throw IntegrationFailure.assertion("missing routing pair") }
            revision = pair.revision
            try collector.bind(profile: profile, revision: revision)
            _ = try agent.selectProfile(profile)
            try collector.startRouting(true)
        }

        deinit { try? FileManager.default.removeItem(at: directory) }

        func exchange(_ fields: [String: Any], using service: AgentService? = nil) throws -> [String: Any] {
            var request: [String: Any] = ["version": 1, "profileId": profile, "revision": revision,
                "stream": "safariToBrowser", "capabilities": ["collected-visits-v1", "cloud-delivery-v1"]]
            request.merge(fields) { _, replacement in replacement }
            let data = try (service ?? agent).browserExchange(JSONSerialization.data(withJSONObject: request))
            return try JSONSerialization.jsonObject(with: data) as! [String: Any]
        }

        func pull(limit: Int = 1, confirmed: [String] = []) throws -> [String: Any] {
            try exchange(["operation": "pull", "limit": limit, "confirmed": confirmed])
        }
    }

    static func revalidatesOutboxInOrder() throws {
        let pair = try Pair()
        try pair.safari.exec("""
            WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM n WHERE x<129)
            INSERT INTO history_items(url,visit_count,daily_visit_counts,should_recompute_derived_visit_counts,visit_count_score)
            SELECT 'https://ordered.example/'||x,1,X'',1,0 FROM n;
            INSERT INTO history_visits(history_item,visit_time) SELECT id,900000000 FROM history_items;
            """)
        try pair.collector.collectAll()
        _ = try pair.pull()
        _ = try pair.pull()
        try expect(try pair.agent.status().pendingSafariToBrowser, 129, "both collected pages are queued")
        try pair.safari.exec("DELETE FROM history_visits WHERE id<=128")
        try pair.safari.insertSafariVisit(url: "https://ordered.example/130")
        try pair.collector.collectAll()
        let events = try pair.pull()["events"] as! [[String: Any]]
        try expect(events.first?["url"] as? String, "https://ordered.example/129", "older surviving visit precedes new candidates")
    }

    static func revalidatesUnicodeURLs() throws {
        let pair = try Pair()
        let url = "https://example.jp/履歴/検索 語"
        try pair.safari.insertSafariVisit(url: url)
        try pair.collector.collectAll()
        let events = try pair.pull()["events"] as! [[String: Any]]
        try expect(events.first?["url"] as? String, URL(string: url)!.absoluteString, "valid source URL survives Foundation percent encoding")
    }

    static func drainsChromiumBacklog() throws {
        let pair = try Pair()
        let time = Int64(Date().timeIntervalSince1970 * 1_000_000) + 11_644_473_600_000_000 + 1_000_000
        try pair.chromium.exec("""
            WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM n WHERE x<129)
            INSERT INTO urls SELECT x,'https://backlog.example/'||x,'' FROM n;
            INSERT INTO visits SELECT id,id,\(time)+id FROM urls;
            """)
        try pair.collector.collectAll()
        func pull() throws -> [String: Any] {
            let candidates = try JSONSerialization.jsonObject(with: JSONEncoder().encode(pair.collector.browserCandidates())) as! [[String: Any]]
            return try pair.pull(confirmed: candidates.map { $0["event"] as! String })
        }
        let first = try pull()
        try expect((first["events"] as? [[String: Any]])?.count, 0, "Chromium deliveries do not populate the browser outbox")
        try expect(first["hasMore"] as? Bool, true, "another Chromium page can run immediately")
        let last = try pull()
        try expect(last["hasMore"] as? Bool, false, "drained queue stops follow-ups")
        try expect(try pair.safari.scalarInt("SELECT count(*) FROM history_visits"), 129, "every confirmed Chromium visit reached Safari")
    }

    static func rejectsSkippedCollectedACK() throws {
        let pair = try Pair()
        for n in 1...2 { try pair.safari.insertSafariVisit(url: "https://skip.example/\(n)") }
        try pair.collector.collectAll()
        let page = try pair.exchange(["operation": "pull", "afterSequence": 1, "limit": 1])
        let second = (page["events"] as! [[String: Any]])[0]
        let ack = try pair.exchange(["operation": "ack", "throughSequence": second["sequence"]!,
            "localReceipts": [["eventId": second["eventId"]!, "sequence": second["sequence"]!,
                "visitId": "second", "visitTime": Date().timeIntervalSince1970 * 1000]]])
        try expect(ack["code"] as? String, "INVALID_LOCAL_RECEIPT", "out-of-order receipt cannot acknowledge an unsent visit")
        try expect(try pair.agent.status().pendingSafariToBrowser, 2, "both collected visits remain pending")
    }

    static func batchACKRequiresDistinctBrowserVisits() throws {
        let pair = try Pair()
        try pair.safari.insertSafariVisit(url: "https://receipt.example/repeated")
        try pair.safari.exec("INSERT INTO history_visits(history_item,visit_time) SELECT history_item,visit_time+1 FROM history_visits")
        try pair.collector.collectAll()
        let events = try pair.pull(limit: 16)["events"] as! [[String: Any]]
        try expect(events.count, 2, "both visits to the same URL are offered")
        let through = events[1]["sequence"]!
        let time = Date().timeIntervalSince1970 * 1000
        var receipts: [[String: Any]] = events.map { event in
            ["eventId": event["eventId"]!, "sequence": event["sequence"]!, "visitId": "101", "visitTime": time]
        }
        func acknowledge() throws -> [String: Any] {
            try pair.exchange(["operation": "ack", "throughSequence": through, "localReceipts": receipts])
        }
        try expect(try acknowledge()["code"] as? String, "INVALID_LOCAL_RECEIPT", "one browser visit cannot settle two deliveries")
        try expect(try pair.agent.status().pendingSafariToBrowser, 2, "the rejected batch remains pending")
        receipts[1]["visitId"] = "102"
        try expect(try acknowledge()["status"] as? String, "ACKNOWLEDGED", "distinct IDs settle same-time visits together")
        try expect(try acknowledge()["status"] as? String, "ACKNOWLEDGED", "a lost batch response can be requested again")
        try expect(try pair.agent.status().pendingSafariToBrowser, 0, "both receipts are settled")
    }

    static func recoversRemovedSources() throws {
        let pair = try Pair()
        let time = Int64(Date().timeIntervalSince1970 * 1_000_000) + 11_644_473_600_000_000 + 1_000_000
        try pair.chromium.exec("""
            INSERT INTO urls VALUES(1,'https://committed.example/',NULL),(2,'https://unapplied.example/',NULL);
            INSERT INTO visits SELECT id,id,\(time)+id FROM urls;
            """)
        try pair.collector.collectAll()
        let candidates = try JSONSerialization.jsonObject(with: JSONEncoder().encode(pair.collector.browserCandidates())) as! [[String: Any]]
        let ids = candidates.map { $0["event"] as! String }
        try execute("""
            CREATE TABLE deliveries(event_id TEXT PRIMARY KEY,safari_time REAL NOT NULL,state TEXT NOT NULL,visit_id INTEGER,generation INTEGER);
            CREATE TRIGGER fail_second BEFORE INSERT ON deliveries WHEN NEW.event_id='\(ids[1])'
            BEGIN SELECT RAISE(ABORT,'interrupted'); END;
            """, at: pair.safari.ledgerURL)
        do {
            _ = try pair.pull(confirmed: ids)
            throw IntegrationFailure.assertion("second write should be interrupted")
        } catch SafariHistoryError.sqlite { }
        try expect(try pair.safari.scalarInt("SELECT count(*) FROM history_visits"), 1, "only the first Safari commit completed")
        try pair.collector.removeReported(profile: pair.profile, revision: pair.revision, urls: nil,
                                          before: Date().addingTimeInterval(2).timeIntervalSince1970 * 1000)
        let restarted = AgentService(history: SafariHistoryStore(databaseURL: pair.safari.url, ledgerURL: pair.safari.ledgerURL),
                                     stateURL: pair.safari.stateURL, collector: pair.collector)
        _ = try pair.exchange(["operation": "pull"], using: restarted)
        try expect(try restarted.pendingPairEvents(), [], "removed unapplied sources release their reservations")
        let delivery = try restarted.cloudCommand(MenuCommand(operation: "cloudStatus", profileID: pair.profile)).deliveries
        try expect(delivery.map(\.id), [ids[0]], "only the committed visit remains monitored")
        try expect(delivery[0].destinationVisitID, "1", "receipt survives losing the source")
        try expect(try pair.safari.scalarInt("SELECT count(*) FROM history_visits"), 1, "reconciliation never writes a new visit")
    }

    static func unrelatedVisitsBypassRecovery() throws {
        let pair = try Pair()
        let blocked = "https://held.example/"
        try pair.safari.insertSafariVisit(url: blocked)
        try pair.collector.collectAll()
        let offer = (try pair.pull()["events"] as! [[String: Any]])[0]
        _ = try pair.exchange(["operation": "outcome", "eventId": offer["eventId"]!, "outcome": "FINALIZED_UNCONFIRMED"])
        let time = Int64(Date().timeIntervalSince1970 * 1_000_000) + 11_644_473_600_000_000 + 1_000_000
        try pair.chromium.exec("""
            INSERT INTO urls VALUES(1,'\(blocked)',NULL),(2,'https://unrelated-chromium.example/',NULL);
            WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM n WHERE x<128)
            INSERT INTO visits SELECT x,1,\(time)+x FROM n;
            INSERT INTO visits VALUES(129,2,\(time)+129);
            """)
        try pair.collector.collectAll()
        try pair.safari.insertSafariVisit(url: "https://unrelated-safari.example/")
        try pair.collector.collectAll()
        let candidates = try JSONSerialization.jsonObject(with: JSONEncoder().encode(pair.agent.browserCandidates(profileID: pair.profile))) as! [[String: Any]]
        let page = try pair.pull(confirmed: candidates.map { $0["event"] as! String })
        try expect((page["events"] as! [[String: Any]]).first?["url"] as? String, "https://unrelated-safari.example/",
                   "Safari visit bypasses 128 Chromium revisits awaiting recovery")
        try expect(page["hasMore"] as? Bool, false, "blocked URLs alone do not request another immediate pull")
        try expect(candidates.compactMap { $0["url"] as? String }, ["https://unrelated-chromium.example/"],
                   "worker can confirm unaffected Chromium visits")
        try expect(try pair.safari.scalarInt("SELECT count(*) FROM history_visits"), 3, "unrelated Chromium visit reached Safari")
        try expect(try pair.collector.candidateCount(), 128, "held Chromium visits remain eligible after recovery")
    }

    private static func execute(_ sql: String, at url: URL) throws {
        var db: OpaquePointer?
        guard sqlite3_open(url.path, &db) == SQLITE_OK else { throw IntegrationFailure.assertion("open fixture database") }
        defer { sqlite3_close(db) }
        guard sqlite3_exec(db, sql, nil, nil, nil) == SQLITE_OK else {
            throw IntegrationFailure.assertion("fixture SQL: \(String(cString: sqlite3_errmsg(db)))")
        }
    }
}
