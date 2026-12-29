import Foundation
import Testing
@testable import FascicleViewer

/** Read the same newline-delimited objects as the file reader. */
private func history(_ text: String) throws -> History {
    var result = History()
    for line in text.split(separator: "\n") {
        result.append(try #require(Event(Data(line.utf8))))
    }
    return result
}

@Test func wire_contract() throws {
    for invalid in ["[]", "broken", "{}", #"{"kind":42}"#] {
        #expect(Event(Data(invalid.utf8)) == nil)
    }
    let line = #"{"kind":"custom","body":{"text":"🌊"},"ts":true}"#
    let event = try #require(Event(Data(line.utf8)))
    #expect(event.raw == line)
    #expect(event.pretty.contains("🌊"))
    #expect(event.ts == nil)
}

@Test func interleaved_runs_and_reused_ids() throws {
    let log = try history("""
        {"kind":"flow_structure","run_id":"a","structure":{"kind":"step","id":"a","config":{"display_name":"demo"}}}
        {"kind":"flow_structure","run_id":"b"}
        {"kind":"run_end","run_id":"a","status":"failed"}
        {"kind":"run_end","run_id":"b","status":"suspended"}
        {"kind":"flow_structure","run_id":"a","structure":{"kind":"step","id":"a"}}
        {"kind":"run_end","run_id":"a","status":"done"}
        """)
    #expect(log.runs.map(\.title).first == "demo")
    #expect(log.runs.map(\.latest.outcome) == ["failed", "suspended", "done"])
    #expect(log.runs.map(\.entries.count) == [2, 2, 2])
}

@Test func waterfall_keeps_parallel_branches_together() throws {
    let log = try history("""
        {"kind":"span_start","span_id":"left"}
        {"kind":"span_start","span_id":"right"}
        {"kind":"span_start","span_id":"a","parent_span_id":"left"}
        {"kind":"span_start","span_id":"b","parent_span_id":"right"}
        {"kind":"flow_structure","structure":{}}
        """)
    #expect(log.runs.count == 1)
    let run = try #require(log.runs.first)
    #expect(run.waterfall(at: 1).map(\.id) == [0, 1])
    #expect(run.waterfall(at: 3).map(\.id) == [0, 2, 1, 3])
}

@Test func parallel_attempts_and_replay() throws {
    let log = try history("""
        {"kind":"span_start","span_id":"p","ts":10}
        {"kind":"span_start","span_id":"a","parent_span_id":"p","id":"score","ts":11}
        {"kind":"span_start","span_id":"b","parent_span_id":"p","id":"score","ts":11}
        {"kind":"span_end","span_id":"b","error":"bad","ts":12}
        {"kind":"span_end","span_id":"a","ts":20}
        {"kind":"response_received","input_tokens":8,"output_tokens":4}
        {"kind":"cost","total_usd":0.02,"ts":18}
        {"kind":"run_end","status":"done","ts":21}
        """)
    let run = try #require(log.runs.first)
    #expect(run.spans.map(\.depth) == [0, 1, 1])
    #expect(run.spans.map { $0.end_at(2)?.id } == [nil, nil, nil])
    #expect(run.spans.map { $0.end_at(3)?.id } == [nil, nil, 3])
    #expect(run.spans.map { $0.end_at(7)?.id } == [nil, 4, 3])
    #expect(run.entries[2].totals.errors == 0)
    #expect(run.entries[3].totals.errors == 1)
    #expect(run.entries[5].totals.cost == 0)
    #expect(run.entries[6].totals.elapsed == 10)
    #expect(run.entries[6].totals.outcome == nil)
    #expect(run.latest.tokens == 12)
    #expect(run.latest.cost == 0.02)
    #expect(run.latest.elapsed == 11)
    #expect(run.latest.outcome == "done")
}

@Test func tail_follows_writes_and_replacement() async throws {
    let url = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: url) }
    let reader = FileTail(url: url)
    await #expect(throws: POSIXError.self) { try await reader.poll() }
    try Data().write(to: url)
    let empty = try await reader.poll()
    #expect(empty.reset && empty.events.isEmpty)

    let writer = try FileHandle(forWritingTo: url)
    defer { try? writer.close() }
    let lines = Data("\ninvalid\n{}\n{\"kind\":\"one\"}\r\n{\"kind\":\"🌊\"}".utf8)
    try writer.write(contentsOf: lines.dropLast(3))
    let first = try await reader.poll()
    #expect(!first.reset && first.partial)
    #expect(first.skipped == 2)
    #expect(first.events.map(\.kind) == ["one"])
    try writer.write(contentsOf: lines.suffix(3))
    let second = try await reader.poll()
    #expect(!second.partial)
    #expect(second.events.map(\.kind) == ["🌊"])
    try writer.write(contentsOf: Data("\n".utf8))
    #expect(try await reader.poll().events.isEmpty)
    #expect(try await reader.poll().events.isEmpty)

    try writer.truncate(atOffset: 0)
    try writer.seek(toOffset: 0)
    try writer.write(contentsOf: Data(#"{"kind":"longer replacement after truncating in place"}"#.utf8))
    let rewritten = try await reader.poll()
    #expect(rewritten.reset && rewritten.events.count == 1)
    try Data(#"{"kind":"replacement"}"#.utf8).write(to: url, options: .atomic)
    let replaced = try await reader.poll()
    #expect(replaced.reset)
    #expect(replaced.events.map(\.kind) == ["replacement"])
}
