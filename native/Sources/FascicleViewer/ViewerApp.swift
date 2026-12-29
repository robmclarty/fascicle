import SwiftUI

@main
struct ViewerApp: App {
    @State private var file: URL? = CommandLine.arguments.dropFirst().first
        .flatMap { $0.hasPrefix("-") ? nil : URL(fileURLWithPath: $0) }

    var body: some Scene {
        Window("Fascicle Viewer", id: "viewer") {
            Workspace(file: $file, choose: choose)
                .id(file)
                .frame(minWidth: 920, minHeight: 520)
                .onOpenURL { if $0.isFileURL { file = $0 } }
                .dropDestination(for: URL.self) { items, _ in
                    guard let url = items.first, url.isFileURL else { return false }
                    file = url
                    return true
                }
        }
        .defaultSize(width: 1220, height: 780)
        .commands {
            CommandGroup(replacing: .newItem) {
                Button("Open Trajectory…", action: choose).keyboardShortcut("o")
            }
        }
    }

    private func choose() {
        let panel = NSOpenPanel()
        panel.title = "Open a Fascicle trajectory"
        panel.showsHiddenFiles = true
        if panel.runModal() == .OK { file = panel.url }
    }
}

private struct Workspace: View {
    @Binding var file: URL?
    let choose: () -> Void
    @State private var history = History()
    @State private var selected: Int?
    @State private var revision = 0
    @State private var notice: String?
    @State private var skipped = 0
    @State private var partial = false

    private var current: Int? { selected ?? history.runs.indices.last }

    var body: some View {
        NavigationSplitView {
            List(selection: Binding(get: { current }, set: { selected = $0 })) {
                Section("Runs · \(history.runs.count)") {
                    ForEach(history.runs.reversed()) { run in
                        VStack(alignment: .leading, spacing: 5) {
                            Text(run.title).font(.headline).lineLimit(1)
                            Text(run.run_id.map { String($0.prefix(12)) } ?? "Run \(run.id + 1)")
                                .font(.system(.caption, design: .monospaced))
                            HStack {
                                Status(outcome: run.latest.outcome)
                                Spacer()
                                Text(duration(run.latest.elapsed)).monospacedDigit()
                            }
                            .font(.caption)
                        }
                        .padding(.vertical, 5)
                        .tag(run.id)
                    }
                }
            }
            .navigationSplitViewColumnWidth(min: 165, ideal: 205, max: 320)
            .safeAreaInset(edge: .bottom) {
                Toggle("Follow newest run", isOn: Binding(
                    get: { selected == nil },
                    set: { selected = $0 ? nil : current }
                ))
                .disabled(history.runs.isEmpty)
                .padding()
            }
        } detail: {
            VStack(spacing: 0) {
                if let notice {
                    Label(notice, systemImage: "exclamationmark.triangle").padding(8)
                }
                if skipped > 0 || partial {
                    Text("\(skipped) invalid lines skipped" + (partial ? " · Waiting for a complete line" : ""))
                        .font(.callout).foregroundStyle(.secondary).padding(6)
                }
                if let index = current, history.runs.indices.contains(index) {
                    RunView(run: history.runs[index])
                        .id("\(revision)-\(index)")
                } else {
                    ContentUnavailableView {
                        Label(file == nil ? "Fascicle Viewer" : "Waiting for events",
                              systemImage: "chart.bar.xaxis")
                    } description: {
                        Text(file?.path ?? "Open a trajectory or drop a JSONL file here to follow a run.")
                            .textSelection(.enabled)
                    } actions: {
                        Button("Open Trajectory…", action: choose).buttonStyle(.borderedProminent)
                    }
                }
            }
        }
        .navigationTitle(file?.lastPathComponent ?? "Fascicle Viewer")
        .toolbar {
            Button(action: choose) { Label("Open Trajectory", systemImage: "folder") }
                .help("Open trajectory (⌘O)")
            if let file {
                Button {
                    NSWorkspace.shared.activateFileViewerSelecting([file])
                } label: {
                    Label("Reveal in Finder", systemImage: "magnifyingglass")
                }.help(file.path)
            }
        }
        .task {
            if let file { await follow(file) }
        }
    }

    private func follow(_ file: URL) async {
        let tail = FileTail(url: file)
        while !Task.isCancelled {
            do {
                let batch = try await tail.poll()
                try Task.checkCancellation()
                if batch.reset {
                    history = History()
                    selected = nil
                    revision += 1
                    skipped = 0
                }
                if !batch.events.isEmpty { history.append(contentsOf: batch.events) }
                if batch.skipped > 0 { skipped += batch.skipped }
                if partial != batch.partial { partial = batch.partial }
                if notice != nil { notice = nil }
            } catch {
                let message = "Can’t read \(file.lastPathComponent). \(error.localizedDescription) Retrying…"
                if notice != message { notice = message }
            }
            try? await Task.sleep(for: .milliseconds(500))
        }
    }
}
