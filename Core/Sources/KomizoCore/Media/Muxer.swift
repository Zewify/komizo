import AVFoundation
import Foundation

/// What a media file holds, for labelling rows and for deciding whether a join worked.
public struct MediaInfo: Sendable, Hashable {
    public var hasVideo: Bool
    public var hasAudio: Bool
    public var duration: Double
    public var width: Int
    public var height: Int

    /// nil when the file cannot be read as media at all.
    public static func inspect(_ url: URL) async -> MediaInfo? {
        let asset = AVURLAsset(url: url)
        guard let tracks = try? await asset.load(.tracks), let duration = try? await asset.load(.duration), !tracks.isEmpty else { return nil }
        var info = MediaInfo(hasVideo: false, hasAudio: false, duration: CMTimeGetSeconds(duration), width: 0, height: 0)
        for track in tracks {
            if track.mediaType == .video {
                info.hasVideo = true
                if let size = try? await track.load(.naturalSize) { info.width = Int(size.width); info.height = Int(size.height) }
            } else if track.mediaType == .audio {
                info.hasAudio = true
            }
        }
        return info
    }
}

/// Joins tracks into one MP4 by copying them, never re-encoding: what a site that keeps sound apart, or streams several
/// clips in a row, needs on the way to a file that plays.
public enum Muxer {
    /// Each file of `video` and of `audio` is one clip, in order; without `audio` the sound is in the `video` files.
    public static func join(video videoURLs: [URL], audio audioURLs: [URL] = [], into output: URL) async throws -> MediaInfo {
        // The length of a transport stream is otherwise a guess, some frames short: they would be missing before the next clip.
        let several = max(videoURLs.count, audioURLs.count) > 1
        let load = { (url: URL) in AVURLAsset(url: url, options: [AVURLAssetPreferPreciseDurationAndTimingKey: several]) }
        let videos = videoURLs.map(load), audios = audioURLs.isEmpty ? videos : audioURLs.map(load)
        let composition = AVMutableComposition()
        var picture: AVMutableCompositionTrack?, sound: AVMutableCompositionTrack?
        func add(_ type: AVMediaType) throws -> AVMutableCompositionTrack {
            guard let track = composition.addMutableTrack(withMediaType: type, preferredTrackID: kCMPersistentTrackID_Invalid) else {
                throw DownloadFailure("Could not set up the join.")
            }
            return track
        }
        // A clip begins in both tracks when the one before has shown its last picture, as in a player: their lengths differ by
        // a moment, which would add up. Only when the tracks do not have the same clips does each go by its own.
        var pictureAt = CMTime.zero, soundAt = CMTime.zero
        let together = videos.count == audios.count
        for index in 0..<max(videos.count, audios.count) {
            let video = index < videos.count ? videos[index] : nil, audio = index < audios.count ? audios[index] : nil
            let videoTrack = try? await video?.loadTracks(withMediaType: .video).first
            let audioTrack = try? await audio?.loadTracks(withMediaType: .audio).first
            if !several || (videoTrack == nil && audioTrack == nil) {
                if videoTrack == nil { throw DownloadFailure("The video part could not be read.") }
                if audioTrack == nil { throw DownloadFailure("The audio part could not be read.") }
            }
            // A clip may be silent, or only sound, but what it has is never left out without a word.
            if video != nil, videoTrack == nil, !audioURLs.isEmpty || StreamRuns.holds(videoURLs[index]).picture { throw DownloadFailure("The video part could not be read.") }
            if audio != nil, audioTrack == nil, !audioURLs.isEmpty || StreamRuns.holds(videoURLs[index]).sound { throw DownloadFailure("The audio part could not be read.") }
            do {
                var shown = CMTime.zero, heard = CMTime.zero
                if let video, let videoTrack {
                    shown = several ? try await videoTrack.load(.timeRange).end : try await video.load(.duration)
                    let track = try picture ?? add(.video)
                    if picture == nil { track.preferredTransform = try await videoTrack.load(.preferredTransform) }
                    picture = track
                    try track.insertTimeRange(CMTimeRange(start: .zero, duration: shown), of: videoTrack, at: pictureAt)
                }
                if let audio, let audioTrack {
                    heard = several ? try await audioTrack.load(.timeRange).end : try await audio.load(.duration)
                    if together, videoTrack != nil, index < videos.count - 1 { heard = min(heard, shown) }
                    let track = try sound ?? add(.audio)
                    sound = track
                    try track.insertTimeRange(CMTimeRange(start: .zero, duration: heard), of: audioTrack, at: soundAt)
                }
                let length = videoTrack == nil ? heard : shown
                pictureAt = pictureAt + (together ? length : shown)
                soundAt = soundAt + (together ? length : heard)
            } catch let failure as DownloadFailure {
                throw failure
            } catch {
                throw DownloadFailure("Could not join the parts: \(error.localizedDescription)")
            }
        }
        guard let export = AVAssetExportSession(asset: composition, presetName: AVAssetExportPresetPassthrough) else {
            throw DownloadFailure("This Mac cannot join these parts.")
        }
        try? FileManager.default.removeItem(at: output)
        do {
            try await export.export(to: output, as: .mp4)
        } catch {
            throw DownloadFailure("Joining failed: \(error.localizedDescription)")
        }
        guard let info = await MediaInfo.inspect(output), info.hasVideo == (picture != nil), info.hasAudio == (sound != nil) else {
            throw DownloadFailure("The joined file is missing a track.")
        }
        return info
    }
}
