import KomizoCore
import XCTest
@testable import Komizo

@MainActor
final class AppModelTests: XCTestCase {
    // Set up in the nonisolated setUpWithError, before any test touches them.
    nonisolated(unsafe) var folder: URL!
    nonisolated(unsafe) var store: LibraryStore!

    override func setUpWithError() throws {
        folder = FileManager.default.temporaryDirectory.appendingPathComponent("komizo-app-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        store = LibraryStore(url: folder.appendingPathComponent("library.json"))
        var library = Library()
        library.settings.downloadFolderPath = folder.path
        try store.save(library)
    }

    func testSettingsAreClampedToTheEngineLimits() throws {
        var library = store.load()
        library.settings.connections = 99
        library.settings.concurrent = 50
        try store.save(library)
        let model = AppModel(store: store)
        XCTAssertEqual(model.settings.connections, 32)
        XCTAssertEqual(model.settings.concurrent, 8)
        model.setConnections(10)
        XCTAssertEqual(model.engine.connections, 10)
    }

    func testPairingRecordsTheBrowserWhenApproved() async throws {
        let model = AppModel(store: store)
        model.pairingApprover = { _ in true }
        let server = ExtensionServer(port: 0, token: "t", status: ServerStatus(version: "0"), delegate: model)
        let approved = await model.server(server, approvePairing: PairRequest(client: "chrome", name: "Chrome"))
        XCTAssertTrue(approved)
        XCTAssertEqual(model.settings.pairedClients.map(\.name), ["Chrome"])
        model.pairingApprover = { _ in false }
        let denied = await model.server(server, approvePairing: PairRequest(client: "safari", name: "Safari"))
        XCTAssertFalse(denied)
        XCTAssertEqual(model.settings.pairedClients.count, 1)
    }

    func testAnUnreachableFileIsRefusedSoTheBrowserKeepsItsOwnDownload() async throws {
        let model = AppModel(store: store)
        let server = ExtensionServer(port: 0, token: "t", status: ServerStatus(version: "0"), delegate: model)
        let incoming = IncomingDownload(url: "http://127.0.0.1:1/nothing.zip", filename: "nothing.zip", pageTitle: "A Page")
        do {
            _ = try await model.server(server, receive: incoming, media: false)
            XCTFail("expected a refusal")
        } catch ServerError.badRequest {
            // The extension then leaves the browser's download alone.
        }
        XCTAssertNotNil(model.shown?.refusal, "the window says why")
        XCTAssertTrue(model.engine.downloads.isEmpty)
    }

    func testAStreamWaitsInThePanelWhenAskingIsOn() async throws {
        let site = try TestServer()
        site["/y.m3u8"] = .init(data: Data("#EXTM3U\n#EXTINF:4,\na.ts\n#EXT-X-ENDLIST\n".utf8), contentType: "application/vnd.apple.mpegurl")
        let model = AppModel(store: store)
        let server = ExtensionServer(port: 0, token: "t", status: ServerStatus(version: "0"), delegate: model)
        let shown = expectation(description: "panel asked")
        model.onPending = { shown.fulfill() }
        _ = try await model.server(server, receive: IncomingDownload(url: site.url("/y.m3u8").absoluteString, kind: "hls", pageTitle: "A Clip"), media: true)
        await fulfillment(of: [shown], timeout: 5)
        XCTAssertEqual(model.pending.first?.name, "A Clip")
        model.dismissCatch(model.pending.first!.id)
        XCTAssertTrue(model.pending.isEmpty)
    }

    func testAProtectedStreamIsRefusedInPlainWords() async throws {
        let site = try TestServer()
        let mpd = #"<MPD type="static" mediaPresentationDuration="PT5S"><Period><AdaptationSet mimeType="video/mp4"><ContentProtection value="cenc"/><Representation id="v" codecs="avc1.64001f" bandwidth="1"/></AdaptationSet></Period></MPD>"#
        site["/m.mpd"] = .init(data: Data(mpd.utf8), contentType: "application/dash+xml")
        let model = AppModel(store: store)
        let server = ExtensionServer(port: 0, token: "t", status: ServerStatus(version: "0"), delegate: model)
        do {
            _ = try await model.server(server, receive: IncomingDownload(url: site.url("/m.mpd").absoluteString, kind: "mpd", pageTitle: "Locked"), media: true)
            XCTFail("expected a refusal")
        } catch ServerError.badRequest(let message) {
            XCTAssertEqual(message, "This video is protected (DRM) and cannot be saved.")
        }
        XCTAssertEqual(model.shown?.refusal, "This video is protected (DRM) and cannot be saved.")
    }

    func testTheSpeedLimitReachesTheEngineAndSurvivesARelaunch() throws {
        let model = AppModel(store: store)
        XCTAssertNil(model.engine.limiter.bytesPerSecond)
        model.setSpeedLimit(3_000_000)
        XCTAssertNil(model.engine.limiter.bytesPerSecond, "a cap set while the limit is off waits for the switch")
        model.setLimitSpeed(true)
        XCTAssertEqual(model.engine.limiter.bytesPerSecond, 3_000_000)
        model.setSpeedLimit(10)
        XCTAssertEqual(model.engine.limiter.bytesPerSecond, SpeedLimiter.minimum)
        model.flush()
        XCTAssertEqual(AppModel(store: store).engine.limiter.bytesPerSecond, SpeedLimiter.minimum)
        model.setLimitSpeed(false)
        XCTAssertNil(model.engine.limiter.bytesPerSecond)
    }

    /// A DASH site that serves each track as one file goes through the segmented file engine, as Facebook's tracks do.
    func testADASHManifestOfWholeFilesBecomesAJoinedDownload() async throws {
        let site = try TestServer()
        let mpd = #"<MPD type="static" mediaPresentationDuration="PT5S"><Period><AdaptationSet mimeType="video/mp4"><Representation id="v" codecs="avc1.64001f" height="720" bandwidth="2"><BaseURL>v.mp4</BaseURL></Representation></AdaptationSet><AdaptationSet mimeType="audio/mp4"><Representation id="a" codecs="mp4a.40.2" bandwidth="1"><BaseURL>a.m4a</BaseURL></Representation></AdaptationSet></Period></MPD>"#
        site["/m.mpd"] = .init(data: Data(mpd.utf8), contentType: "application/dash+xml")
        site["/v.mp4"] = .init(data: Data(count: 100), contentType: "video/mp4")
        let model = AppModel(store: store)
        let server = ExtensionServer(port: 0, token: "t", status: ServerStatus(version: "0"), delegate: model)
        let shown = expectation(description: "panel asked")
        model.onPending = { shown.fulfill() }
        _ = try await model.server(server, receive: IncomingDownload(url: site.url("/m.mpd").absoluteString, kind: "mpd", pageTitle: "Whole"), media: true)
        await fulfillment(of: [shown], timeout: 5)
        let pending = try XCTUnwrap(model.pending.first)
        XCTAssertEqual(pending.kind, .dash)
        XCTAssertEqual(pending.incoming.url, site.url("/v.mp4").absoluteString)
        XCTAssertEqual(pending.incoming.audioUrl, site.url("/a.m4a").absoluteString)
        XCTAssertEqual(pending.name, "Whole.mp4")
    }

    /// The manifest's cookies are for its own host, also when what it names takes its place in the catch.
    func testTheTracksOfAManifestGetTheCookiesOfTheirOwnHost() async throws {
        let site = try TestServer()
        let elsewhere = "http://localhost:\(site.port)"
        let mpd = "<MPD type=\"static\" mediaPresentationDuration=\"PT5S\"><Period><AdaptationSet mimeType=\"video/mp4\"><Representation id=\"v\" codecs=\"avc1.64001f\" height=\"720\" bandwidth=\"2\"><BaseURL>\(elsewhere)/v.mp4</BaseURL></Representation></AdaptationSet><AdaptationSet mimeType=\"audio/mp4\"><Representation id=\"a\" codecs=\"mp4a.40.2\" bandwidth=\"1\"><BaseURL>a.m4a</BaseURL></Representation></AdaptationSet></Period></MPD>"
        site["/m.mpd"] = .init(data: Data(mpd.utf8), contentType: "application/dash+xml")
        site["/v.mp4"] = .init(data: Data(count: 100), contentType: "video/mp4")
        let model = AppModel(store: store)
        let server = ExtensionServer(port: 0, token: "t", status: ServerStatus(version: "0"), delegate: model)
        let sent = #"{"url":"\#(site.url("/m.mpd"))","kind":"mpd","cookies":"s=1"}"#
        _ = try await model.server(server, receive: JSONDecoder().decode(IncomingDownload.self, from: Data(sent.utf8)), media: true)
        XCTAssertEqual(model.pending.first?.kind, .dash)
        XCTAssertEqual(site.requests.map { "\($0.path) \($0.headers["cookie"] ?? "-")" }, ["/m.mpd s=1", "/v.mp4 -"])
    }

    func testACatchToAChosenFolderCarriesABookmark() throws {
        let model = AppModel(store: store)
        let chosen = folder.appendingPathComponent("chosen", isDirectory: true)
        try FileManager.default.createDirectory(at: chosen, withIntermediateDirectories: true)
        let pending = PendingCatch(incoming: IncomingDownload(url: "https://x/a.zip"), media: false, name: "a.zip", folder: chosen)
        model.appendPendingForDebugging(pending)
        model.startCatch(pending.id)
        let download = try XCTUnwrap(model.engine.downloads.first)
        XCTAssertNotNil(download.folderBookmark)
        XCTAssertEqual(download.folder.standardizedFileURL, chosen.standardizedFileURL)
        let other = PendingCatch(incoming: IncomingDownload(url: "https://x/b.zip"), media: false, name: "b.zip", folder: model.folder)
        model.appendPendingForDebugging(other)
        model.startCatch(other.id)
        XCTAssertNil(model.engine.downloads.last?.folderBookmark, "the global folder has the app's own bookmark")
    }

    // MARK: The window opens before the download is known

    /// A model, a server and a site that takes `delay` milliseconds to answer.
    private func slowSite(_ delay: Int = 400) throws -> (AppModel, ExtensionServer, TestServer) {
        let site = try TestServer()
        site.responseDelayMs = delay
        site["/a.zip"] = .init(data: Data(count: 100), contentType: "application/zip")
        site["/v.mp4"] = .init(data: Data(count: 100), contentType: "video/mp4")
        site["/gone.mp4"] = .init(data: Data(), status: 403)
        let model = AppModel(store: store)
        return (model, ExtensionServer(port: 0, token: "t", status: ServerStatus(version: "0"), delegate: model), site)
    }

    /// Hands a download over and waits until the window shows it.
    private func hand(_ incoming: IncomingDownload, media: Bool = false, to model: AppModel, _ server: ExtensionServer) async -> Task<UUID, Error> {
        let opened = expectation(description: "window")
        model.onPending = { opened.fulfill() }
        let answer = Task { try await model.server(server, receive: incoming, media: media) }
        await fulfillment(of: [opened], timeout: 0.3)
        model.onPending = nil
        return answer
    }

    private func refusal(_ answer: Task<UUID, Error>) async -> String? {
        if case .failure(ServerError.badRequest(let reason)) = await answer.result { reason } else { nil }
    }

    func testTheWindowOpensBeforeTheSiteAnswersAndKeepsWhatWasTyped() async throws {
        let (model, server, site) = try slowSite()
        let answer = await hand(IncomingDownload(url: site.url("/v.mp4").absoluteString, pageTitle: "A Clip"), media: true, to: model, server)
        let id = try XCTUnwrap(model.shown?.id)
        XCTAssertEqual(model.shown?.stage, .finding)
        XCTAssertEqual(model.shown?.name, "A Clip.mp4")
        model.update(id) { $0.name = "Mine.mp4"; $0.folder = self.folder.appendingPathComponent("chosen") }
        _ = try await answer.value
        XCTAssertEqual(model.shown?.id, id)
        XCTAssertEqual(model.shown?.stage, .ready)
        XCTAssertEqual(model.shown?.name, "Mine.mp4")
        XCTAssertEqual(model.shown?.folder.lastPathComponent, "chosen")
        XCTAssertEqual(model.shown?.probe?.size, 100)
    }

    func testANameNobodyTouchedFollowsWhatIsFound() async throws {
        let (model, server, site) = try slowSite()
        site["/x"] = .init(data: Data(count: 5), contentType: "application/zip", headers: ["Content-Disposition": "attachment; filename=\"real.zip\""])
        let answer = await hand(IncomingDownload(url: site.url("/x").absoluteString), to: model, server)
        let id = try XCTUnwrap(model.shown?.id)
        XCTAssertEqual(model.shown?.name, "x")
        model.update(id) { $0.name = "x" }   // the text field reports what it was given
        _ = try await answer.value
        XCTAssertEqual(model.shown?.name, "real.zip")
    }

    func testANameTypedBeforeTheExtensionWasKnownGetsIt() async throws {
        let (model, server, site) = try slowSite()
        site["/x"] = .init(data: Data(count: 5), contentType: "application/zip", headers: ["Content-Disposition": "attachment; filename=\"real.zip\""])
        let answer = await hand(IncomingDownload(url: site.url("/x").absoluteString), to: model, server)
        let id = try XCTUnwrap(model.shown?.id)
        model.update(id) { $0.name = "Mine" }
        _ = try await answer.value
        XCTAssertEqual(model.shown?.name, "Mine")
        model.startCatch(id)
        XCTAssertEqual(model.engine.downloads.map(\.name), ["Mine.zip"])
    }

    func testStartPressedEarlyStartsOnceTheFileIsKnown() async throws {
        let (model, server, site) = try slowSite()
        let answer = await hand(IncomingDownload(url: site.url("/a.zip").absoluteString), to: model, server)
        model.startCatch(try XCTUnwrap(model.shown?.id))
        XCTAssertTrue(model.engine.downloads.isEmpty)
        _ = try await answer.value
        XCTAssertEqual(model.engine.downloads.map(\.name), ["a.zip"])
        XCTAssertTrue(model.pending.isEmpty)
    }

    func testCancelStopsTheWorkAndNobodyDownloadsIt() async throws {
        let (model, server, site) = try slowSite(5000)
        let started = ContinuousClock.now
        let answer = await hand(IncomingDownload(url: site.url("/v.mp4").absoluteString, grab: "g", more: true), media: true, to: model, server)
        model.dismissCatch(try XCTUnwrap(model.shown?.id))
        guard case .failure(ServerError.cancelled) = await answer.result else { return XCTFail("the browser must not take it back") }
        XCTAssertLessThan(ContinuousClock.now - started, .seconds(2), "the request was let run on")
        XCTAssertTrue(model.pending.isEmpty)
        // A copy the browser had already sent on is not offered again.
        model.onPending = { XCTFail("a second window") }
        do { _ = try await model.server(server, receive: IncomingDownload(url: site.url("/v.mp4").absoluteString, grab: "g"), media: true); XCTFail("taken") } catch ServerError.cancelled {}
        XCTAssertTrue(model.pending.isEmpty && model.engine.downloads.isEmpty)
    }

    func testTheNextCopyOfAVideoTakesOverTheSameWindow() async throws {
        let (model, server, site) = try slowSite(100)
        let first = await hand(IncomingDownload(url: site.url("/gone.mp4").absoluteString, pageTitle: "A Clip", grab: "g", more: true), media: true, to: model, server)
        let id = try XCTUnwrap(model.shown?.id)
        model.update(id) { $0.name = "Mine.mp4" }
        let reason = await refusal(first)
        XCTAssertEqual(reason, "Komizo could not reach the file: the site did not allow it.")
        XCTAssertEqual(model.shown?.stage, .finding, "another copy is coming")
        model.onPending = { XCTFail("a second window") }
        _ = try await model.server(server, receive: IncomingDownload(url: site.url("/v.mp4").absoluteString, pageTitle: "A Clip", grab: "g"), media: true)
        XCTAssertEqual(model.pending.map(\.id), [id])
        XCTAssertEqual(model.shown?.stage, .ready)
        XCTAssertEqual(model.shown?.name, "Mine.mp4")
    }

    /// The extension stays the old one until the browser reloads it.
    func testAnOlderExtensionsNextCopyReplacesTheRefusedOne() async throws {
        let (model, server, site) = try slowSite(0)
        _ = await refusal(await hand(IncomingDownload(url: site.url("/gone.mp4").absoluteString), media: true, to: model, server))
        _ = try await hand(IncomingDownload(url: site.url("/v.mp4").absoluteString), media: true, to: model, server).value
        XCTAssertEqual(model.pending.map(\.stage), [.ready])
    }

    func testAPromisedCopyThatNeverComesLeavesTheReason() async throws {
        let (model, server, site) = try slowSite(0)
        model.nextCopyLimit = .milliseconds(100)
        _ = await refusal(await hand(IncomingDownload(url: site.url("/gone.mp4").absoluteString, grab: "g", more: true), media: true, to: model, server))
        try await Task.sleep(for: .milliseconds(400))
        XCTAssertNotNil(model.shown?.refusal)
    }

    /// A clicked link Komizo refuses goes to the browser, whose own download is then caught and refused in turn.
    func testADownloadGivenBackToTheBrowserKeepsToOneWindow() async throws {
        let (model, server, site) = try slowSite(0)
        site["/b.zip"] = .init(data: Data(), status: 404)
        let link = site.url("/b.zip").absoluteString
        let reason = await refusal(await hand(IncomingDownload(url: link, pageTitle: "A Page"), to: model, server))
        XCTAssertEqual(reason, "Komizo could not reach the file: it is not there any more.")
        let id = try XCTUnwrap(model.shown?.id)
        model.update(id) { $0.name = "Mine.zip" }
        model.onPending = { XCTFail("a second window") }
        XCTAssertNotEqual(model.shown?.incoming.browserKeeps, true, "not until the browser has it")
        do { _ = try await model.server(server, receive: IncomingDownload(url: link, browserKeeps: true), media: false); XCTFail("taken") } catch ServerError.badRequest {}
        XCTAssertEqual(model.shown?.refusal, reason)
        XCTAssertEqual(model.shown?.incoming.browserKeeps, true)
        XCTAssertEqual(model.pending.map(\.id), [id])
        XCTAssertEqual(model.shown?.name, "Mine.zip")
        // Another link that fails takes its place, with a name of its own.
        _ = await refusal(await hand(IncomingDownload(url: site.url("/c.zip").absoluteString, pageTitle: "A Page"), to: model, server))
        XCTAssertEqual(model.pending.map(\.name), ["c.zip"])
        XCTAssertTrue(model.engine.downloads.isEmpty)
    }

    // MARK: What was started is not lost

    /// The window's close button, and whether the window then goes. No real panel: that would take the keyboard.
    private func close(_ model: AppModel) -> Bool { WindowManager(model: model).windowShouldClose(NSWindow()) }

    func testClosingTheWindowAfterStartKeepsTheDownload() async throws {
        let (model, server, site) = try slowSite()
        let answer = await hand(IncomingDownload(url: site.url("/a.zip").absoluteString), to: model, server)
        model.startCatch(try XCTUnwrap(model.shown?.id))
        XCTAssertTrue(close(model))
        _ = try await answer.value
        XCTAssertEqual(model.engine.downloads.map(\.name), ["a.zip"])
        XCTAssertTrue(model.pending.isEmpty)
    }

    func testClosingTheWindowBeforeStartCancels() async throws {
        let (model, server, site) = try slowSite(2000)
        let answer = await hand(IncomingDownload(url: site.url("/a.zip").absoluteString, browserKeeps: true), to: model, server)
        XCTAssertTrue(close(model))
        guard case .failure(ServerError.cancelled) = await answer.result else { return XCTFail("not cancelled") }
        XCTAssertTrue(model.engine.downloads.isEmpty && model.pending.isEmpty)
    }

    func testClosingAnotherDownloadsWindowKeepsTheStartedOne() async throws {
        let (model, server, site) = try slowSite(600)
        let started = await hand(IncomingDownload(url: site.url("/a.zip").absoluteString), to: model, server)
        model.startCatch(try XCTUnwrap(model.shown?.id))
        let other = await hand(IncomingDownload(url: site.url("/v.mp4").absoluteString), to: model, server)
        XCTAssertEqual(model.shown?.incoming.url, site.url("/v.mp4").absoluteString)
        XCTAssertTrue(close(model), "nothing is left to ask")
        guard case .failure(ServerError.cancelled) = await other.result else { return XCTFail("not cancelled") }
        _ = try await started.value
        XCTAssertEqual(model.engine.downloads.map(\.name), ["a.zip"])
    }

    func testAStartedDownloadThatIsRefusedBringsTheWindowBack() async throws {
        let (model, server, site) = try slowSite()
        let answer = await hand(IncomingDownload(url: site.url("/gone.mp4").absoluteString, browserKeeps: true), to: model, server)
        model.startCatch(try XCTUnwrap(model.shown?.id))
        XCTAssertTrue(close(model))
        let back = expectation(description: "window")
        model.onPending = { back.fulfill() }
        let reason = await refusal(answer)
        await fulfillment(of: [back], timeout: 1)
        XCTAssertNotNil(reason)
        XCTAssertEqual(model.shown?.refusal, reason)
    }

    /// The browser holds its own download until it is told what the user decided.
    func testTheBrowserIsToldWhatTheUserDecided() async throws {
        let (model, server, site) = try slowSite(100)
        model.decisionLimit = .milliseconds(100)
        let link = site.url("/a.zip").absoluteString, started = UUID(), cancelled = UUID(), refused = UUID()
        func decision(_ id: UUID) async -> CatchDecision? { await model.server(server, decisionsOn: [id])[id] }

        let first = await hand(IncomingDownload(url: link, browserKeeps: true, id: started), to: model, server)
        let whileFinding = await decision(started)
        XCTAssertEqual(whileFinding, .waiting)
        _ = try await first.value
        try await until { model.shown?.stage == .ready }
        let whileOpen = await decision(started)
        XCTAssertEqual(whileOpen, .waiting)
        model.decisionLimit = .seconds(20)
        async let asked = decision(started)   // the answer comes with the click, not at the limit
        model.startCatch(try XCTUnwrap(model.shown?.id))
        let afterStart = await asked
        XCTAssertEqual(afterStart, .taken)

        _ = try await hand(IncomingDownload(url: link, browserKeeps: true, id: cancelled), to: model, server).value
        async let askedToo = decision(cancelled)
        XCTAssertTrue(close(model))
        let afterClosing = await askedToo
        XCTAssertEqual(afterClosing, .released)

        _ = await hand(IncomingDownload(url: site.url("/gone.mp4").absoluteString, pageTitle: "A Page", id: refused), to: model, server)
        let afterRefusal = await decision(refused)
        XCTAssertEqual(afterRefusal, .refused)
        XCTAssertNotNil(model.shown?.refusal)

        // Komizo is quit and opened again before the browser asked.
        model.flush()
        let relaunched = AppModel(store: store)
        let later = await relaunched.server(server, decisionsOn: [started, cancelled])
        XCTAssertEqual(later, [started: .taken, cancelled: .released])
    }

    /// The browser opens six connections to Komizo at most, so nothing may hold one per window.
    func testManyWindowsHoldNoConnectionEach() async throws {
        let (model, server, site) = try slowSite(3000)
        let ids = (0..<10).map { _ in UUID() }, asked = ContinuousClock.now
        for id in ids { _ = try await model.server(server, receive: IncomingDownload(url: site.url("/a.zip").absoluteString, browserKeeps: true, id: id), media: false) }
        XCTAssertLessThan(ContinuousClock.now - asked, .seconds(1), "answered before the slow site has")
        XCTAssertEqual(model.pending.count, 10)
        async let decisions = model.server(server, decisionsOn: ids)
        try await Task.sleep(for: .milliseconds(100))
        model.dismissCatch(try XCTUnwrap(model.pending.first { $0.incoming.id == ids[7] }?.id))
        let known = await decisions
        XCTAssertEqual(known.filter { $0.value != .waiting }, [ids[7]: .released])
        let stranger = UUID(), all = await model.server(server, decisionsOn: ids + [stranger])
        XCTAssertEqual(all[stranger], .released, "at once, with the others still waiting")
        XCTAssertEqual(all.values.filter { $0 == .waiting }.count, 9)
        for caught in model.pending { model.dismissCatch(caught.id) }
    }

    func testWhatNeedsNoStartIsTaken() async throws {
        let (model, server, site) = try slowSite()
        model.setAskBeforeStarting(false)
        let id = UUID(), incoming = IncomingDownload(url: site.url("/a.zip").absoluteString, browserKeeps: true, id: id)
        let answer = Task { try await model.server(server, receive: incoming, media: false) }
        try await until { model.isFindingStarted }
        let decisions = await model.server(server, decisionsOn: [id])
        XCTAssertEqual(decisions, [id: .taken])
        _ = try await answer.value
    }

    func testQuittingWaitsForWhatWasStarted() async throws {
        let (model, server, site) = try slowSite()
        XCTAssertFalse(model.isFindingStarted)
        let answer = await hand(IncomingDownload(url: site.url("/a.zip").absoluteString), to: model, server)
        XCTAssertFalse(model.isFindingStarted, "not started: the browser keeps it")
        model.startCatch(try XCTUnwrap(model.shown?.id))
        XCTAssertTrue(model.isFindingStarted)
        let mayQuit = await model.settleStarted()
        XCTAssertTrue(mayQuit)
        XCTAssertEqual(store.load().downloads.map(\.name), ["a.zip"], "it is in the list the next time")
        _ = try await answer.value

        let refused = await hand(IncomingDownload(url: site.url("/gone.mp4").absoluteString, pageTitle: "A Page"), to: model, server)
        model.startCatch(try XCTUnwrap(model.shown?.id))
        let mayQuitThen = await model.settleStarted()
        XCTAssertFalse(mayQuitThen, "the person is told first")
        XCTAssertNotNil(model.shown?.refusal)
        _ = await refused.result
        let mayQuitNow = await model.settleStarted()
        XCTAssertTrue(mayQuitNow, "and only once")
    }

    func testQuittingWaitsForADownloadThatNeedsNoStart() async throws {
        let (model, server, site) = try slowSite()
        model.setAskBeforeStarting(false)
        let incoming = IncomingDownload(url: site.url("/a.zip").absoluteString)
        let answer = Task { try await model.server(server, receive: incoming, media: false) }
        try await Task.sleep(for: .milliseconds(100))
        XCTAssertTrue(model.isFindingStarted)
        let mayQuit = await model.settleStarted()
        XCTAssertTrue(mayQuit)
        XCTAssertEqual(store.load().downloads.map(\.name), ["a.zip"])
        _ = try await answer.value
    }

    // MARK: Refusals

    func testDownloadsAPageStartsAndKomizoRefusesLeaveNothing() async throws {
        let (model, server, site) = try slowSite(0)
        let link = site.url("/gone.mp4").absoluteString
        for n in 1...20 {
            _ = try? await model.server(server, receive: IncomingDownload(url: link + "?\(n)", browserKeeps: true), media: false)
        }
        XCTAssertTrue(model.pending.isEmpty)
        _ = await refusal(await hand(IncomingDownload(url: link, pageTitle: "A Page"), to: model, server))
        _ = try? await model.server(server, receive: IncomingDownload(url: link + "?21", browserKeeps: true), media: false)
        XCTAssertEqual(model.pending.map(\.incoming.url), [link], "the one the person clicked still says why")
        XCTAssertNotNil(model.shown?.refusal)
    }

    func testALinkTheBrowserCannotTakeBackCanBeTriedAgain() async throws {
        let (model, server, site) = try slowSite(0)
        let link = IncomingDownload(url: site.url("/back.zip").absoluteString, pageTitle: "A Page")
        _ = await refusal(await hand(link, to: model, server))
        await model.server(server, lost: link)
        XCTAssertEqual(model.shown?.lost, true)
        // Neither a page's own failures nor another link's take it away.
        _ = try? await model.server(server, receive: IncomingDownload(url: site.url("/x.zip").absoluteString, browserKeeps: true), media: false)
        _ = await refusal(await hand(IncomingDownload(url: site.url("/y.zip").absoluteString, pageTitle: "A Page"), to: model, server))
        XCTAssertEqual(model.pending.map(\.lost), [true, false])
        let id = try XCTUnwrap(model.pending.first?.id)
        model.tryAgain(id)
        XCTAssertEqual(model.pending.first?.stage, .finding)
        try await until { model.pending.first?.refusal != nil }
        XCTAssertEqual(model.pending.first?.lost, true, "still nobody has it")
        site["/back.zip"] = .init(data: Data(count: 100), contentType: "application/zip")
        model.tryAgain(id)
        try await until { model.pending.first?.stage == .ready }
        model.startCatch(id)
        XCTAssertEqual(model.engine.downloads.map(\.name), ["back.zip"])
    }

    func testALostLinkOpensTheWindowWhenKomizoDoesNotAsk() async throws {
        let (model, server, site) = try slowSite(0)
        model.setAskBeforeStarting(false)
        let link = IncomingDownload(url: site.url("/back.zip").absoluteString, pageTitle: "A Page")
        _ = try? await model.server(server, receive: link, media: false)
        XCTAssertTrue(model.pending.isEmpty)
        let opened = expectation(description: "window")
        opened.assertForOverFulfill = false
        model.onPending = { opened.fulfill() }
        await model.server(server, lost: link)
        await fulfillment(of: [opened], timeout: 0.3)
        try await until { model.shown?.refusal != nil }
        XCTAssertEqual(model.shown?.lost, true)
        site["/back.zip"] = .init(data: Data(count: 100), contentType: "application/zip")
        model.tryAgain(try XCTUnwrap(model.shown?.id))
        try await until { !model.engine.downloads.isEmpty }
        XCTAssertTrue(model.pending.isEmpty, "it starts by itself, as it would have")
    }

    private func until(_ done: () -> Bool) async throws {
        for _ in 0..<100 where !done() { try await Task.sleep(for: .milliseconds(20)) }
        XCTAssertTrue(done())
    }

    func testATypedNameFollowsTheExtensionItWasSuggested() async throws {
        let (model, server, site) = try slowSite()
        site["/x.php"] = .init(data: Data(count: 5), contentType: "application/zip", headers: ["Content-Disposition": "attachment; filename=\"real.zip\""])
        for (typed, kept) in [("Mine.php", "Mine.zip"), ("Mine.tar", "Mine.tar")] {
            let answer = await hand(IncomingDownload(url: site.url("/x.php").absoluteString), to: model, server)
            let id = try XCTUnwrap(model.shown?.id)
            model.update(id) { $0.name = typed }
            _ = try await answer.value
            XCTAssertEqual(model.shown?.name, kept)
            model.dismissCatch(id)
        }
    }

    func testASiteThatNeverAnswersIsRefusedInTime() async throws {
        let (model, server, site) = try slowSite(5000)
        model.findingLimit = .milliseconds(300)
        let reason = await refusal(await hand(IncomingDownload(url: site.url("/a.zip").absoluteString, pageTitle: "A Page"), to: model, server))
        XCTAssertEqual(reason, "The site took too long to answer.")
        XCTAssertEqual(model.shown?.refusal, reason)
    }

    func testAJoinedVideoTheSiteRefusesLeavesRoomForTheNextCopy() async throws {
        let (model, server, site) = try slowSite(0)
        let reason = await refusal(await hand(IncomingDownload(url: site.url("/gone.mp4").absoluteString, kind: "dash", audioUrl: site.url("/v.mp4").absoluteString), media: true, to: model, server))
        XCTAssertEqual(reason, "Komizo could not reach the file: the site did not allow it.")
    }

    func testAPageIsReadAsSoonAsItHoldsWhatIsLookedFor() async throws {
        let site = try TestServer()
        site["/p"] = .init(data: Data("<title>t</title><p>here it is</p>".utf8), contentType: "text/html")
        let started = ContinuousClock.now
        let found = try await PageReader(as: .safari).read(site.url("/p")) { $0.contains("here it is") ? "yes" : nil }
        XCTAssertEqual(found, "yes")
        XCTAssertLessThan(ContinuousClock.now - started, .seconds(3), "the settling time was sat out")
        let missing = try await PageReader(as: .safari).read(site.url("/p"), settle: .milliseconds(200)) { $0.contains("nothing") ? "yes" : nil }
        XCTAssertNil(missing)
    }

    func testFlushWritesTheLibrary() throws {
        let model = AppModel(store: store)
        model.setAskBeforeStarting(false)
        model.flush()
        XCTAssertFalse(store.load().settings.askBeforeStarting)
    }
}
