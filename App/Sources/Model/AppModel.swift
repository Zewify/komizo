import AppKit
import KomizoCore
import Observation
import os
import ServiceManagement
import VideoToolbox

/// A download the extension sent that waits for the user in the catch panel.
struct PendingCatch: Identifiable, Sendable {
    enum Stage: Equatable {
        /// Komizo is still finding out what to download.
        case finding
        case ready
        /// Komizo cannot take it, with the reason in a full sentence.
        case refused(String)
    }

    let id = UUID()
    var incoming: IncomingDownload
    var media: Bool
    var folder: URL
    var probe: ProbeResult?
    var stage = Stage.ready
    /// Start was pressed while Komizo was still finding it.
    var starting = false
    /// Why the first copy of the video was refused, while another is tried.
    var firstRefusal: String?
    /// The person picked it on a page. A download the browser started comes without a page's title, and a page can start any
    /// number of those by itself.
    let picked: Bool
    /// Refused, and the browser could not take it back either.
    var lost = false
    private var suggested: String
    private var typed: String?
    /// The person typed before the file's extension was known, so they could not have kept it.
    private var typedWithoutExtension = false

    init(incoming: IncomingDownload, media: Bool, name: String, folder: URL) {
        self.incoming = incoming
        self.media = media
        self.folder = folder
        suggested = name
        picked = media || incoming.pageTitle != nil
    }

    /// Komizo has all it needs from the person.
    var willStart: Bool { starting && stage == .finding }

    /// What the person typed, else what Komizo suggests, which gets better while it looks.
    var name: String {
        get { typed ?? suggested }
        set {
            guard newValue != name else { return }   // a text field also reports what it was just given
            if (suggested as NSString).pathExtension.isEmpty { typedWithoutExtension = true }
            typed = newValue
        }
    }

    /// The name to save under.
    var finalName: String {
        let ext = (suggested as NSString).pathExtension, name = Filename.sanitised(name)
        return typedWithoutExtension && !ext.isEmpty && (name as NSString).pathExtension.isEmpty ? name + "." + ext : name
    }

    /// Takes over what was found out, but neither the name nor the folder the person chose.
    mutating func take(_ found: PendingCatch) {
        incoming = found.incoming
        probe = found.probe
        // The extension they left as it was suggested was a guess from the address.
        let guess = (suggested as NSString).pathExtension, ext = (found.suggested as NSString).pathExtension
        if let typed, !guess.isEmpty, !ext.isEmpty, (typed as NSString).pathExtension == guess {
            self.typed = (typed as NSString).deletingPathExtension + "." + ext
        }
        suggested = found.suggested
        stage = .ready
    }

    var refusal: String? { if case .refused(let reason) = stage { reason } else { nil } }
    var context: RequestContext { incoming.context }
    var kind: DownloadKind {
        switch incoming.kind {
        case "hls": .hls
        case "mpd": .mpd
        case "dash": .dash
        default: .file
        }
    }
}

/// The app's state: the library and its settings, the engine, the local server, licences and what waits for the user.
@MainActor
@Observable
final class AppModel {
    private(set) var library: Library
    let engine: DownloadEngine
    private(set) var serverError: String?
    private(set) var serverListening = false
    /// Downloads the extension sent, oldest first.
    private(set) var pending: [PendingCatch] = []
    /// The one in the catch panel: those that need nothing more from the user let the others go first.
    var shown: PendingCatch? { pending.first { !$0.starting && $0.refusal == nil } ?? pending.first { $0.refusal != nil } ?? pending.first }
    @ObservationIgnored private var finding: [PendingCatch.ID: Task<PendingCatch, Error>] = [:]
    /// Those being found with no window, to start at once.
    @ObservationIgnored private var findingUnasked: Set<UUID> = []
    /// Grabs cancelled while the browser still had copies to offer.
    @ObservationIgnored private var cancelledGrabs: Set<String> = []
    /// Below the 30 seconds after which Chrome gives up on the extension's request, and the browser would download it as well.
    @ObservationIgnored var findingLimit: Duration = .seconds(25)
    /// Below the same 30 seconds: how long the browser's question what the user decided is held open.
    @ObservationIgnored var decisionLimit: Duration = .seconds(20)
    /// How long a refused copy waits for the next one before its reason is shown.
    @ObservationIgnored var nextCopyLimit: Duration = .seconds(5)
    /// Called when a catch arrives, so the window manager can show the panel.
    @ObservationIgnored var onPending: (() -> Void)?
    /// How a pairing request is put to the user; tests replace the alert.
    @ObservationIgnored var pairingApprover: @MainActor (PairRequest) async -> Bool

    @ObservationIgnored private let store: LibraryStore
    @ObservationIgnored private var server: ExtensionServer?
    @ObservationIgnored private var saveTimer: Timer?
    @ObservationIgnored private var dirty = false
    @ObservationIgnored private var scopedFolder: URL?
    @ObservationIgnored private let session = URLSession(configuration: DownloadEngine.sessionConfiguration())
    @ObservationIgnored private let log = Logger(subsystem: "com.zewify.komizo", category: "model")

    var settings: Settings { library.settings }
    static var version: String { Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "0" }

    init(store: LibraryStore = .standard) {
        self.store = store
        var library = store.load()
        library.settings.connections = Limits.clampConnections(library.settings.connections)
        library.settings.concurrent = Limits.clampConcurrent(library.settings.concurrent)
        self.library = library
        let folder = Self.resolveFolder(library.settings)
        scopedFolder = folder.scoped
        engine = DownloadEngine(downloads: library.downloads, connections: library.settings.connections,
                                concurrent: library.settings.concurrent, folder: folder.url)
        engine.speedLimit = library.settings.effectiveSpeedLimit
        pairingApprover = { request in
            await AppModel.askToPair(request)
        }
        engine.onChange = { [weak self] in self?.markDirty() }
    }

    /// Starts the server and the periodic save. Not called by hosted tests.
    func start() {
        startServer()
        saveTimer = Timer.scheduledTimer(withTimeInterval: 1, repeats: true) { [weak self] _ in
            MainActor.assumeIsolated { self?.saveIfNeeded(includingProgress: true) }
        }
    }

    // MARK: Saving

    private func markDirty() { dirty = true }

    /// Writes the library when something changed; with `includingProgress`, also while anything is running,
    /// so a crash loses at most a second of segment state.
    func saveIfNeeded(includingProgress: Bool) {
        let running = engine.downloads.contains { $0.state.isRunning }
        guard dirty || (includingProgress && running) else { return }
        flush()
    }

    func flush() {
        library.downloads = engine.downloads
        do {
            try store.save(library)
            dirty = false
        } catch {
            log.error("save failed: \(error.localizedDescription, privacy: .public)")
        }
    }

    // MARK: Settings

    func setAskBeforeStarting(_ value: Bool) { library.settings.askBeforeStarting = value; markDirty() }

    func setConnections(_ value: Int) {
        library.settings.connections = Limits.clampConnections(value)
        engine.connections = library.settings.connections
        markDirty()
    }

    /// Turns the cap on or off; running downloads follow at once.
    func setLimitSpeed(_ value: Bool) {
        library.settings.limitSpeed = value
        engine.speedLimit = library.settings.effectiveSpeedLimit
        markDirty()
    }

    func setSpeedLimit(_ bytesPerSecond: Int64) {
        library.settings.speedLimit = max(bytesPerSecond, SpeedLimiter.minimum)
        engine.speedLimit = library.settings.effectiveSpeedLimit
        markDirty()
    }

    func setConcurrent(_ value: Int) {
        library.settings.concurrent = Limits.clampConcurrent(value)
        engine.concurrent = library.settings.concurrent
        markDirty()
    }

    func setPort(_ value: UInt16) {
        guard value != library.settings.port else { return }
        library.settings.port = value
        markDirty()
        startServer()
    }

    /// Keeps a security-scoped bookmark so the sandbox lets the app back into the folder after a relaunch.
    func setFolder(_ url: URL) {
        scopedFolder?.stopAccessingSecurityScopedResource()
        scopedFolder = nil
        if url.standardizedFileURL == Self.defaultFolder.standardizedFileURL {
            library.settings.downloadFolderPath = nil
            library.settings.downloadFolderBookmark = nil
        } else {
            library.settings.downloadFolderPath = url.path
            library.settings.downloadFolderBookmark = try? url.bookmarkData(options: .withSecurityScope, includingResourceValuesForKeys: nil, relativeTo: nil)
        }
        let folder = Self.resolveFolder(library.settings)
        scopedFolder = folder.scoped
        engine.folder = folder.url
        markDirty()
    }

    var folder: URL { engine.folder }
    static var defaultFolder: URL { FileManager.default.urls(for: .downloadsDirectory, in: .userDomainMask)[0] }

    private static func resolveFolder(_ settings: Settings) -> (url: URL, scoped: URL?) {
        if let data = settings.downloadFolderBookmark {
            var stale = false
            if let url = try? URL(resolvingBookmarkData: data, options: .withSecurityScope, relativeTo: nil, bookmarkDataIsStale: &stale),
               url.startAccessingSecurityScopedResource() {
                return (url, url)
            }
        }
        if let path = settings.downloadFolderPath { return (URL(fileURLWithPath: path), nil) }
        return (defaultFolder, nil)
    }

    func setOpenAtLogin(_ value: Bool) {
        library.settings.openAtLogin = value
        markDirty()
        do {
            if value { try SMAppService.mainApp.register() } else { try SMAppService.mainApp.unregister() }
        } catch {
            log.error("login item: \(error.localizedDescription, privacy: .public)")
        }
    }

    func forgetPairedClients() {
        library.settings.pairedClients = []
        library.settings.pairingToken = Settings.makeToken()
        server?.token = library.settings.pairingToken
        server?.paired = false
        markDirty()
    }

    // MARK: Adding downloads

    enum AddError: Error, LocalizedError {
        case notAURL(String)
        case probe(String, String)
        case webPage(String)
        case noVideoOnPage(String)

        var errorDescription: String? {
            switch self {
            case .notAURL(let text): "“\(text)” is not an http or https link."
            case .probe(let url, let message): "\(url): \(message)"
            case .webPage(let url): "\(url) is a web page, not a file. Open it in your browser and use the Komizo extension to grab what is on it."
            case .noVideoOnPage(let url): "No video found on \(url). It may need a login, or the post may be private; open it in your browser and use the Komizo extension."
            }
        }
    }

    /// Adds every http(s) link in the text, one per line, probing each for its name. Throws for the first that fails.
    func addURLs(_ text: String) async throws {
        let lines = text.split(whereSeparator: \.isNewline).map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty }
        for line in lines {
            guard let url = URL(string: line), let scheme = url.scheme?.lowercased(), ["http", "https"].contains(scheme), url.host != nil else {
                throw AddError.notAURL(line)
            }
            let probe: ProbeResult
            do {
                probe = try await Probe.run(url, context: RequestContext(), session: session)
            } catch {
                throw AddError.probe(line, Self.describe(error))
            }
            if probe.contentType == "text/html" {
                // A page, not a file: a Facebook video page can still be read for its tracks; anything else needs the extension.
                guard FacebookPage.isFacebook(url) else { throw AddError.webPage(line) }
                guard let download = try await facebookDownload(for: url) else { throw AddError.noVideoOnPage(line) }
                engine.add(download)
                continue
            }
            var download = Download(url: url, name: probe.suggestedName, folder: folder)
            download.finalURL = probe.finalURL
            download.size = probe.size
            download.contentType = probe.contentType
            engine.add(download)
        }
    }

    /// Loads a Facebook video page offscreen as a browser would (a plain fetch is refused, and the page fills itself
    /// by script): as Safari, which gets progressive H.264 files, and as Chrome, which gets the DASH table. Safari's
    /// answer counts first and takes about a second, so Chrome only joins in when it takes longer.
    func facebookDownload(for url: URL) async throws -> Download? {
        let folder = folder
        let find = { @Sendable (html: String) in FacebookPage.download(for: url, html: html, folder: folder) }
        async let chrome = {
            try await Task.sleep(for: .seconds(2))
            return try await PageReader(as: .chrome).read(url, find: find)
        }()
        if let download = try? await PageReader(as: .safari).read(url, find: find) { return download }
        return try await chrome
    }

    static func describe(_ error: Error) -> String {
        if let failure = error as? DownloadFailure { return failure.message }
        if let probe = error as? ProbeError {
            switch probe {
            case .status(401), .status(403): return "the site did not allow it"
            case .status(404), .status(410): return "it is not there any more"
            case .status(let code): return "the server answered \(code)"
            case .notHTTP: return "not an HTTP response"
            }
        }
        return error.localizedDescription
    }

    // MARK: Catches from the extension

    /// The window's name and folder fields write here.
    func update(_ id: PendingCatch.ID, _ change: (inout PendingCatch) -> Void) {
        if let index = pending.firstIndex(where: { $0.id == id }) { change(&pending[index]) }
    }

    /// Start: at once when Komizo knows what to download, else as soon as it does.
    func startCatch(_ id: PendingCatch.ID) {
        guard let caught = pending.first(where: { $0.id == id }) else { return }
        switch caught.stage {
        case .finding: update(id) { $0.starting = true }
        case .ready: start(caught)
        case .refused: break
        }
    }

    /// Whether something the person started is still being found, and so is not in the list yet.
    var isFindingStarted: Bool { !findingUnasked.isEmpty || pending.contains(where: \.willStart) }

    /// Before quitting: waits for that, saves the list, and lets the browser hear that Komizo has it. False when one was
    /// refused and nobody else downloads it, which the person must see first.
    func settleStarted() async -> Bool {
        let started = Set(pending.filter(\.willStart).map(\.id))
        while isFindingStarted { try? await Task.sleep(for: .milliseconds(50)) }
        try? await Task.sleep(for: .milliseconds(200))
        flush()
        return !pending.contains { started.contains($0.id) && $0.refusal != nil && $0.incoming.browserKeeps != true }
    }

    /// Looks for a refused download once more, for when no browser waits for the answer.
    func tryAgain(_ id: PendingCatch.ID) {
        guard let caught = pending.first(where: { $0.id == id }), caught.refusal != nil else { return }
        update(id) {
            $0.stage = .finding
            $0.firstRefusal = nil
            $0.starting = $0.starting || !settings.askBeforeStarting
        }
        Task { try? await settle(id, caught.incoming, media: caught.media) }
    }

    /// Cancel, or closing the window before Start: whatever Komizo was finding out stops. The browser goes on with a download
    /// caught from it (`decisionsOn`); what was sent on purpose nobody downloads.
    func dismissCatch(_ id: PendingCatch.ID) {
        if let caught = pending.first(where: { $0.id == id }), caught.stage == .finding, let grab = caught.incoming.grab { cancelledGrabs.insert(grab) }
        pending.removeAll { $0.id == id }
        finding[id]?.cancel()
    }

    @discardableResult
    private func start(_ caught: PendingCatch) -> Download.ID {
        pending.removeAll { $0.id == caught.id }
        var download = Download(id: caught.incoming.id ?? caught.id, url: URL(string: caught.incoming.url)!, kind: caught.kind, name: caught.finalName, folder: caught.folder, context: caught.context)
        download.media = caught.media
        download.audioURL = caught.incoming.audioUrl.flatMap(URL.init(string:))
        if caught.folder.standardizedFileURL != folder.standardizedFileURL {
            // A folder chosen for this download alone: the sandbox only lets the app back in through a bookmark.
            download.folderBookmark = try? caught.folder.bookmarkData(options: .withSecurityScope, includingResourceValuesForKeys: nil, relativeTo: nil)
        }
        if let probe = caught.probe {
            download.finalURL = probe.finalURL
            download.size = probe.size
            download.contentType = probe.contentType
        }
        engine.add(download)
        return engine.downloads.last?.id ?? caught.id
    }

    #if DEBUG
    /// For the debug launch arguments and the tests.
    func appendPendingForDebugging(_ pending: PendingCatch) { self.pending.append(pending) }
    #endif

    /// Puts an incoming download in the window before anything is known of it. The next copy of a video, and a download that
    /// comes back after a refusal (the browser's own try after a link Komizo refused), take the place they had; so does
    /// whatever the person picks after a refusal, unless nobody else has the refused one.
    /// nil when the user has cancelled that video meanwhile.
    private func open(_ incoming: IncomingDownload, media: Bool) -> PendingCatch.ID? {
        if let grab = incoming.grab, cancelledGrabs.contains(grab) { return nil }
        let nextCopy = pending.first { $0.incoming.grab != nil && $0.incoming.grab == incoming.grab }
        let givenBack = pending.first { $0.refusal != nil && !$0.media && incoming.browserKeeps == true && $0.incoming.url == incoming.url }
        if let known = nextCopy ?? givenBack {
            update(known.id) { $0.incoming = incoming; $0.stage = .finding; $0.lost = false }
            return known.id
        }
        var caught = PendingCatch(incoming: incoming, media: media, name: Self.firstName(for: incoming, media: media), folder: folder)
        caught.stage = .finding
        if caught.picked, let known = pending.firstIndex(where: { $0.refusal != nil && ($0.incoming.url == incoming.url || (!$0.lost && $0.media == media && $0.incoming.grab == nil && incoming.grab == nil)) }) {
            pending[known] = caught
        } else {
            pending.append(caught)
        }
        onPending?()
        return caught.id
    }

    /// The best name before the server has been asked.
    private static func firstName(for incoming: IncomingDownload, media: Bool) -> String {
        if let filename = incoming.filename { return Filename.sanitised(filename) }
        guard let url = URL(string: incoming.url) else { return Filename.fallback }
        guard media else { return Filename.sanitised(Filename.fromURL(url)) }
        let joined = incoming.kind == "page" || incoming.kind == "dash"
        return Filename.mediaName(pageTitle: incoming.pageTitle ?? "Video", url: url, contentType: joined ? "video/mp4" : nil, videoId: incoming.videoId)
    }

    /// Finds out what an incoming download is, within `findingLimit`: for a file, its real name and size; for a stream, whether
    /// it can be saved; for a page, the video in it. Throws the reason it cannot be taken, in a full sentence.
    private func find(_ incoming: IncomingDownload, media: Bool) -> Task<PendingCatch, Error> {
        let work = Task { try await self.look(at: incoming, media: media) }
        let limit = findingLimit
        return Task {
            let timer = Task { try await Task.sleep(for: limit); work.cancel() }
            defer { timer.cancel() }
            do {
                return try await withTaskCancellationHandler { try await work.value } onCancel: { work.cancel() }
            } catch let failure as DownloadFailure {
                throw failure
            } catch {
                throw DownloadFailure(work.isCancelled ? "The site took too long to answer." : "Komizo could not reach the file: \(Self.describe(error)).".replacingOccurrences(of: "..", with: "."))
            }
        }
    }

    private func look(at incoming: IncomingDownload, media: Bool) async throws -> PendingCatch {
        var found = PendingCatch(incoming: incoming, media: media, name: "", folder: folder)
        let kind = found.kind
        guard let url = URL(string: incoming.url) else { throw DownloadFailure("This is not a web address.") }
        func named(_ name: String) -> PendingCatch {
            var named = PendingCatch(incoming: found.incoming, media: media, name: name, folder: folder)
            named.probe = found.probe
            return named
        }
        if kind.isStream {
            // Read the playlist or manifest now, so a protected or live stream says so before anything is queued.
            let plan = try await StreamSource.plan(kind, url: url, fetcher: MediaFetcher(context: incoming.context, session: session, retryDelays: [1]))
            // A DASH site that serves each track as one whole file gets the segmented file engine instead.
            if kind == .mpd, let video = plan.video.wholeFile {
                var whole = incoming
                whole.url = video.absoluteString
                whole.audioUrl = plan.audio?.wholeFile?.absoluteString
                whole.kind = whole.audioUrl == nil ? "file" : "dash"
                if plan.audio == nil || whole.audioUrl != nil { return try await look(at: whole, media: media) }
            }
            return named(Filename.mediaName(pageTitle: incoming.pageTitle ?? "Stream", url: url, contentType: nil))
        }
        if incoming.kind == "page" {
            // The extension hands over the page itself; Komizo reads it as Safari would and takes the H.264 file.
            guard FacebookPage.isFacebook(url) else { throw DownloadFailure("Komizo can only read Facebook video pages.") }
            guard let download = try await facebookDownload(for: url) else {
                throw DownloadFailure("No video found on that page. It may need a login.")
            }
            found.incoming.url = download.url.absoluteString
            found.incoming.audioUrl = download.audioURL?.absoluteString
            found.incoming.kind = "dash"
            // The title the popup showed, unless that names only the site.
            let title = incoming.pageTitle ?? ""
            return named(Filename.isBare(title) ? download.name : Filename.mediaName(pageTitle: title, url: download.url, contentType: "video/mp4"))
        }
        if kind == .dash {
            guard let audio = incoming.audioUrl, let audioURL = URL(string: audio), ["http", "https"].contains(audioURL.scheme?.lowercased() ?? "") else {
                throw DownloadFailure("The stream names no audio track.")
            }
            do {
                found.probe = try await Probe.run(url, context: incoming.context, session: session)
            } catch let refusal as ProbeError {
                throw refusal   // an address that has run out, say: another copy may do
            } catch {
                try Task.checkCancellation()   // the download itself tries again after a dropped connection
            }
            return named(Filename.mediaName(pageTitle: incoming.pageTitle ?? "Video", url: url, contentType: "video/mp4", videoId: incoming.videoId))
        }
        let probe = try await Probe.run(url, context: incoming.context, session: session)
        found.probe = probe
        let headerNamedIt = probe.suggestedName != Filename.sanitised(Filename.fromURL(probe.finalURL))
        var name = probe.suggestedName
        if let filename = incoming.filename {
            name = Filename.sanitised(filename)
        } else if media, !headerNamedIt {
            name = Filename.mediaName(pageTitle: incoming.pageTitle, url: probe.finalURL, contentType: probe.contentType, videoId: incoming.videoId)
        }
        // Grabbed media that a server names without an extension ("it asks") would not open by double-click.
        if media, (name as NSString).pathExtension.isEmpty, let ext = Filename.fileExtension(for: probe.contentType) {
            name += "." + ext
        }
        return named(name)
    }

    // MARK: The server

    func startServer() {
        server?.stop()
        let status = ServerStatus(version: Self.version, features: .init(media: true, av1: VTIsHardwareDecodeSupported(kCMVideoCodecType_AV1)))
        let server = ExtensionServer(port: settings.port, token: settings.pairingToken, status: status, delegate: self)
        server.paired = !settings.pairedClients.isEmpty
        self.server = server
        do {
            try server.start()
            serverListening = true
            serverError = nil
        } catch {
            serverListening = false
            serverError = "Port \(settings.port) could not be opened: \(error.localizedDescription). Komizo tries again every ten seconds."
            log.error("server: \(error.localizedDescription, privacy: .public)")
            Task { try? await Task.sleep(for: .seconds(10)); if !self.serverListening { self.startServer() } }
        }
    }

    var serverPort: UInt16 { settings.port }

    static func askToPair(_ request: PairRequest) async -> Bool {
        NSApp.activate()
        let alert = NSAlert()
        alert.messageText = "Allow \(request.name) to send downloads to Komizo?"
        alert.informativeText = "The Komizo extension in \(request.name) wants to hand its downloads to this app. Only allow browsers you use yourself."
        alert.addButton(withTitle: "Allow")
        alert.addButton(withTitle: "Don’t Allow")
        return alert.runModal() == .alertFirstButtonReturn
    }
}

extension AppModel: ExtensionServerDelegate {
    func server(_ server: ExtensionServer, approvePairing request: PairRequest) async -> Bool {
        let approved = await pairingApprover(request)
        if approved {
            library.settings.pairedClients.removeAll { $0.client == request.client && $0.name == request.name }
            library.settings.pairedClients.append(PairedClient(client: request.client, name: request.name))
            markDirty()
        }
        return approved
    }

    func server(_ server: ExtensionServer, receive download: IncomingDownload, media: Bool) async throws -> UUID {
        let work: Task<UUID, Error>
        if settings.askBeforeStarting {
            // The window first: finding out what to download can take seconds.
            guard let id = open(download, media: media) else { throw ServerError.cancelled }
            work = Task { try await settle(id, download, media: media) }
        } else {
            let id = download.id ?? UUID()
            findingUnasked.insert(id)
            work = Task {
                defer { findingUnasked.remove(id) }
                do {
                    return start(try await find(download, media: media).value)
                } catch let failure as DownloadFailure {
                    throw ServerError.badRequest(failure.message)
                }
            }
        }
        // An extension that names it asks what became of it (`decisionsOn`). It is not kept waiting for a slow site: the
        // browser opens six connections to Komizo at most.
        if let id = download.id { return id }
        return try await work.value
    }

    /// A link nobody has any more: its reason stays in the window for another try. When the window is not there (Komizo was
    /// not to ask, or it was closed), it opens for this one.
    func server(_ server: ExtensionServer, lost download: IncomingDownload) async {
        if let known = pending.first(where: { $0.refusal != nil && !$0.media && $0.incoming.url == download.url }) {
            update(known.id) { $0.lost = true }
        } else if let id = open(download, media: false) {
            update(id) { $0.lost = true; $0.starting = !settings.askBeforeStarting }
            Task { try? await settle(id, download, media: false) }
        }
    }

    /// What was started is in the list under the id the extension gave it, so the answer is right after a relaunch too.
    func server(_ server: ExtensionServer, decisionsOn ids: [UUID]) async -> [UUID: CatchDecision] {
        let until = ContinuousClock.now + decisionLimit
        while true {
            let started = Set(engine.downloads.map(\.id))
            let decisions = Dictionary(ids.map { id -> (UUID, CatchDecision) in
                if started.contains(id) { return (id, .taken) }
                if findingUnasked.contains(id) { return (id, .waiting) }
                guard let caught = pending.first(where: { $0.incoming.id == id }) else { return (id, .released) }
                return (id, caught.refusal == nil ? .waiting : .refused)
            }, uniquingKeysWith: { first, _ in first })
            guard decisions.values.allSatisfy({ $0 == .waiting }), !ids.isEmpty, ContinuousClock.now < until else { return decisions }
            try? await Task.sleep(for: .milliseconds(50))
        }
    }

    /// Finds out what a waiting download is, then starts it, leaves it for the person to start, or says why not.
    @discardableResult
    private func settle(_ id: PendingCatch.ID, _ download: IncomingDownload, media: Bool) async throws -> UUID {
        let work = find(download, media: media)
        finding[id] = work
        let result = await work.result
        finding[id] = nil
        guard let caught = pending.first(where: { $0.id == id }) else { throw ServerError.cancelled }
        switch result {
        case .success(let found):
            update(id) { $0.take(found) }
            if caught.starting, let ready = pending.first(where: { $0.id == id }) { return start(ready) }
            return id
        case .failure(let error):
            // Refused, so the browser offers its next copy, or keeps its own download rather than ending up with neither.
            let reason = (error as? DownloadFailure)?.message ?? Self.describe(error), first = caught.firstRefusal ?? reason
            update(id) { $0.firstRefusal = first }
            if download.more == true {
                Task {
                    try? await Task.sleep(for: nextCopyLimit)
                    if finding[id] == nil { refuse(id, first) }   // the browser went away
                }
            } else {
                refuse(id, first)
            }
            throw ServerError.badRequest(reason)
        }
    }

    /// The window says why, except for what a page started by itself: that stays with the browser, and a page could otherwise
    /// leave a stack of notices to close.
    private func refuse(_ id: PendingCatch.ID, _ reason: String) {
        guard let caught = pending.first(where: { $0.id == id }), caught.stage == .finding else { return }
        guard caught.picked || caught.starting else { pending.removeAll { $0.id == id }; return }
        update(id) { $0.stage = .refused(reason) }
        if caught.starting { onPending?() }   // its window may be closed
    }

    /// Reads each item's head or playlist, all at once and without retries: the popup is waiting on the answer.
    func server(_ server: ExtensionServer, inspect request: InspectRequest) async -> [InspectedMedia] {
        let session = self.session
        return await withTaskGroup(of: InspectedMedia?.self) { group in
            for item in request.items {
                guard let url = URL(string: item.url) else { continue }
                let context = RequestContext(referrer: request.referrer, cookies: item.cookies, userAgent: request.userAgent)
                group.addTask { await MediaInspector.inspect(url, kind: item.kind, fetcher: MediaFetcher(context: context, session: session, retryDelays: [])) }
            }
            var found: [InspectedMedia] = []
            for await result in group { if let result { found.append(result) } }
            return found
        }
    }
}
