import Foundation

/// Any object with a string kind is an event. Keep its original bytes for inspection and copying.
struct Event: Sendable {
    let raw: String
    let kind: String
    let run_id: String?
    let span_id: String?
    let parent_span_id: String?
    let title: String
    let starts_run: Bool
    let ts: Double?
    let error: String?
    let outcome: String?
    let cost: Double
    let tokens: Double

    init?(_ data: Data) {
        guard let fields = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let kind = fields["kind"] as? String else { return nil }

        func number(_ key: String) -> Double? {
            guard let value = fields[key] as? NSNumber,
                  CFGetTypeID(value) != CFBooleanGetTypeID(), value.doubleValue.isFinite else { return nil }
            return value.doubleValue
        }

        raw = String(decoding: data, as: UTF8.self)
        self.kind = kind
        run_id = fields["run_id"] as? String
        span_id = fields["span_id"] as? String
        parent_span_id = fields["parent_span_id"] as? String
        let structure = fields["structure"] as? [String: Any]
        let step = fields["id"] as? String ?? fields["step_id"] as? String
        let config = structure?["config"] as? [String: Any]
        let meta = structure?["meta"] as? [String: Any]
        let name = config?["display_name"] as? String ?? meta?["name"] as? String ?? structure?["id"] as? String
        starts_run = kind == "flow_structure" && structure?["id"] is String && structure?["kind"] is String
        title = step ?? fields["name"] as? String ?? name ?? kind
        ts = number("ts")
        error = fields["error"] as? String
        let status = fields["status"] as? String
        outcome = kind == "run_end" && ["done", "failed", "aborted", "suspended"].contains(status ?? "")
            ? status : nil
        cost = kind == "cost" ? number("total_usd") ?? 0 : 0
        tokens = kind == "response_received" ? (number("input_tokens") ?? 0) + (number("output_tokens") ?? 0) : 0
    }

    var pretty: String {
        guard let object = try? JSONSerialization.jsonObject(with: Data(raw.utf8)),
              let data = try? JSONSerialization.data(withJSONObject: object,
                  options: [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]) else { return raw }
        return String(decoding: data, as: UTF8.self)
    }
}

struct Totals {
    var elapsed = 0.0
    var errors = 0
    var cost = 0.0
    var tokens = 0.0
    var outcome: String?
}

struct Entry: Identifiable {
    let id: Int
    let event: Event
    let totals: Totals
}

/// Start positions distinguish parallel instances and attempts that share a step name.
struct Span: Identifiable {
    let start: Entry
    let depth: Int
    var end: Entry?
    var children: [Int] = []
    var id: Int { start.id }

    func end_at(_ cursor: Int) -> Entry? {
        guard let end, end.id <= cursor else { return nil }
        return end
    }
}

struct Run: Identifiable {
    let id: Int
    let run_id: String?
    private(set) var entries: [Entry] = []
    private(set) var spans: [Span] = []
    private var origin: Double?
    private var open: [String: Int] = [:]
    private var roots: [Int] = []

    init(id: Int, run_id: String?) {
        self.id = id
        self.run_id = run_id
    }

    var title: String { entries.first?.event.title ?? "Run \(id + 1)" }
    var latest: Totals { entries.last?.totals ?? Totals() }

    /// Keep each parallel branch with its children, even when their start events interleave.
    func waterfall(at cursor: Int) -> [Span] {
        var pending = Array(roots.reversed())
        var rows: [Span] = []
        while let index = pending.popLast() {
            let span = spans[index]
            if span.id > cursor { continue }
            rows.append(span)
            pending.append(contentsOf: span.children.reversed())
        }
        return rows
    }

    mutating func append(_ event: Event) {
        var totals = latest
        origin = origin ?? event.ts
        if let ts = event.ts, let origin, (ts - origin).isFinite {
            totals.elapsed = max(totals.elapsed, ts - origin)
        }
        if event.error != nil { totals.errors += 1 }
        totals.cost += event.cost
        totals.tokens += event.tokens
        totals.outcome = event.outcome ?? totals.outcome
        let entry = Entry(id: entries.count, event: event, totals: totals)
        entries.append(entry)

        guard let key = event.span_id else { return }
        switch event.kind {
        case "span_start":
            let parent = event.parent_span_id.flatMap { open[$0] }
            let depth = parent.map { spans[$0].depth + 1 } ?? 0
            let index = spans.count
            if let parent {
                spans[parent].children.append(index)
            } else {
                roots.append(index)
            }
            open[key] = index
            spans.append(Span(start: entry, depth: depth))
        case "span_end":
            if let index = open.removeValue(forKey: key) { spans[index].end = entry }
        default:
            break
        }
    }
}

/// A file can contain interleaved runs. An explicit structure starts a fresh recording even for a reused id.
struct History {
    private(set) var runs: [Run] = []
    private var indices: [String: Int] = [:]

    mutating func append(contentsOf events: [Event]) {
        for event in events { append(event) }
    }

    mutating func append(_ event: Event) {
        let existing = event.run_id.map { indices[$0] } ?? runs.indices.last
        if let index = existing, !event.starts_run {
            runs[index].append(event)
        } else {
            let index = runs.count
            if let key = event.run_id { indices[key] = index }
            runs.append(Run(id: index, run_id: event.run_id))
            runs[index].append(event)
        }
    }
}
