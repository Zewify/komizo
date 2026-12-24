import Foundation

/// A stream of several clips (`EXT-X-DISCONTINUITY`), saved one after the other in one file, taken apart again.
enum StreamRuns {
    /// One file per clip, or `file` alone when its clock goes on through every break. `async`, so that the task it works
    /// for can still be told to stop.
    static func split(_ file: URL, of track: StreamTrack, at breaks: [Int64], into folder: URL, named name: String) async throws -> [URL] {
        let handle = try FileHandle(forReadingFrom: file)
        defer { try? handle.close() }
        // Two breaks with nothing between them are one, and there is none where the file begins or ends.
        let starts = Set(breaks).subtracting([0, Int64(try handle.seekToEnd())]).sorted()
        // Some sites mark a break where there is none. A cut there would cost a moment of sound, so those pieces stay together.
        let none: Range<Int64> = 0..<0, cuts: [(start: Int64, head: Range<Int64>)] = switch track.fileExtension {
        case "mp4": try MP4Fragments.clips(in: handle, at: starts)
        case "ts": try starts.filter { try !clockGoesOn(in: handle, at: $0) }.map { ($0, none) }
        default: starts.map { ($0, none) }
        }
        guard !cuts.isEmpty else { return [file] }
        let clips = [(start: 0, head: none)] + cuts, ends = cuts.map(\.start) + [Int64(try handle.seekToEnd())]
        return try zip(clips, ends).enumerated().map { index, bound in
            let clip = folder.appendingPathComponent("\(name)-\(index).\(track.fileExtension)")
            try Data().write(to: clip)
            let out = try FileHandle(forWritingTo: clip)
            defer { try? out.close() }
            for bytes in [bound.0.head, bound.0.start..<bound.1] {
                try handle.seek(toOffset: UInt64(bytes.lowerBound))
                var left = bytes.count
                while left > 0 {
                    try Task.checkCancellation()
                    left -= try autoreleasepool {
                        guard let data = try handle.read(upToCount: min(left, 4 << 20)), !data.isEmpty else { throw CocoaError(.fileReadCorruptFile) }
                        try out.write(contentsOf: data)
                        return data.count
                    }
                }
            }
            return clip
        }
    }

    /// Whether the MPEG-TS packets after `offset` carry on from those before it: the next picture is due when the last one is over.
    private static func clockGoesOn(in handle: FileHandle, at offset: Int64) throws -> Bool {
        try Task.checkCancellation()
        let window = Int64(4 << 20) / 188 * 188, before = min(offset / 188 * 188, window)
        try handle.seek(toOffset: UInt64(offset - before))
        let ending = times(try handle.read(upToCount: Int(before)) ?? Data()).clock
        try handle.seek(toOffset: UInt64(offset))
        // Pictures are stored out of order, by a few at most.
        guard let last = ending.suffix(16).max(), let next = times(try handle.read(upToCount: Int(window)) ?? Data()).clock.first else { return false }
        return goesOn(from: last, to: next)
    }

    static func goesOn(from last: Double, to next: Double) -> Bool { (-0.1...0.5).contains(next - last) }

    /// Whether a clip in MPEG-TS brings a picture, and sound: AVFoundation passes over what it cannot read, HEVC for one.
    static func holds(_ clip: URL) -> (picture: Bool, sound: Bool) {
        guard clip.pathExtension == "ts", let handle = try? FileHandle(forReadingFrom: clip) else { return (false, false) }
        defer { try? handle.close() }
        let times = times((try? handle.read(upToCount: 4 << 20)) ?? Data())
        return (!times.pictures.isEmpty, !times.sounds.isEmpty)
    }

    /// When each picture in these packets is shown and each sound is heard, in seconds. The clock is the pictures', without them the sound's.
    private static func times(_ packets: Data) -> (pictures: [Double], sounds: [Double], clock: [Double]) {
        var pictures: [Double] = [], sounds: [Double] = []
        let bytes = [UInt8](packets)
        for packet in stride(from: 0, through: bytes.count - 188, by: 188) where bytes[packet] == 0x47 && bytes[packet + 1] & 0x40 != 0 {
            // A packet that begins a frame: past the adaptation field, a PES header with its time.
            let at = packet + 4 + (bytes[packet + 3] & 0x20 == 0 ? 0 : 1 + Int(bytes[packet + 4]))
            guard at + 14 <= packet + 188, bytes[at] == 0, bytes[at + 1] == 0, bytes[at + 2] == 1, bytes[at + 7] & 0x80 != 0 else { continue }
            let high = UInt64(bytes[at + 9] >> 1 & 7) << 30, middle = UInt64(bytes[at + 10]) << 22 | UInt64(bytes[at + 11] >> 1) << 15
            let time = Double(high | middle | UInt64(bytes[at + 12]) << 7 | UInt64(bytes[at + 13] >> 1)) / 90_000
            switch bytes[at + 3] {
            case 0xE0...0xEF: pictures.append(time)
            case 0xC0...0xDF: sounds.append(time)
            default: break
            }
        }
        return (pictures, sounds, pictures.isEmpty ? sounds : pictures)
    }
}
