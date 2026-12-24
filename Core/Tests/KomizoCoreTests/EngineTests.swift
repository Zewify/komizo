import Foundation
import Testing
@testable import KomizoCore

@MainActor
struct EngineTests {
    let server: TestServer
    let folder: URL
    let blob = TestServer.blob(2 << 20)

    init() throws {
        server = try TestServer()
        server["/a.bin"] = TestServer.Resource(data: blob)
        server["/b.bin"] = TestServer.Resource(data: blob)
        server["/c.bin"] = TestServer.Resource(data: blob)
        folder = FileManager.default.temporaryDirectory.appendingPathComponent("komizo-engine-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    }

    /// Tests that need downloads still running set `speedLimit` to `SpeedLimiter.minimum`: a 2 MiB file takes twenty
    /// seconds at it, however busy the machine is, where a slow server only hoped to; `nil` lets them all finish at once.
    func engine(concurrent: Int = 2) -> DownloadEngine {
        DownloadEngine(downloads: [], connections: 2, concurrent: concurrent, folder: folder, retryDelays: [0.05])
    }

    func request(_ path: String, name: String? = nil) -> Download {
        Download(url: server.url(path), name: name ?? String(path.dropFirst()), folder: folder)
    }

    /// Polls until the condition holds or five seconds pass (the suites run in parallel, so a slow start is normal).
    func eventually(_ condition: @MainActor () -> Bool) async -> Bool {
        for _ in 0..<500 {
            if condition() { return true }
            try? await Task.sleep(for: .milliseconds(10))
        }
        return condition()
    }

    @Test func queueRunsTwoAtATimeAndStartsTheThirdWhenOneFinishes() async throws {
        let engine = engine(concurrent: 2)
        engine.speedLimit = SpeedLimiter.minimum
        let a = engine.add(request("/a.bin"))
        let b = engine.add(request("/b.bin"))
        let c = engine.add(request("/c.bin"))
        #expect(await eventually { engine.download(a)?.state.isRunning == true && engine.download(b)?.state.isRunning == true })
        #expect(engine.download(c)?.state == .queued)
        engine.speedLimit = nil
        #expect(await eventually { engine.download(a)?.state == .finished })
        #expect(await eventually { engine.download(c)?.state.isRunning == true || engine.download(c)?.state == .finished })
        #expect(await eventually { engine.downloads.allSatisfy { $0.state == .finished } })
        #expect(try Data(contentsOf: URL(fileURLWithPath: engine.download(c)!.finalPath!)) == blob)
    }

    @Test func pauseAllAndResumeAll() async throws {
        let engine = engine(concurrent: 2)
        engine.speedLimit = SpeedLimiter.minimum
        let a = engine.add(request("/a.bin"))
        let c = engine.add(request("/c.bin"))
        _ = engine.add(request("/b.bin"))
        #expect(await eventually { engine.download(a)?.state == .downloading })
        engine.pauseAll()
        #expect(await eventually { engine.downloads.allSatisfy { $0.state == .paused } })
        #expect(engine.downloads.allSatisfy { $0.state == .paused })
        engine.speedLimit = nil
        engine.resumeAll()
        #expect(await eventually { engine.downloads.allSatisfy { $0.state == .finished } })
        _ = c
    }

    @Test func pausingAQueuedDownloadKeepsItOutOfTheQueue() async throws {
        let engine = engine(concurrent: 1)
        engine.speedLimit = SpeedLimiter.minimum
        let a = engine.add(request("/a.bin"))
        let b = engine.add(request("/b.bin"))
        #expect(await eventually { engine.download(a)?.state.isRunning == true })
        engine.pause(b)
        #expect(engine.download(b)?.state == .paused)
        engine.speedLimit = nil
        #expect(await eventually { engine.download(a)?.state == .finished })
        try? await Task.sleep(for: .milliseconds(100))
        #expect(engine.download(b)?.state == .paused)
        engine.resume(b)
        #expect(await eventually { engine.download(b)?.state == .finished })
    }

    @Test func removeWithDeleteRemovesTheFile() async throws {
        let engine = engine()
        let a = engine.add(request("/a.bin"))
        #expect(await eventually { engine.download(a)?.state == .finished })
        let path = engine.download(a)!.finalPath!
        #expect(FileManager.default.fileExists(atPath: path))
        engine.remove(a, deleteFile: true)
        #expect(engine.download(a) == nil)
        #expect(!FileManager.default.fileExists(atPath: path))
    }

    @Test func cancelWhileRunningRemovesThePart() async throws {
        let engine = engine()
        engine.speedLimit = SpeedLimiter.minimum
        let a = engine.add(request("/a.bin"))
        #expect(await eventually { (engine.progress(for: a)?.bytes ?? 0) > 0 })
        engine.cancel(a)
        #expect(await eventually { engine.download(a)?.state == .cancelled })
        #expect(!FileManager.default.fileExists(atPath: folder.appendingPathComponent("a.bin.komizopart").path))
        engine.speedLimit = nil
        engine.retry(a)
        #expect(await eventually { engine.download(a)?.state == .finished })
    }

    @Test func concurrentSameNameGetsDistinctPartFiles() async throws {
        let engine = engine()
        engine.speedLimit = SpeedLimiter.minimum
        let first = engine.add(request("/a.bin", name: "same.bin"))
        let second = engine.add(request("/b.bin", name: "same.bin"))
        #expect(engine.download(first)?.name == "same.bin")
        #expect(engine.download(second)?.name == "same 2.bin")
        engine.speedLimit = nil
        #expect(await eventually { engine.downloads.allSatisfy { $0.state == .finished } })
        #expect(engine.download(first)?.finalPath?.hasSuffix("/same.bin") == true)
        #expect(engine.download(second)?.finalPath?.hasSuffix("/same 2.bin") == true)
    }

    @Test func interruptedDownloadsLoadAsPausedAndQueuedOnesStart() async throws {
        var interrupted = request("/a.bin")
        interrupted.state = .downloading
        var queued = request("/b.bin")
        queued.state = .queued
        let engine = DownloadEngine(downloads: [interrupted, queued], connections: 2, concurrent: 2, folder: folder, retryDelays: [0.05])
        #expect(engine.download(interrupted.id)?.state == .paused)
        #expect(await eventually { engine.download(queued.id)?.state == .finished })
    }

    @Test func hlsDownloadsSaveOneFile() async throws {
        let a = Data("AAAA".utf8), b = Data("BBBB".utf8)
        server["/a.ts"] = .init(data: a)
        server["/b.ts"] = .init(data: b)
        server["/media.m3u8"] = .init(data: Data("#EXTM3U\n#EXTINF:4,\na.ts\n#EXTINF:4,\nb.ts\n#EXT-X-ENDLIST\n".utf8))
        let engine = engine()
        var request = request("/media.m3u8", name: "Clip")
        request.kind = .hls
        let id = engine.add(request)
        #expect(await eventually { engine.download(id)?.state == .finished })
        let done = try #require(engine.download(id))
        #expect(done.finalPath?.hasSuffix("/Clip.ts") == true)
        #expect(try Data(contentsOf: URL(fileURLWithPath: done.finalPath!)) == a + b)
        #expect(done.mediaDone == 2)
        #expect(done.mediaTotal == 2)
        #expect(done.fraction == 1)
    }

    @Test func pauseAndCancelWhileProbingAreHonoured() async throws {
        server.responseDelayMs = 400
        let engine = engine()
        let a = engine.add(request("/a.bin"))
        let b = engine.add(request("/b.bin"))
        #expect(engine.download(a)?.state == .probing)
        engine.pause(a)
        engine.cancel(b)
        #expect(await eventually { engine.download(a)?.state == .paused && engine.download(b)?.state == .cancelled })
        try? await Task.sleep(for: .seconds(1))
        #expect(engine.download(a)?.state == .paused)
        #expect(engine.download(b)?.state == .cancelled)
        #expect(!FileManager.default.fileExists(atPath: folder.appendingPathComponent("a.bin").path))
        #expect(!FileManager.default.fileExists(atPath: folder.appendingPathComponent("b.bin.komizopart").path))
    }

    @Test func removeWhileProbingDoesNotLeaveAnOrphanFile() async throws {
        server.responseDelayMs = 400
        let engine = engine()
        let a = engine.add(request("/a.bin"))
        engine.remove(a, deleteFile: true)
        try? await Task.sleep(for: .seconds(1.5))
        #expect(!FileManager.default.fileExists(atPath: folder.appendingPathComponent("a.bin").path))
        #expect(!FileManager.default.fileExists(atPath: folder.appendingPathComponent("a.bin.komizopart").path))
    }

    @Test func retryingAFailedDownloadNeverTouchesAnotherDownloadsPart() async throws {
        let engine = engine()
        let failed = engine.add(request("/nope", name: "same.bin"))
        #expect(await eventually { if case .failed = engine.download(failed)?.state { true } else { false } })
        engine.speedLimit = SpeedLimiter.minimum
        let working = engine.add(request("/a.bin", name: "same.bin"))
        #expect(engine.download(working)?.name == "same.bin")
        #expect(await eventually { (engine.progress(for: working)?.bytes ?? 0) > 0 })
        server["/nope"] = TestServer.Resource(data: blob)
        engine.retry(failed)
        engine.speedLimit = nil
        #expect(await eventually { engine.downloads.allSatisfy { $0.state == .finished } })
        let w = try #require(engine.download(working))
        #expect(w.finalPath?.hasSuffix("/same.bin") == true)
        #expect(try Data(contentsOf: URL(fileURLWithPath: w.finalPath!)) == blob)
        #expect(engine.download(failed)?.finalPath?.hasSuffix("/same 2.bin") == true)
    }

    @Test func aFolderBookmarkIsResolvedBeforeAnythingIsWritten() async throws {
        let real = folder.appendingPathComponent("chosen", isDirectory: true)
        try FileManager.default.createDirectory(at: real, withIntermediateDirectories: true)
        var download = request("/a.bin")
        download.folder = URL(fileURLWithPath: "/nonexistent/stale/path")
        download.folderBookmark = try real.bookmarkData(options: .withSecurityScope, includingResourceValuesForKeys: nil, relativeTo: nil)
        let engine = engine()
        let id = engine.add(download)
        #expect(engine.download(id)?.folder.standardizedFileURL == real.standardizedFileURL)
        #expect(await eventually { engine.download(id)?.state == .finished })
        #expect(FileManager.default.fileExists(atPath: real.appendingPathComponent("a.bin").path))
    }

    @Test func removeIfDoneLeavesActiveAndPausedDownloadsAlone() async throws {
        let engine = engine()
        engine.speedLimit = SpeedLimiter.minimum
        let a = engine.add(request("/a.bin"))
        engine.removeIfDone(a)
        #expect(engine.download(a) != nil)
        engine.pause(a)
        #expect(await eventually { engine.download(a)?.state == .paused })
        engine.removeIfDone(a)
        #expect(engine.download(a) != nil)
        engine.speedLimit = nil
        engine.resume(a)
        #expect(await eventually { engine.download(a)?.state == .finished })
        engine.removeIfDone(a)
        #expect(engine.download(a) == nil)
    }

    @Test(.enabled(if: avAvailable, "needs a media session")) func dashDownloadsJoinVideoAndAudioIntoOneFile() async throws {
        let fixtures = folder.appendingPathComponent("fixtures", isDirectory: true)
        try FileManager.default.createDirectory(at: fixtures, withIntermediateDirectories: true)
        try Fixtures.videoOnly(at: fixtures.appendingPathComponent("v.mp4"))
        try Fixtures.audioOnly(at: fixtures.appendingPathComponent("a.mp4"))
        server["/v.mp4"] = .init(data: try Data(contentsOf: fixtures.appendingPathComponent("v.mp4")), contentType: "video/mp4")
        server["/a.mp4"] = .init(data: try Data(contentsOf: fixtures.appendingPathComponent("a.mp4")), contentType: "audio/mp4")
        let engine = engine()
        var request = request("/v.mp4", name: "Joined.mp4")
        request.kind = .dash
        request.audioURL = server.url("/a.mp4")
        let id = engine.add(request)
        #expect(await eventually { engine.download(id)?.state == .finished || { if case .failed = engine.download(id)?.state { true } else { false } }() })
        let done = try #require(engine.download(id))
        #expect(done.state == .finished, "\(done.state)")
        #expect(done.finalPath?.hasSuffix("/Joined.mp4") == true)
        let info = try #require(await MediaInfo.inspect(URL(fileURLWithPath: done.finalPath ?? "/nowhere")))
        #expect(info.hasVideo && info.hasAudio)
        #expect(done.mediaNote == nil)
        // The two part files are gone; only the joined file remains.
        let leftovers = try FileManager.default.contentsOfDirectory(atPath: folder.path).filter { $0.contains("komizopart") }
        #expect(leftovers.isEmpty, "\(leftovers)")
    }

    @Test(.enabled(if: avAvailable, "needs a media session")) func aDashPairWhoseFirstTrackAlreadyHasSoundIsKeptAsIs() async throws {
        let fixtures = folder.appendingPathComponent("fixtures3", isDirectory: true)
        try FileManager.default.createDirectory(at: fixtures, withIntermediateDirectories: true)
        try Fixtures.videoOnly(at: fixtures.appendingPathComponent("v.mp4"))
        try Fixtures.audioOnly(at: fixtures.appendingPathComponent("a.mp4"))
        _ = try await Muxer.join(video: [fixtures.appendingPathComponent("v.mp4")], audio: [fixtures.appendingPathComponent("a.mp4")], into: fixtures.appendingPathComponent("both.mp4"))
        server["/both.mp4"] = .init(data: try Data(contentsOf: fixtures.appendingPathComponent("both.mp4")), contentType: "video/mp4")
        server["/a.mp4"] = .init(data: try Data(contentsOf: fixtures.appendingPathComponent("a.mp4")), contentType: "audio/mp4")
        let engine = engine()
        var request = request("/both.mp4", name: "Already.mp4")
        request.kind = .dash
        request.audioURL = server.url("/a.mp4")
        let id = engine.add(request)
        #expect(await eventually { engine.download(id)?.state == .finished || { if case .failed = engine.download(id)?.state { true } else { false } }() })
        let done = try #require(engine.download(id))
        #expect(done.state == .finished, "\(done.state)")
        let info = try #require(await MediaInfo.inspect(URL(fileURLWithPath: done.finalPath ?? "/nowhere")))
        #expect(info.hasVideo && info.hasAudio)
        #expect(server.requests.filter { $0.path == "/a.mp4" }.isEmpty, "the audio track is not fetched when the first already has sound")
    }

    @Test(.enabled(if: avAvailable, "needs a media session")) func aDashPairWithNoSoundAnywhereFailsClearly() async throws {
        let fixtures = folder.appendingPathComponent("fixtures4", isDirectory: true)
        try FileManager.default.createDirectory(at: fixtures, withIntermediateDirectories: true)
        try Fixtures.videoOnly(at: fixtures.appendingPathComponent("v.mp4"))
        server["/v.mp4"] = .init(data: try Data(contentsOf: fixtures.appendingPathComponent("v.mp4")), contentType: "video/mp4")
        let engine = engine()
        var request = request("/v.mp4", name: "Nothing.mp4")
        request.kind = .dash
        request.audioURL = server.url("/v.mp4")
        let id = engine.add(request)
        #expect(await eventually { if case .failed = engine.download(id)?.state { true } else { false } })
        guard case .failed(let message) = engine.download(id)?.state else { return }
        #expect(message.contains("no sound"))
    }

    @Test(.enabled(if: avAvailable, "needs a media session")) func aFinishedMediaFileWithoutSoundIsNoted() async throws {
        let fixtures = folder.appendingPathComponent("fixtures2", isDirectory: true)
        try FileManager.default.createDirectory(at: fixtures, withIntermediateDirectories: true)
        try Fixtures.videoOnly(at: fixtures.appendingPathComponent("silent.mp4"))
        server["/silent.mp4"] = .init(data: try Data(contentsOf: fixtures.appendingPathComponent("silent.mp4")), contentType: "video/mp4")
        let engine = engine()
        var request = request("/silent.mp4", name: "Silent.mp4")
        request.media = true
        let id = engine.add(request)
        #expect(await eventually { engine.download(id)?.state == .finished && engine.download(id)?.mediaNote != nil })
        #expect(engine.download(id)?.mediaNote == "No sound: the site streams audio separately")
    }

    /// A stream with its sound apart, as long as `seconds`.
    private func stream(_ path: String, seconds: Int, name: String) -> Download {
        for kind in ["picture", "sound"] {
            server["/\(kind).ts"] = .init(data: StreamRunsTests.fixture(kind + ".ts"))
            server["\(path)/\(kind).m3u8"] = .init(data: Data(("#EXTM3U\n" + (0..<seconds).map { _ in "#EXT-X-DISCONTINUITY\n#EXTINF:1,\n/\(kind).ts\n" }.joined() + "#EXT-X-ENDLIST\n").utf8))
        }
        server[path + "/master.m3u8"] = .init(data: Data("#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID=\"a\",NAME=\"a\",DEFAULT=YES,URI=\"sound.m3u8\"\n#EXT-X-STREAM-INF:BANDWIDTH=1,AUDIO=\"a\"\npicture.m3u8\n".utf8))
        return Download(url: server.url(path + "/master.m3u8"), kind: .hls, name: name, folder: folder)
    }

    private var files: [String] { ((try? FileManager.default.contentsOfDirectory(atPath: folder.path)) ?? []).sorted() }

    private func expectLessons(_ lengths: [String: Double], in engine: DownloadEngine) async throws {
        #expect(await eventually { engine.downloads.allSatisfy { !$0.state.isActive } })
        #expect(engine.downloads.allSatisfy { $0.state == .finished }, "\(engine.downloads.map(\.state))")
        #expect(files == lengths.keys.sorted())
        for (name, length) in lengths {
            let info = try #require(await MediaInfo.inspect(folder.appendingPathComponent(name)))
            #expect(info.hasVideo && info.hasAudio && abs(info.duration - length) < 0.2, "\(name): \(info)")
        }
    }

    @Test(.enabled(if: avAvailable, "needs a media session")) func namesThatDifferOnlyAfterADotShareNothing() async throws {
        let engine = engine()
        engine.add(stream("/one", seconds: 1, name: "Lesson 1.5"))
        engine.add(stream("/two", seconds: 3, name: "Lesson 1.6"))
        try await expectLessons(["Lesson 1.5.mp4": 1, "Lesson 1.6.mp4": 3], in: engine)
    }

    /// Names that become part of another download's: a video's picture is saved as "… (video)".
    @Test func aNameAnotherDownloadUsesForItsPartsIsTaken() {
        let engine = DownloadEngine(downloads: [], connections: 2, concurrent: 1, folder: folder, retryDelays: [])
        engine.speedLimit = SpeedLimiter.minimum
        engine.add(request("/a.bin"))   // the others wait for it
        func add(_ name: String, _ kind: DownloadKind) -> Download {
            engine.download(engine.add(Download(url: server.url("/b.bin"), kind: kind, name: name, folder: folder)))!
        }
        #expect(add("Talk", .hls).name == "Talk")
        #expect(add("Talk (video)", .file).name == "Talk (video) 2")
        #expect(add("talk (audio)", .file).name == "talk (audio) 2")
        #expect(add("Other (video)", .file).name == "Other (video)")
        #expect(add("Other", .mpd).name == "Other 2")
        #expect(add("Clip 1.5", .dash).name == "Clip 1.5")
        #expect(add("Clip 1.6", .dash).name == "Clip 1.6")
        #expect(add("Clip.mp4", .dash).name == "Clip.mp4")
        #expect(add("Clip", .dash).name == "Clip 2")
        let parts = engine.downloads.flatMap { [$0.partPath!] + $0.trackPartPaths }
        #expect(Set(parts).count == parts.count, "\(parts)")
    }

    @Test func removingADownloadThatIsOverLeavesTheNextOfItsNameAlone() throws {
        var over = Download(url: server.url("/v.m3u8"), kind: .hls, name: "Talk", folder: folder)
        over.state = .finished
        var paused = Download(url: server.url("/v.m3u8"), kind: .hls, name: "Talk", folder: folder)
        (paused.state, paused.mediaTrack, paused.partPath) = (.paused, 0, folder.appendingPathComponent("Talk.komizopart").path)
        try paused.trackParts.video.prepare(size: nil)
        let engine = DownloadEngine(downloads: [over, paused], connections: 2, concurrent: 2, folder: folder)
        engine.remove(over.id, deleteFile: false)
        #expect(files == ["Talk (video).komizopart"])
        engine.cancel(paused.id)
        #expect(files.isEmpty)
        #expect(engine.download(paused.id)?.partPath == nil)
    }

    /// 0.5.1 cut the name at its last dot for a stream's two parts, so "Lesson 1.5" and "Lesson 1.6" shared them.
    @Test(.enabled(if: avAvailable, "needs a media session")) func aStreamLeftBy051StartsAgainWhenItsPartsMayNotBeItsOwn() async throws {
        let picture = StreamRunsTests.fixture("picture.ts"), size = Int64(picture.count)
        func left(_ download: Download) throws -> Download {
            var download = download
            let own = PartFile(folder: folder, name: download.name), video = PartFile(folder: folder, name: (download.name as NSString).deletingPathExtension + " (video)")
            for part in [own, video] { try part.prepare(size: nil) }
            try video.write(picture + picture, at: 0)
            (download.state, download.partPath, download.mediaTrack, download.mediaDone, download.mediaTotal, download.mediaOffset) = (.paused, own.url.path, 0, 1, 2, size)
            download.segments = [Segment(start: 0, end: Int64.max - 1, written: size)]
            return download
        }
        // "Lesson 1" has the same parts by right, and they may hold another's picture too.
        let engine = DownloadEngine(downloads: [try left(stream("/one", seconds: 1, name: "Lesson 1.5")), try left(stream("/two", seconds: 3, name: "Lesson 1.6")),
                                                try left(stream("/three", seconds: 2, name: "Lesson 1")), try left(stream("/four", seconds: 2, name: "Talk"))],
                                    connections: 2, concurrent: 4, folder: folder, retryDelays: [0.05])
        #expect(files == ["Lesson 1.5.komizopart", "Lesson 1.6.komizopart", "Lesson 1.komizopart", "Talk (video).komizopart", "Talk.komizopart"])
        #expect(engine.downloads.map(\.mediaDone) == [nil, nil, nil, 1])
        #expect(engine.downloads.map(\.bytesReceived) == [0, 0, 0, size])
        engine.resumeAll()
        try await expectLessons(["Lesson 1.5.mp4": 1, "Lesson 1.6.mp4": 3, "Lesson 1.mp4": 2, "Talk.mp4": 2], in: engine)
    }

    @Test func aVideoAndSoundPairLeftBy051LeavesNoPartBehind() throws {
        var download = Download(url: server.url("/v.mp4"), kind: .dash, name: "Clip 1.5", folder: folder)
        let own = PartFile(folder: folder, name: download.name), video = PartFile(folder: folder, name: "Clip 1 (video).mp4")
        for part in [own, video] { try part.prepare(size: 9) }
        (download.state, download.partPath, download.mediaTotal) = (.paused, own.url.path, 2)
        let engine = DownloadEngine(downloads: [download], connections: 2, concurrent: 2, folder: folder)
        #expect(files == ["Clip 1.5.komizopart"])
        engine.cancel(download.id)
        #expect(files.isEmpty)
    }

    @Test func changesAreReported() async throws {
        let engine = engine()
        let counter = Flag()
        engine.onChange = { counter.set() }
        _ = engine.add(request("/a.bin"))
        #expect(counter.isSet)
    }

    @Test func combinedProgressSumsActiveDownloads() async throws {
        let engine = engine()
        engine.speedLimit = SpeedLimiter.minimum
        _ = engine.add(request("/a.bin"))
        _ = engine.add(request("/b.bin"))
        #expect(await eventually { engine.combined.fraction ?? 0 > 0 })
        let combined = engine.combined
        #expect(try #require(combined.fraction) < 1)
        #expect(combined.bytesPerSecond >= 0)
    }
}
