import Foundation
import Testing
@testable import KomizoCore

/// Builds MP4 boxes by hand, for the shapes a real fixture cannot easily take.
enum Boxes {
    static func box(_ type: String, _ body: Data) -> Data {
        var data = Data()
        data.append(be32(UInt32(8 + body.count)))
        data.append(Data(type.utf8))
        data.append(body)
        return data
    }
    static func be32(_ v: UInt32) -> Data { Data([UInt8(v >> 24 & 255), UInt8(v >> 16 & 255), UInt8(v >> 8 & 255), UInt8(v & 255)]) }
    static func be16(_ v: UInt16) -> Data { Data([UInt8(v >> 8), UInt8(v & 255)]) }

    /// mvhd version 0: flags, two times, timescale, duration, then padding up to its usual size.
    static func mvhd(timescale: UInt32, duration: UInt32) -> Data {
        box("mvhd", Data([0, 0, 0, 0]) + be32(0) + be32(0) + be32(timescale) + be32(duration) + Data(count: 80))
    }
    /// `matrix` is tkhd's a, b, c and d, in whole numbers.
    static func trak(_ handler: String, width: UInt16 = 0, height: UInt16 = 0, codec: String? = nil, matrix m: [Int32] = [1, 0, 0, 1]) -> Data {
        let n = m.map { be32(UInt32(bitPattern: $0 << 16)) }
        let turned = n[0] + n[1] + be32(0) + n[2] + n[3] + Data(count: 12) + be32(1 << 30)
        let tkhd = box("tkhd", Data([0, 0, 0, 0]) + Data(count: 36) + turned + be32(UInt32(width) << 16) + be32(UInt32(height) << 16))
        let hdlr = box("hdlr", Data([0, 0, 0, 0]) + be32(0) + Data(handler.utf8) + Data(count: 12))
        let stsd = codec.map { box("minf", box("stbl", box("stsd", Data(count: 4) + be32(1) + box($0, Data(count: 78))))) } ?? Data()
        return box("trak", tkhd + box("mdia", hdlr + stsd))
    }
    static func sidx(timescale: UInt32, durations: [UInt32]) -> Data {
        var body = Data([0, 0, 0, 0]) + be32(1) + be32(timescale) + be32(0) + be32(0) + be16(0) + be16(UInt16(durations.count))
        for d in durations { body += be32(1000) + be32(d) + be32(0x9000_0000) }
        return box("sidx", body)
    }
}

struct MP4ProbeTests {
    @Test func aVideoOnlyAndAnAudioOnlyFileAreToldApart() throws {
        let video = Boxes.box("ftyp", Data("isom".utf8)) + Boxes.box("moov", Boxes.mvhd(timescale: 1000, duration: 6000) + Boxes.trak("vide", width: 720, height: 1280))
        let audio = Boxes.box("moov", Boxes.mvhd(timescale: 44100, duration: 264_600) + Boxes.trak("soun"))
        let v = try #require(MP4Probe.read(video))
        #expect(v.duration == 6 && v.hasVideo && !v.hasAudio && v.width == 720 && v.height == 1280)
        let a = try #require(MP4Probe.read(audio))
        #expect(a.duration == 6 && !a.hasVideo && a.hasAudio)
    }

    /// The extension compares the shape with the one on screen, where a phone's video stands upright.
    @Test func aVideoTurnedAQuarterIsAsWideAsItShows() throws {
        for (matrix, width) in [([1, 0, 0, 1], 1920), ([-1, 0, 0, -1], 1920), ([0, 1, -1, 0], 1080), ([0, -1, 1, 0], 1080)] as [([Int32], Int)] {
            let file = Boxes.box("moov", Boxes.mvhd(timescale: 1000, duration: 6000) + Boxes.trak("vide", width: 1920, height: 1080, matrix: matrix))
            let probe = try #require(MP4Probe.read(file))
            #expect(probe.width == width && probe.height == 3000 - width, "\(matrix)")
        }
    }

    /// So the extension can tell an AV1 or VP9 file, which not every Mac plays, from an H.264 one.
    @Test func thePictureCodecIsReadAndTheSoundCodecIsNot() throws {
        for codec in ["avc1", "av01", "vp09", "hvc1"] {
            let file = Boxes.box("moov", Boxes.mvhd(timescale: 1000, duration: 6000) + Boxes.trak("soun", codec: "mp4a") + Boxes.trak("vide", width: 720, height: 1280, codec: codec))
            #expect(try #require(MP4Probe.read(file)).codec == codec)
        }
        let sound = Boxes.box("moov", Boxes.mvhd(timescale: 1000, duration: 6000) + Boxes.trak("soun", codec: "mp4a"))
        #expect(try #require(MP4Probe.read(sound)).codec == nil)
        // A sample description cut short or empty says nothing; it must not crash.
        let empty = Boxes.box("moov", Boxes.box("trak", Boxes.box("mdia", Boxes.box("hdlr", Data(count: 8) + Data("vide".utf8)) + Boxes.box("minf", Boxes.box("stbl", Boxes.box("stsd", Data(count: 3)))))))
        #expect(try #require(MP4Probe.read(empty)).codec == nil)
    }

    /// Instagram's and Facebook's tracks: fragmented, mvhd says 0, the length is in the sidx after the moov.
    @Test func aFragmentedFileIsTimedByItsSegmentIndex() throws {
        let file = Boxes.box("moov", Boxes.mvhd(timescale: 1000, duration: 0) + Boxes.trak("vide", width: 640, height: 360))
            + Boxes.sidx(timescale: 15360, durations: [76800, 76800, 30720]) + Boxes.box("moof", Data(count: 16))
        #expect(try #require(MP4Probe.read(file)).duration == 12)
    }

    /// A long video's moov runs past the head Komizo reads: a track past the cut must not read as missing.
    @Test func aCutShortMoovIsNotReadAsSilent() {
        let moov = Boxes.box("moov", Boxes.mvhd(timescale: 1000, duration: 9000) + Boxes.trak("vide") + Boxes.box("free", Data(count: 4000)) + Boxes.trak("soun"))
        let head = moov.prefix(600)
        #expect(MP4Probe.read(head) == nil)
        #expect(MP4Probe.requiredLength(head) == moov.count)
        #expect(MP4Probe.read(moov)?.hasAudio == true)
    }

    @Test func notAnMP4() {
        #expect(MP4Probe.read(Data("<html>".utf8)) == nil)
        #expect(MP4Probe.requiredLength(Data()) == nil)
    }

    /// Any site may say anything in its numbers.
    @Test func numbersThatCannotBeTrueAreSurvived() {
        let huge = { (type: String) in Boxes.be32(1) + Data(type.utf8) + Boxes.be32(0x7FFF_FFFF) + Boxes.be32(.max) }
        #expect(MP4Probe.read(Boxes.box("ftyp", Data()) + huge("moov")) == nil)
        #expect(MP4Probe.requiredLength(Boxes.box("ftyp", Data()) + huge("moov")) ?? 0 > MediaInspector.maxHead)
        #expect(MP4Probe.read(Boxes.box("moov", Boxes.mvhd(timescale: 1000, duration: 6000) + huge("trak")))?.duration == 6)
    }

    @Test(arguments: ["mvhd", "sidx", "mehd"]) func aBoxWithNothingInItAtTheVeryEndIsSurvived(_ type: String) {
        let empty = Boxes.box(type, Data())
        let file = switch type {
        case "mvhd": Boxes.box("moov", empty)
        case "sidx": Boxes.box("moov", Boxes.mvhd(timescale: 1000, duration: 0)) + empty
        default: Boxes.box("moov", Boxes.mvhd(timescale: 1000, duration: 0) + Boxes.box("mvex", empty))
        }
        #expect(MP4Probe.read(file)?.duration == nil)
    }

    @Test func aLengthWithNoTimescaleIsNoLength() {
        let mehd = Boxes.box("mvex", Boxes.box("mehd", Boxes.be32(0) + Boxes.be32(5)))
        #expect(MP4Probe.read(Boxes.box("moov", Boxes.mvhd(timescale: 0, duration: 0) + mehd))?.duration == nil)
    }

    @Test(.timeLimit(.minutes(1))) func manySmallBoxesAreReadOnce() {
        let many = (0..<20_000).reduce(into: Data()) { data, _ in data += Boxes.box("mvex", Boxes.box("mehd", Data(count: 8))) }
        let started = ContinuousClock.now
        #expect(MP4Probe.read(Boxes.box("moov", Boxes.mvhd(timescale: 1000, duration: 0) + many)) != nil)
        #expect(started.duration(to: .now) < .seconds(10))
    }
}

struct MediaInspectorTests {
    let server: TestServer
    init() throws { server = try TestServer() }
    var fetcher: MediaFetcher { MediaFetcher(context: RequestContext(), session: .shared, retryDelays: []) }

    @Test func aFileIsReadFromItsHeadOnly() async throws {
        let file = Boxes.box("moov", Boxes.mvhd(timescale: 1000, duration: 6000) + Boxes.trak("vide", width: 720, height: 1280)) + Boxes.box("mdat", TestServer.blob(2_000_000))
        server["/v.mp4"] = .init(data: file, contentType: "video/mp4")
        let found = await MediaInspector.inspect(server.url("/v.mp4"), kind: "file", fetcher: fetcher)
        #expect(found.duration == 6 && found.video == true && found.audio == false && found.width == 720)
        #expect(server.rangesRequested == ["bytes=0-\(MP4Probe.headLength - 1)"])
    }

    @Test func aServerThatIgnoresRangesIsNotReadToTheEnd() async throws {
        server.supportsRanges = false
        server.chunkDelayMs = 20
        let file = Boxes.box("moov", Boxes.mvhd(timescale: 1000, duration: 6000) + Boxes.trak("soun")) + Boxes.box("mdat", TestServer.blob(32_000_000))
        server["/a.mp4"] = .init(data: file)
        let started = Date()
        let found = await MediaInspector.inspect(server.url("/a.mp4"), kind: "file", fetcher: fetcher)
        #expect(found.audio == true)
        // 32 MB at 64 KiB per 20 ms would take ten seconds; stopping after the head takes a fraction of one.
        #expect(Date().timeIntervalSince(started) < 3)
    }

    /// Dailymotion's player spends a one-time playlist link; the same link refuses anyone after it.
    @Test func aLinkKomizoCannotFetchIsSaidToBe() async throws {
        server["/once.m3u8"] = .init(data: Data("used".utf8), status: 403)
        server["/gone.mp4"] = .init(data: Data(), status: 410)
        let stream = await MediaInspector.inspect(server.url("/once.m3u8"), kind: "hls", fetcher: fetcher)
        #expect(stream.error?.contains("403") == true && stream.duration == nil)
        let file = await MediaInspector.inspect(server.url("/gone.mp4"), kind: "file", fetcher: fetcher)
        #expect(file.error?.contains("410") == true)
    }

    @Test func aStreamIsTimedByItsSegmentsAndALiveOneIsSaidToBe() async throws {
        server["/vod.m3u8"] = .init(data: Data("#EXTM3U\n#EXTINF:4,\na.ts\n#EXTINF:2.5,\nb.ts\n#EXT-X-ENDLIST\n".utf8))
        server["/live.m3u8"] = .init(data: Data("#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:900\n#EXTINF:4,\nx.ts\n".utf8))
        let vod = await MediaInspector.inspect(server.url("/vod.m3u8"), kind: "hls", fetcher: fetcher)
        #expect(vod.duration == 6.5 && vod.live == nil)
        let live = await MediaInspector.inspect(server.url("/live.m3u8"), kind: "hls", fetcher: fetcher)
        #expect(live.live == true && live.duration == nil)
    }

    /// The popup prints the size of what a grab saves, so it is the chosen variant's, not the player's.
    @Test func aStreamSaysTheSizeCodecAndSoundOfWhatWouldBeSaved() async throws {
        let media = Data("#EXTM3U\n#EXTINF:4,\na.ts\n#EXT-X-ENDLIST\n".utf8)
        server["/hi.m3u8"] = .init(data: media)
        server["/master.m3u8"] = .init(data: Data("""
        #EXTM3U
        #EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360,CODECS="avc1.4d401e,mp4a.40.2"
        lo.m3u8
        #EXT-X-STREAM-INF:BANDWIDTH=4000000,RESOLUTION=1920x1080,CODECS="avc1.640028,mp4a.40.2"
        hi.m3u8
        """.utf8))
        let hls = await MediaInspector.inspect(server.url("/master.m3u8"), kind: "hls", fetcher: fetcher)
        #expect(hls.width == 1920 && hls.height == 1080 && hls.codec == "avc1.640028" && hls.audio == true)
        server["/m.mpd"] = .init(data: Data("""
        <MPD type="static" mediaPresentationDuration="PT8S"><Period><AdaptationSet mimeType="video/mp4">
        <Representation id="v" codecs="av01.0.08M.08" width="1080" height="1920" bandwidth="900000"><BaseURL>v.mp4</BaseURL></Representation>
        </AdaptationSet></Period></MPD>
        """.utf8))
        let dash = await MediaInspector.inspect(server.url("/m.mpd"), kind: "mpd", fetcher: fetcher)
        #expect(dash.width == 1080 && dash.height == 1920 && dash.codec == "av01.0.08m.08")
    }

    @Test func aLivePlaylistIsRefusedInPlainWordsAndAVODOneIsNot() async throws {
        server["/live.m3u8"] = .init(data: Data("#EXTM3U\n#EXTINF:4,\nx.ts\n".utf8))
        server["/vod.m3u8"] = .init(data: Data("#EXTM3U\n#EXT-X-PLAYLIST-TYPE:VOD\n#EXTINF:4,\nx.ts\n".utf8))
        await #expect(throws: StreamSource.liveStream) { try await StreamSource.plan(.hls, url: server.url("/live.m3u8"), fetcher: fetcher) }
        #expect(try await StreamSource.plan(.hls, url: server.url("/vod.m3u8"), fetcher: fetcher).video.segments.count == 1)
    }
}
