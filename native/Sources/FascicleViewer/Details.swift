import SwiftUI

struct SpanRow: View {
    let span: Span
    let end: Entry?
    let elapsed: Double
    let total: Double

    private var start: Double { span.start.totals.elapsed }
    private var length: Double { (end?.totals.elapsed ?? elapsed) - start }
    private var failed: Bool { end?.event.error != nil }
    private var color: Color { failed ? .red : end == nil ? .orange : .teal }

    var body: some View {
        HStack {
            HStack(spacing: 5) {
                Image(systemName: failed ? "xmark.circle.fill" : end == nil ? "clock" : "checkmark.circle")
                    .foregroundStyle(color)
                Text(span.start.event.title).lineLimit(1)
            }
            .padding(.leading, CGFloat(min(span.depth, 6)) * 10)
            .frame(width: 155, alignment: .leading)
            GeometryReader { bounds in
                let width = max(0, bounds.size.width - 4)
                let scale = max(total, 1)
                ZStack(alignment: .leading) {
                    ForEach(0...4, id: \.self) { mark in
                        Rectangle().fill(.quaternary).frame(width: 1)
                            .offset(x: width * CGFloat(mark) / 4)
                    }
                    RoundedRectangle(cornerRadius: 3)
                        .fill(color.gradient)
                        .frame(width: 4 + width * (length / scale), height: 10)
                        .offset(x: width * (start / scale))
                    if elapsed < total {
                        Rectangle().fill(.orange).frame(width: 1)
                            .offset(x: width * (elapsed / scale))
                    }
                }
            }
            Text(duration(length)).monospacedDigit().font(.callout)
                .frame(width: 72, alignment: .trailing)
        }
        .frame(height: 27)
        .accessibilityElement(children: .combine)
        .accessibilityValue(failed ? "Failed" : end == nil ? "Open" : "Complete")
    }
}

struct Inspector: View {
    let entry: Entry

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack {
                Text("Event \(entry.id + 1)").font(.headline)
                Spacer()
                Button {
                    NSPasteboard.general.clearContents()
                    NSPasteboard.general.setString(entry.event.raw, forType: .string)
                } label: {
                    Label("Copy JSON", systemImage: "doc.on.doc")
                }
            }.padding(12)
            Divider()
            ScrollView {
                VStack(alignment: .leading, spacing: 12) {
                    Text(entry.event.kind).font(.headline)
                    if let error = entry.event.error {
                        Label(error, systemImage: "exclamationmark.circle.fill").foregroundStyle(.red)
                    }
                    Text(entry.event.pretty).font(.system(.callout, design: .monospaced))
                        .fixedSize(horizontal: false, vertical: true)
                }
                .textSelection(.enabled)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(12)
            }
            .id(entry.id)
        }
        .background(.background.secondary)
    }
}
