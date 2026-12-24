import AVFoundation
import Foundation
import Testing
@testable import KomizoCore

/// A playlist with `EXT-X-DISCONTINUITY` is several clips, each with a clock of its own (TED's intro and the talk). The
/// saved file plays them all, one after the other; it once ended as much too early as the first clip was long.
/// The fixtures are the first and the second second of one clip (25 frames each), in one clock.
@Suite(.enabled(if: avAvailable, "needs a media session"))
struct StreamRunsTests {
    let server: TestServer
    let folder: URL

    init() throws {
        server = try TestServer()
        folder = FileManager.default.temporaryDirectory.appendingPathComponent("komizo-runs-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        for name in ["both0.ts", "both1.ts", "picture.ts", "sound.ts", "hevc.ts", "init.mp4", "both0.m4s", "both1.m4s"] { server["/" + name] = .init(data: Self.fixture(name)) }
    }

    static func fixture(_ name: String) -> Data {
        try! Data(contentsOf: URL(fileURLWithPath: #filePath).deletingLastPathComponent().appendingPathComponent("Fixtures/" + name))
    }

    /// Segments of a second each; "|" is a discontinuity, "init…" an init segment.
    func playlist(_ path: String, _ segments: String...) {
        let lines = segments.map { $0 == "|" ? "#EXT-X-DISCONTINUITY\n" : $0.hasPrefix("init") ? "#EXT-X-MAP:URI=\"\($0)\"\n" : "#EXTINF:1,\n\($0)\n" }
        server[path] = .init(data: Data(("#EXTM3U\n" + lines.joined() + "#EXT-X-ENDLIST\n").utf8))
    }

    func master() {
        server["/master.m3u8"] = .init(data: Data("#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID=\"a\",NAME=\"a\",DEFAULT=YES,URI=\"a.m3u8\"\n#EXT-X-STREAM-INF:BANDWIDTH=1,AUDIO=\"a\"\nv.m3u8\n".utf8))
    }

    func run(_ path: String, _ change: (inout Download) throws -> Void = { _ in }) async throws -> Download {
        var download = Download(url: server.url(path), kind: .hls, name: "Talk", folder: folder)
        try change(&download)
        return await StreamTask(download: download, session: .shared, retryDelays: [0.01]) { _ in }.run()
    }

    func save(_ path: String, _ change: (inout Download) throws -> Void = { _ in }) async throws -> URL {
        let result = try await run(path, change)
        #expect(result.state == .finished)
        let file = URL(fileURLWithPath: try #require(result.finalPath))
        #expect(try FileManager.default.contentsOfDirectory(atPath: folder.path) == [file.lastPathComponent], "nothing is left beside it")
        return file
    }

    /// Where each clip begins in a track of the saved file, its end, and how many frames can be read from it.
    func read(_ file: URL, _ type: AVMediaType) async throws -> (starts: [Double], end: Double, samples: Int) {
        let asset = AVURLAsset(url: file)
        let track = try #require(try await asset.loadTracks(withMediaType: type).first)
        let (segments, range) = try await track.load(.segments, .timeRange)
        let reader = try AVAssetReader(asset: asset), output = AVAssetReaderTrackOutput(track: track, outputSettings: type == .video ? [kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA] : nil)
        reader.add(output)
        reader.startReading()
        var samples = 0
        while let buffer = output.copyNextSampleBuffer() { samples += CMSampleBufferGetNumSamples(buffer) }
        return (segments.filter { !$0.isEmpty }.map { $0.timeMapping.target.start.seconds }, range.end.seconds, samples)
    }

    @Test func everyClipIsSavedWithItsPictureAndSoundTogether() async throws {
        playlist("/v.m3u8", "picture.ts", "|", "picture.ts", "|", "picture.ts", "|", "picture.ts")
        playlist("/a.m3u8", "sound.ts", "|", "sound.ts", "|", "sound.ts", "|", "sound.ts")
        master()
        let file = try await save("/master.m3u8")
        let picture = try await read(file, .video), sound = try await read(file, .audio)
        #expect(abs(picture.end - 4) < 0.1)
        #expect(picture.samples == 100)
        // The sound of a clip is a little shorter than its picture; the next must still begin with its own.
        #expect(sound.starts.count == 4)
        #expect(zip(picture.starts, sound.starts).allSatisfy { abs($0 - $1) < 0.03 }, "\(picture.starts) \(sound.starts)")
    }

    @Test func aStreamWithItsSoundInsideIsSavedWholeToo() async throws {
        playlist("/v.m3u8", "both0.ts", "both1.ts", "|", "both0.ts")
        let file = try await save("/v.m3u8")
        #expect(file.lastPathComponent == "Talk.mp4")
        let picture = try await read(file, .video), sound = try await read(file, .audio)
        #expect(abs(picture.end - 3) < 0.1)
        #expect((75...77).contains(picture.samples), "the sound of each clip begins first, and the reader fills that moment with a frame")
        #expect(sound.starts.count == 2 && sound.end > 2.8)
    }

    @Test func clipsWithAnInitSegmentOfTheirOwnAreSavedWhole() async throws {
        // A whole MP4 as the init segment and nothing after it is the simplest clip there is.
        for (name, width) in [("one.mp4", 64), ("two.mp4", 96)] {
            let file = folder.appendingPathComponent(name)
            try Fixtures.videoOnly(at: file, width: width)
            server["/" + name] = .init(data: try Data(contentsOf: file))
            try FileManager.default.removeItem(at: file)
        }
        server["/free.m4s"] = .init(data: Data([0, 0, 0, 8]) + Data("free".utf8))
        server["/v.m3u8"] = .init(data: Data("#EXTM3U\n#EXT-X-MAP:URI=\"one.mp4\"\n#EXTINF:1,\nfree.m4s\n#EXT-X-DISCONTINUITY\n#EXT-X-MAP:URI=\"two.mp4\"\n#EXTINF:1,\nfree.m4s\n#EXT-X-ENDLIST\n".utf8))
        let picture = try await read(try await save("/v.m3u8"), .video)
        #expect(picture.samples == 20 && abs(picture.end - 2) < 0.15)
    }

    @Test func aClockThatGoesOnThroughADiscontinuityIsLeftAsItIs() async throws {
        playlist("/v.m3u8", "both0.ts", "|", "both1.ts")
        let file = try await save("/v.m3u8")
        #expect(file.lastPathComponent == "Talk.ts")
        #expect(try Data(contentsOf: file) == Self.fixture("both0.ts") + Self.fixture("both1.ts"))
    }

    @Test func theClockOfFragmentsThatGoesOnIsLeftAsItIsToo() async throws {
        let whole = Self.fixture("init.mp4") + Self.fixture("both0.m4s") + Self.fixture("both1.m4s")
        // A mark where there is no break, and a site that signs the address of its one init segment anew for each piece.
        playlist("/v.m3u8", "init.mp4", "both0.m4s", "|", "both1.m4s")
        playlist("/w.m3u8", "init.mp4?1", "both0.m4s", "init.mp4?2", "both1.m4s")
        for path in ["/v.m3u8", "/w.m3u8"] {
            let file = try await save(path)
            #expect(try Data(contentsOf: file) == whole, "\(path)")
            try FileManager.default.removeItem(at: file)
        }
        let done = Self.fixture("init.mp4") + Self.fixture("both0.m4s")
        let file = try await save("/w.m3u8") {
            let part = PartFile(folder: folder, name: "Talk")
            try part.prepare(size: nil)
            try part.write(done, at: 0)
            ($0.mediaDone, $0.mediaTotal, $0.mediaOffset) = (1, 2, Int64(done.count))
        }
        #expect(try Data(contentsOf: file) == whole, "carried on after a pause")
        #expect(server.requests.filter { $0.path == "/both0.m4s" }.count == 2)
    }

    @Test func fragmentsWhoseClockStartsAnewAreClipsAlsoWithOneInitSegment() async throws {
        playlist("/v.m3u8", "init.mp4", "both0.m4s", "both1.m4s", "|", "both0.m4s", "|", "both1.m4s")
        let file = try await save("/v.m3u8")
        let picture = try await read(file, .video), sound = try await read(file, .audio)
        #expect(picture.starts.count == 2, "the last goes on where the third ended")
        #expect(abs(picture.end - 4) < 0.2 && (100...102).contains(picture.samples), "\(picture)")
        #expect(sound.end > 3.8)
    }

    @Test func aPictureThisMacCannotReadIsNotLeftOut() async throws {
        // macOS sees only the sound of HEVC in a transport stream.
        for (first, second) in [("hevc.ts", "hevc.ts"), ("hevc.ts", "both0.ts"), ("both0.ts", "hevc.ts")] {
            playlist("/v.m3u8", first, "|", second)
            let file = try await save("/v.m3u8")
            #expect(file.lastPathComponent == "Talk.ts")
            #expect(try Data(contentsOf: file) == Self.fixture(first) + Self.fixture(second))
            try FileManager.default.removeItem(at: file)
        }
        // Not so a clip that is silent, or has no picture to show.
        playlist("/v.m3u8", "picture.ts", "|", "both0.ts", "|", "sound.ts")
        let file = try await save("/v.m3u8")
        #expect(file.lastPathComponent == "Talk.mp4")
        #expect(try await read(file, .video).starts.count == 2)
    }

    @Test func aSoundThatCannotBeReadIsNoFinishedDownload() async throws {
        server["/gone.ts"] = .init(data: Data(String(repeating: "<html>gone</html>", count: 200).utf8))
        playlist("/v.m3u8", "picture.ts", "|", "picture.ts")
        playlist("/a.m3u8", "gone.ts", "|", "sound.ts")
        master()
        let result = try await run("/master.m3u8")
        #expect(result.state == .failed("The audio part could not be read. The video and audio parts were kept."))
        #expect(try FileManager.default.contentsOfDirectory(atPath: folder.path).sorted() == ["Talk (audio).ts", "Talk (video).ts"])
    }

    @Test func clipsLeftByAnAppThatEndedAreCleared() async throws {
        playlist("/v.m3u8", "both0.ts", "|", "both0.ts")
        for name in ["Talk (clips)", "Talk (clips).komizopart"] {
            try FileManager.default.createDirectory(at: folder.appendingPathComponent(name), withIntermediateDirectories: false)
            try Data([1]).write(to: folder.appendingPathComponent(name + "/0-7.ts"))
        }
        #expect(try await run("/v.m3u8").state == .finished)
        #expect(try FileManager.default.contentsOfDirectory(atPath: folder.path).sorted() == ["Talk (clips)", "Talk.mp4"], "a folder of the user's own stays")
        #expect(Download(url: server.url("/v.m3u8"), kind: .hls, name: "Talk", folder: folder).trackPartPaths.contains(folder.appendingPathComponent("Talk (clips).komizopart").path), "and so do those of a cancelled download")
    }

    @Test func anUnfinishedStreamCarriesOn() async throws {
        playlist("/v.m3u8", "picture.ts", "|", "picture.ts", "picture.ts")
        playlist("/a.m3u8", "sound.ts", "|", "sound.ts", "sound.ts")
        master()
        let picture = Self.fixture("picture.ts"), size = Int64(picture.count)
        func unfinished(_ download: inout Download) throws {
            try download.trackParts.video.prepare(size: nil)
            try download.trackParts.video.write(picture + picture, at: 0)
            (download.mediaTrack, download.mediaDone, download.mediaTotal, download.mediaOffset) = (0, 2, 6, size * 2)
        }
        // From this version: what is there stays.
        let kept = try await save("/master.m3u8") { try unfinished(&$0); $0.mediaRuns = [0: [size]] }
        #expect(server.requests.filter { $0.path == "/picture.ts" }.count == 1)
        #expect(try await read(kept, .video).starts.count == 2)
        try FileManager.default.removeItem(at: kept)
        // From 0.5.1, which did not note where the second clip begins, in the picture and then in the sound.
        #expect(try await read(try await save("/master.m3u8") { try unfinished(&$0) }, .video).starts.count == 2)
        try FileManager.default.removeItem(at: folder.appendingPathComponent("Talk.mp4"))
        let sound = try await save("/master.m3u8") {
            try unfinished(&$0)
            try $0.trackParts.video.write(picture, at: size * 2)
            ($0.mediaTrack, $0.mediaDone, $0.mediaOffset) = (1, 3, 0)
        }
        #expect(try await read(sound, .video).starts.count == 2)
    }

    /// Any site may say anything in its numbers.
    @Test(arguments: ["sum", "samples", "size"]) func aFragmentWhoseNumbersCannotBeTrueIsSurvived(_ which: String) async throws {
        let all = Boxes.be32(.max)
        let tfhd = Boxes.box("tfhd", Boxes.be32(8) + Boxes.be32(1) + all), tfdt = Boxes.box("tfdt", Boxes.be32(0) + Boxes.be32(0))
        let odd = switch which {
        case "sum": Boxes.box("moof", Boxes.box("traf", tfhd + tfdt + Boxes.box("trun", Boxes.be32(0) + all) + Boxes.box("trun", Boxes.be32(0) + all)))
        case "samples": Boxes.box("moof", Boxes.box("traf", tfhd + tfdt + Boxes.box("trun", Boxes.be32(0) + all) + Boxes.box("trun", Boxes.be32(0x100) + Boxes.be32(9) + all + all)))
        default: Boxes.box("moof", Boxes.box("free", Data()) + Boxes.be32(1) + Data("traf".utf8) + Boxes.be32(0x7FFF_FFFF) + all)
        }
        server["/odd.m4s"] = .init(data: odd)
        playlist("/v.m3u8", "init.mp4", "both0.m4s", "|", "odd.m4s")
        let result = try await run("/v.m3u8")
        #expect(!result.state.isActive)
    }

    @Test func aPieceWithNothingInItIsNoClip() async throws {
        server["/nothing.m4s"] = .init(data: Data())
        server["/nothing.ts"] = .init(data: Data())
        playlist("/v.m3u8", "init.mp4", "both0.m4s", "|", "nothing.m4s", "|", "both1.m4s")
        playlist("/w.m3u8", "nothing.ts", "|", "both0.ts", "|", "nothing.ts", "|", "both1.ts", "|", "nothing.ts")
        for (path, whole) in [("/v.m3u8", ["init.mp4", "both0.m4s", "both1.m4s"]), ("/w.m3u8", ["both0.ts", "both1.ts"])] {
            let file = try await save(path)
            #expect(try Data(contentsOf: file) == whole.map(Self.fixture).reduce(Data(), +), "\(path)")
            try FileManager.default.removeItem(at: file)
        }
        // Nor is an init segment by itself.
        playlist("/v.m3u8", "init.mp4", "nothing.m4s", "|", "both0.m4s", "|", "both0.m4s")
        #expect(try await read(try await save("/v.m3u8"), .video).starts.count == 2)
    }

    @Test(.timeLimit(.minutes(2)), arguments: [false, true]) func takingTheClipsApartStopsWhenAsked(_ cancel: Bool) async throws {
        let small = (0..<4096).reduce(into: Data()) { data, _ in data += Boxes.box("free", Data()) }
        server["/small.m4s"] = .init(data: (0..<1024).reduce(into: Data()) { data, _ in data += small })
        playlist("/v.m3u8", "init.mp4", "both0.m4s", "|", "small.m4s")
        playlist("/a.m3u8", "sound.ts", "|", "sound.ts")
        master()
        let task = StreamTask(download: Download(url: server.url("/master.m3u8"), kind: .hls, name: "Talk", folder: folder), session: .shared, retryDelays: [0.01]) { _ in }
        async let result = task.run()
        while !(try FileManager.default.contentsOfDirectory(atPath: folder.path).contains("Talk (clips).komizopart")) { try await Task.sleep(for: .milliseconds(5)) }
        let asked = ContinuousClock.now
        if cancel { await task.cancel() } else { await task.pause() }
        #expect(await result.state == (cancel ? .cancelled : .paused))
        #expect(asked.duration(to: .now) < .seconds(5))
        #expect(try FileManager.default.contentsOfDirectory(atPath: folder.path).sorted() == (cancel ? [] : ["Talk (audio).komizopart", "Talk (video).komizopart"]), "a resume goes on from the parts")
    }
}
