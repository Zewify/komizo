import KomizoCore
import SwiftUI

/// A download the browser handed over, waiting for the user: name, folder, Start.
/// It opens before Komizo knows what the download is, and says so until it does.
struct CatchPanel: View {
    @Environment(AppModel.self) private var model
    @Environment(WindowManager.self) private var windows

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            if let pending = model.shown {
                HStack(alignment: pending.refusal == nil ? .center : .top, spacing: 10) {
                    Image(systemName: pending.media ? "play.rectangle" : "arrow.down.doc")
                        .font(.title).foregroundStyle(Color.accentColor)
                    VStack(alignment: .leading, spacing: 2) {
                        if pending.refusal != nil { Text(pending.name).lineLimit(2) }
                        Text(pending.incoming.url).font(.caption).foregroundStyle(.secondary).lineLimit(1).truncationMode(.middle)
                        status(of: pending).font(.caption)
                        if pending.lost, pending.refusal == nil { Text("Your browser could not take it back.").font(.caption) }
                    }
                }
                if pending.refusal == nil {
                    Form {
                        TextField("Save as", text: Binding { pending.name } set: { name in model.update(pending.id) { $0.name = name } })
                        LabeledContent("Folder") {
                            HStack {
                                Text(pending.folder.lastPathComponent).lineLimit(1)
                                Spacer()
                                Button("Choose…") { chooseFolder(for: pending) }
                            }
                        }
                    }
                    .formStyle(.columns)
                    .id(pending.id)
                }
                HStack {
                    if model.pending.count > 1 { Text("\(model.pending.count - 1) more waiting").font(.caption).foregroundStyle(.secondary) }
                    Spacer()
                    if pending.refusal == nil {
                        Button("Cancel") { model.dismissCatch(pending.id) }.keyboardShortcut(.cancelAction)
                        Button("Start") { model.startCatch(pending.id) }.keyboardShortcut(.defaultAction)
                            .disabled(pending.starting || pending.name.trimmingCharacters(in: .whitespaces).isEmpty)
                    } else {
                        Button("Close") { model.dismissCatch(pending.id) }.keyboardShortcut(.cancelAction)
                        if !pending.media, pending.incoming.browserKeeps != true {
                            Button("Try Again") { model.tryAgain(pending.id) }.keyboardShortcut(.defaultAction)
                        }
                    }
                }
            } else {
                Text("Nothing waiting").foregroundStyle(.secondary)
            }
        }
        .padding(16)
        .frame(width: 420)
        .onChange(of: model.pending.isEmpty) { windows.closeCatchPanelIfIdle() }
    }

    @ViewBuilder
    private func status(of pending: PendingCatch) -> some View {
        switch pending.stage {
        case .finding:
            HStack(spacing: 6) {
                ProgressView().controlSize(.mini)
                Text((pending.media ? "Finding the video…" : "Finding the file…") + (pending.starting ? " It starts when found." : ""))
            }
        case .refused(let reason):
            Label {
                Text(reason + (pending.incoming.browserKeeps == true ? " Your browser downloads it instead." : pending.lost ? " Your browser could not take it back." : ""))
                    .fixedSize(horizontal: false, vertical: true)
            } icon: {
                Image(systemName: "exclamationmark.triangle").foregroundStyle(.orange)
            }
        case .ready:
            HStack(spacing: 6) {
                if let probe = pending.probe {
                    Text(Format.size(probe.size))
                    if let type = probe.contentType { Text("·").foregroundStyle(.tertiary); Text(type) }
                    if !probe.acceptsRanges, probe.size != nil { Text("·").foregroundStyle(.tertiary); Text("cannot resume") }
                } else if pending.kind.isStream {
                    Text(pending.kind == .hls ? "HLS stream" : "DASH stream")
                }
            }
        }
    }

    private func chooseFolder(for pending: PendingCatch) {
        let panel = NSOpenPanel()
        panel.canChooseDirectories = true
        panel.canChooseFiles = false
        panel.canCreateDirectories = true
        panel.directoryURL = pending.folder
        if panel.runModal() == .OK, let folder = panel.url { model.update(pending.id) { $0.folder = folder } }
    }
}
