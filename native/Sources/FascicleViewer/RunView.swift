import SwiftUI

/// Format an elapsed interval in the units that fit the run.
func duration(_ ms: Double) -> String {
    ms < 1000 ? String(format: "%.0f ms", ms) : String(format: "%.2f s", ms / 1000)
}

struct Status: View {
    let outcome: String?

    var body: some View {
        HStack(spacing: 4) {
            Circle().fill(color).frame(width: 7, height: 7)
            Text(outcome?.capitalized ?? "Open")
        }
    }

    private var color: Color {
        switch outcome {
        case "done": .green
        case "failed": .red
        case "aborted", "suspended": .secondary
        default: .orange
        }
    }
}

struct RunView: View {
    let run: Run
    @State private var position: Int?
    @State private var playing = false
    @State private var selection: Int?
    @State private var search = ""
    @State private var events = false
    @State private var errors_only = false

    private var last: Int { run.entries.count - 1 }
    private var cursor: Int { min(position ?? last, last) }
    private var totals: Totals { run.entries[cursor].totals }
    private var inspected: Entry { run.entries[min(selection ?? cursor, cursor)] }

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 14) {
                Text(run.title).font(.title2.bold()).lineLimit(1)
                Status(outcome: totals.outcome)
                Spacer()
                if totals.tokens > 0 { Text("\(totals.tokens, specifier: "%.0f") tokens") }
                if totals.cost != 0 { Text("$\(totals.cost, specifier: "%.4f")") }
                Text(totals.errors == 1 ? "1 error" : "\(totals.errors) errors")
                    .foregroundStyle(totals.errors == 0 ? Color.secondary : .red)
                Text(duration(totals.elapsed)).fontWeight(.medium)
            }
            .monospacedDigit().padding()
            Divider()
            HSplitView {
                VStack(spacing: 0) {
                    controls
                    Divider()
                    if events {
                        event_list
                    } else {
                        waterfall
                    }
                }
                .frame(minWidth: 420, maxWidth: .infinity)
                Inspector(entry: inspected)
                    .frame(minWidth: 230, idealWidth: 300, maxWidth: 355)
            }
            Divider()
            playback
        }
        .background(.background)
        .onAppear { events = run.spans.isEmpty }
        .task(id: playing) {
            while playing && cursor < last {
                let gap = run.entries[cursor + 1].totals.elapsed - totals.elapsed
                do { try await Task.sleep(for: .milliseconds(min(2000, max(180, gap)))) }
                catch { return }
                guard !Task.isCancelled else { return }
                position = cursor + 1 == last ? nil : cursor + 1
            }
            playing = false
        }
    }

    private var controls: some View {
        HStack {
            Picker("Show", selection: $events) {
                Text("Spans").tag(false)
                Text("Events").tag(true)
            }
            .labelsHidden().pickerStyle(.segmented).frame(width: 145)
            .disabled(run.spans.isEmpty)
            TextField(events ? "Filter events" : "Filter spans", text: $search)
                .textFieldStyle(.roundedBorder)
            Toggle(isOn: $errors_only) {
                Label("Errors only", systemImage: "exclamationmark.triangle")
            }.toggleStyle(.button).labelStyle(.iconOnly).help("Errors only")
        }
        .padding(10)
    }

    private var event_list: some View {
        let rows = run.entries.prefix(cursor + 1).filter { matches($0) }
        return List(rows, selection: $selection) { entry in
            HStack {
                Text(duration(entry.totals.elapsed)).monospacedDigit().foregroundStyle(.secondary)
                    .frame(width: 72, alignment: .trailing)
                Text(entry.event.kind).font(.system(.body, design: .monospaced))
                if entry.event.title != entry.event.kind {
                    Text(entry.event.title).foregroundStyle(.secondary)
                }
                if entry.event.error != nil { Image(systemName: "xmark.circle.fill").foregroundStyle(.red) }
            }
            .lineLimit(1)
            .tag(entry.id)
        }
        .overlay { if rows.isEmpty { ContentUnavailableView.search(text: search) } }
    }

    private func matches(_ entry: Entry) -> Bool {
        (!errors_only || entry.event.error != nil) &&
            (search.isEmpty || entry.event.raw.localizedCaseInsensitiveContains(search))
    }

    private var waterfall: some View {
        let rows = run.waterfall(at: cursor).filter { span in
            let end = span.end_at(cursor)
            return (!errors_only && matches(span.start)) || end.map(matches) == true
        }
        return VStack(spacing: 0) {
            HStack {
                Text("Step").frame(width: 155, alignment: .leading)
                Text("0").frame(maxWidth: .infinity, alignment: .leading)
                Text(duration(run.latest.elapsed))
                Text("Duration").frame(width: 72, alignment: .trailing)
            }
            .font(.caption).foregroundStyle(.secondary)
            .padding(.horizontal, 14).padding(.vertical, 8)
            ScrollView {
                LazyVStack(spacing: 0) {
                    ForEach(rows) { span in
                        let end = span.end_at(cursor)
                        let target = end ?? span.start
                        Button {
                            selection = target.id
                        } label: {
                            SpanRow(span: span, end: end, elapsed: totals.elapsed, total: run.latest.elapsed)
                                .padding(.horizontal, 14)
                                .background(selection == target.id || selection == span.id
                                    ? Color.accentColor.opacity(0.15) : .clear)
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .help(end?.event.error ?? span.start.event.title)
                        .contextMenu {
                            Button("Jump to Start") { seek(span.id) }
                            if let end { Button("Jump to End") { seek(end.id) } }
                            if let key = span.start.event.span_id {
                                Button("Show Related Events") {
                                    search = key
                                    errors_only = false
                                    events = true
                                }
                            }
                        }
                    }
                }
            }
            .overlay { if rows.isEmpty { Text("No spans at this position").foregroundStyle(.secondary) } }
        }
    }

    private func seek(_ index: Int) {
        playing = false
        selection = nil
        position = index >= last ? nil : max(0, index)
    }

    private var playback: some View {
        HStack(spacing: 12) {
            Button { seek(0) } label: { Label("Rewind", systemImage: "backward.end.fill") }
            Button { seek(cursor - 1) } label: { Label("Previous event", systemImage: "backward.frame.fill") }
                .disabled(cursor == 0).keyboardShortcut(.leftArrow, modifiers: .command)
            Button {
                selection = nil
                if cursor == last { position = 0 }
                playing.toggle()
            } label: {
                Label(playing ? "Pause" : "Play", systemImage: playing ? "pause.fill" : "play.fill")
            }.disabled(last == 0).keyboardShortcut(.space, modifiers: [])
            Button { seek(cursor + 1) } label: { Label("Next event", systemImage: "forward.frame.fill") }
                .disabled(cursor == last).keyboardShortcut(.rightArrow, modifiers: .command)
            Slider(value: Binding(get: { Double(cursor) }, set: { seek(Int($0.rounded())) }),
                   in: 0...Double(max(last, 1)), step: 1)
                .disabled(last == 0).accessibilityLabel("Replay position")
            Text("\(cursor + 1) / \(last + 1)").monospacedDigit()
            let following = position == nil && selection == nil
            Button(following ? "Following" : "Latest") { seek(last) }
                .disabled(following).labelStyle(.titleOnly)
        }
        .buttonStyle(.borderless).labelStyle(.iconOnly).padding()
    }
}
