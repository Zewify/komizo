import Foundation

/// The clock of an MP4 that comes in fragments: each says when its tracks go on, in the units its init segment gives.
struct MP4Fragments {
    private var scales: [UInt32: Double] = [:], usual: [UInt32: UInt32] = [:]
    /// Until when each track has been filled, in seconds.
    private var ends: [UInt32: Double] = [:]

    /// Which of `starts` begin a clip of their own, and the bytes of the init segment it needs when it does not begin with
    /// one: all but those where the clock goes on. Reads the boxes from first to last, passing over the media itself.
    static func clips(in handle: FileHandle, at starts: [Int64]) throws -> [(start: Int64, head: Range<Int64>)] {
        func read(_ range: Range<Int64>) throws -> [UInt8] {
            try handle.seek(toOffset: UInt64(range.lowerBound))
            return [UInt8](try handle.read(upToCount: range.count) ?? Data())
        }
        let end = Int64(try handle.seekToEnd())
        var clock = MP4Fragments(), clips: [(start: Int64, head: Range<Int64>)] = []
        var at: Int64 = 0, fileType: Int64?, head: Range<Int64> = 0..<0, rest = starts[...], undecided: Int64?
        func cut() { if let start = undecided { clips.append((start, head)); undecided = nil } }
        while at < end || !rest.isEmpty {
            try Task.checkCancellation()   // a file may be made of nothing but tiny boxes
            if let next = rest.first, at >= next {
                if at > next { clock.ends = [:] }   // what came before did not end where it should
                cut()
                (at, undecided, rest) = (next, next, rest.dropFirst())
            }
            let start = try read(at..<min(at + 16, end))
            var size = Int64(MP4Probe.u32(start, 0))
            if size == 1 { size = Int64(clamping: MP4Probe.u64(start, 8)) } else if size == 0 { size = end - at }
            guard start.count >= 8, size >= 8 else {
                clock.ends = [:]
                at = rest.first ?? end
                continue
            }
            let box = at..<min(at + min(size, end), end)
            // What is read of it: no fragment goes on past a break, and none needs a tenth of this.
            let contents = at..<min(box.upperBound, rest.first ?? end, at + (16 << 20))
            switch start[4..<8] {
            case [UInt8]("ftyp".utf8)[...]: fileType = at
            case [UInt8]("moov".utf8)[...]:
                if let start = undecided { clips.append((start, 0..<0)); undecided = nil }
                head = (fileType ?? at)..<box.upperBound
                fileType = nil
                clock = MP4Fragments(moov: try read(contents))
            case [UInt8]("moof".utf8)[...]:
                let tracks = clock.tracks(moof: try read(contents)), known = tracks.filter { clock.ends[$0.id] != nil }
                if known.isEmpty || !known.allSatisfy({ StreamRuns.goesOn(from: clock.ends[$0.id]!, to: $0.start) }) {
                    if undecided != nil { clock.ends = [:] }
                    cut()
                }
                undecided = nil
                for track in tracks { clock.ends[track.id] = track.end }
            default: break
            }
            at = box.upperBound
        }
        cut()
        return clips
    }

    private init() {}

    private init(moov bytes: [UInt8]) {
        for box in Self.inside(bytes) {
            if box.type == "trak" {
                let parts = MP4Probe.boxes(bytes, box.body, box.end)
                guard let tkhd = parts.first(where: { $0.type == "tkhd" }), let mdia = parts.first(where: { $0.type == "mdia" }),
                      let mdhd = MP4Probe.boxes(bytes, mdia.body, mdia.end).first(where: { $0.type == "mdhd" }), tkhd.body < tkhd.end, mdhd.body < mdhd.end else { continue }
                // Both begin with two times, which are twice as long in version 1.
                let id = MP4Probe.u32(bytes, tkhd.body + (bytes[tkhd.body] == 1 ? 20 : 12)), scale = MP4Probe.u32(bytes, mdhd.body + (bytes[mdhd.body] == 1 ? 20 : 12))
                if scale > 0 { scales[id] = Double(scale) }
            } else if box.type == "mvex" {
                for trex in MP4Probe.boxes(bytes, box.body, box.end) where trex.type == "trex" { usual[MP4Probe.u32(bytes, trex.body + 4)] = MP4Probe.u32(bytes, trex.body + 12) }
            }
        }
    }

    /// When each track of a fragment begins and ends; one that does not say so is left out.
    private func tracks(moof bytes: [UInt8]) -> [(id: UInt32, start: Double, end: Double)] {
        Self.inside(bytes).filter { $0.type == "traf" }.compactMap { traf in
            let parts = MP4Probe.boxes(bytes, traf.body, traf.end)
            guard let tfhd = parts.first(where: { $0.type == "tfhd" }), let tfdt = parts.first(where: { $0.type == "tfdt" }), tfdt.body < tfdt.end else { return nil }
            let id = MP4Probe.u32(bytes, tfhd.body + 4), flags = MP4Probe.u32(bytes, tfhd.body)
            guard let scale = scales[id] else { return nil }
            let each = flags & 0x8 == 0 ? usual[id] ?? 0 : MP4Probe.u32(bytes, tfhd.body + 8 + (flags & 0x1 == 0 ? 0 : 8) + (flags & 0x2 == 0 ? 0 : 4))
            var length = 0.0   // no sum of a site's numbers overflows it
            for trun in parts where trun.type == "trun" {
                let flags = MP4Probe.u32(bytes, trun.body), count = Int(MP4Probe.u32(bytes, trun.body + 4))
                guard flags & 0x100 != 0 else { length += Double(count) * Double(each); continue }
                let first = trun.body + 8 + (flags & 0x1 == 0 ? 0 : 4) + (flags & 0x4 == 0 ? 0 : 4), step = (flags >> 8 & 0xF).nonzeroBitCount * 4
                for at in stride(from: first, to: trun.end, by: step).prefix(count) { length += Double(MP4Probe.u32(bytes, at)) }
            }
            let start = bytes[tfdt.body] == 1 ? MP4Probe.u64(bytes, tfdt.body + 4) : UInt64(MP4Probe.u32(bytes, tfdt.body + 4))
            return (id, Double(start) / scale, (Double(start) + length) / scale)
        }
    }

    /// The boxes in the one box these bytes are.
    private static func inside(_ bytes: [UInt8]) -> [MP4Probe.Box] {
        MP4Probe.boxes(bytes, 0, bytes.count).first.map { MP4Probe.boxes(bytes, $0.body, $0.end) } ?? []
    }
}
