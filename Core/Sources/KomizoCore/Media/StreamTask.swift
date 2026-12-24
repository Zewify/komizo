import Foundation

/// Runs one stream download, HLS or DASH, the way `DownloadTask` runs a file: finished, paused, cancelled or failed,
/// with a record to store. A stream whose sound comes separately is two tracks, saved one after the other into their
/// own part files and joined by `Muxer`. A pause keeps the segments saved so far; a resume carries on from them if
/// the stream is unchanged.
public actor StreamTask {
    private var download: Download
    private let fetcher: MediaFetcher
    private let onProgress: @Sendable (DownloadProgress) -> Void
    private var running: Task<Void, Error>?
    /// Which track progress belongs to; a late report from a track that is done is ignored.
    private var currentTrack = 0
    private var paused = false
    private var cancelled = false

    public init(download: Download, session: URLSession, limiter: SpeedLimiter? = nil, retryDelays: [TimeInterval] = DownloadTask.defaultRetryDelays,
                onProgress: @escaping @Sendable (DownloadProgress) -> Void) {
        self.download = download
        self.fetcher = MediaFetcher(context: download.context, session: session, limiter: limiter, retryDelays: retryDelays)
        self.onProgress = onProgress
    }

    public func run() async -> Download {
        download.state = .downloading
        emit()
        do {
            let task = Task { try await self.work() }
            running = task
            if paused || cancelled { task.cancel() }
            try await task.value
            running = nil
            download.mediaRuns = [:]
            download.finished = Date()
            download.state = .finished
        } catch is CancellationError {
            if cancelled {
                for path in download.trackPartPaths + [download.partPath].compactMap({ $0 }) { try? FileManager.default.removeItem(atPath: path) }
                download.partPath = nil
                download.mediaDone = nil
                download.mediaOffset = nil
                download.mediaTrack = nil
                download.mediaRuns = [:]
                download.state = .cancelled
            } else {
                download.state = .paused
            }
        } catch let failure as DownloadFailure {
            download.state = .failed(failure.message)
        } catch {
            download.state = .failed(error.localizedDescription)
        }
        emit()
        return download
    }

    public func pause() {
        guard !paused, !cancelled else { return }
        paused = true
        running?.cancel()
    }

    public func cancel() {
        guard !cancelled else { return }
        cancelled = true
        running?.cancel()
    }

    private func work() async throws {
        let plan = try await StreamSource.plan(download.kind, url: download.url, fetcher: fetcher)
        if let audio = plan.audio {
            try await saveJoined(video: plan.video, audio: audio)
        } else {
            try await saveSingle(plan.video)
        }
        download.size = download.finalPath.flatMap { (try? FileManager.default.attributesOfItem(atPath: $0)[.size] as? Int64) ?? nil }
    }

    /// Sound and picture in one track: the segments go straight into the download's own part file.
    private func saveSingle(_ track: StreamTrack) async throws {
        let part = PartFile(folder: download.folder, name: download.name)
        download.partPath = part.url.path
        download.mediaTrack = nil
        let skipping = part.length > 0 ? (download.mediaDone ?? 0) : 0
        let starts = try await save(track, into: part, track: 0, skipping: skipping, resumeOffset: download.mediaOffset ?? 0, before: 0, total: track.segments.count)
        // Packed audio has no clock to start anew.
        if !starts.isEmpty, track.fileExtension != "aac" {
            do {
                let output = download.folder.appendingPathComponent(Filename.available(download.joinedName, in: download.folder, ignoring: [part.url.lastPathComponent]))
                if try await joinRuns(video: (part.url, track, starts), audio: nil, into: output) {
                    part.remove()
                    download.finalPath = output.path
                    download.partPath = nil
                    return
                }
            } catch let failure as DownloadFailure {
                try Task.checkCancellation()
                // Players that read a transport stream go on where its clock starts anew; the clips of an MP4 would be lost.
                guard track.fileExtension == "ts" else { throw failure }
            }
        }
        let ext = track.fileExtension
        let finalName = download.name.hasSuffix("." + ext) ? download.name : download.name + "." + ext
        let destination = download.folder.appendingPathComponent(Filename.available(finalName, in: download.folder))
        try FileManager.default.moveItem(at: part.url, to: destination)
        download.finalPath = destination.path
        download.partPath = nil
    }

    /// Picture and sound apart: the video track, then the audio track, then one MP4 made of both without re-encoding.
    private func saveJoined(video: StreamTrack, audio: StreamTrack) async throws {
        let parts = download.trackParts
        let total = video.segments.count + audio.segments.count
        var track = download.mediaTrack ?? 0
        // The video part went missing while paused, or 0.5.1 saved it and did not note its breaks: there is nothing to carry on from.
        if track == 1 && (parts.video.length == 0 || download.mediaRuns[0, default: []].count != video.breaks.count) { track = 0 }
        if track == 0 {
            download.mediaTrack = 0
            let skipping = parts.video.length > 0 ? (download.mediaDone ?? 0) : 0
            download.mediaRuns[0] = try await save(video, into: parts.video, track: 0, skipping: skipping, resumeOffset: download.mediaOffset ?? 0, before: 0, total: total)
            download.mediaDone = video.segments.count
            download.mediaOffset = 0
        }
        download.mediaTrack = 1
        currentTrack = 1
        let audioSkipping = parts.audio.length > 0 ? max(0, (download.mediaDone ?? 0) - video.segments.count) : 0
        let audioStarts = try await save(audio, into: parts.audio, track: 1, skipping: audioSkipping, resumeOffset: download.mediaOffset ?? 0, before: video.segments.count, total: total)

        // AVFoundation tells formats apart by extension, so each part is renamed to what it is before the join.
        let videoFile = download.folder.appendingPathComponent(Filename.available("\(parts.video.name).\(video.fileExtension)", in: download.folder))
        try FileManager.default.moveItem(at: parts.video.url, to: videoFile)
        let audioFile = download.folder.appendingPathComponent(Filename.available("\(parts.audio.name).\(audio.fileExtension)", in: download.folder))
        try FileManager.default.moveItem(at: parts.audio.url, to: audioFile)
        let ownPart = Filename.partName(for: download.name)
        let output = download.folder.appendingPathComponent(Filename.available(download.joinedName, in: download.folder, ignoring: [ownPart]))
        do {
            if try await !joinRuns(video: (videoFile, video, download.mediaRuns[0, default: []]), audio: (audioFile, audio, audioStarts), into: output) {
                _ = try await Muxer.join(video: [videoFile], audio: [audioFile], into: output)
            }
        } catch where Task.isCancelled {
            // Parts again: a resume goes on from them, and a cancel takes them away.
            try? FileManager.default.moveItem(at: videoFile, to: parts.video.url)
            try? FileManager.default.moveItem(at: audioFile, to: parts.audio.url)
            throw CancellationError()
        } catch let failure as DownloadFailure {
            // The two parts stay next to each other, so nothing downloaded is lost.
            download.mediaTrack = nil
            throw DownloadFailure(failure.message + " The video and audio parts were kept.")
        }
        try? FileManager.default.removeItem(at: videoFile)
        try? FileManager.default.removeItem(at: audioFile)
        try? FileManager.default.removeItem(at: download.folder.appendingPathComponent(ownPart))
        download.finalPath = output.path
        download.partPath = nil
        download.mediaTrack = nil
        download.mediaDone = total
        download.mediaTotal = total
    }

    /// Joins a stream of several clips, each cut into a file of its own first, because AVFoundation reads a file with one
    /// clock. False when it is one clip after all.
    /// shortcut: needs the stream's size free once more while it joins; cut the tracks up as they are saved if that hurts.
    private func joinRuns(video: (URL, StreamTrack, [Int64]), audio: (URL, StreamTrack, [Int64])?, into output: URL) async throws -> Bool {
        guard !video.2.isEmpty || audio?.2.isEmpty == false else { return false }
        // Its name is this download's own, so what an app that ended while it joined left behind goes first.
        let folder = download.clipsFolder
        try? FileManager.default.removeItem(at: folder)
        defer { try? FileManager.default.removeItem(at: folder) }
        let clips: [[URL]]
        do {
            try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: false)
            var split: [[URL]] = [[], []]
            for (index, track) in [video, audio].enumerated() {
                if let (file, track, starts) = track { split[index] = try await StreamRuns.split(file, of: track, at: starts, into: folder, named: "\(index)") }
            }
            clips = split
        } catch let stopped as CancellationError {
            throw stopped
        } catch {
            throw DownloadFailure("Could not take the stream's clips apart: \(error.localizedDescription)")
        }
        guard clips.contains(where: { $0.count > 1 }) else { return false }
        _ = try await Muxer.join(video: clips[0], audio: clips[1], into: output)
        return true
    }

    /// Returns where the track's breaks are in the part file.
    private func save(_ stream: StreamTrack, into part: PartFile, track: Int, skipping: Int, resumeOffset: Int64, before: Int, total: Int) async throws -> [Int64] {
        currentTrack = track
        try part.prepare(size: nil)
        let downloader = SegmentDownloader(track: stream, fetcher: fetcher, partFile: part) { [weak self] done, _, offset, starts in
            Task { await self?.progressed(track: track, done: before + done, total: total, offset: offset, starts: starts) }
        }
        return try await downloader.run(skipping: skipping, resumeOffset: resumeOffset, runStarts: download.mediaRuns[track, default: []])
    }

    /// `done`, `total`, `offset` and `starts` arrive together, so what is saved always fits together, even if it
    /// trails the file by a batch; the resume truncates the file back to the offset.
    private func progressed(track: Int, done: Int, total: Int, offset: Int64, starts: [Int64]) {
        guard track == currentTrack, download.state == .downloading else { return }
        download.mediaDone = done
        download.mediaTotal = total
        download.mediaOffset = offset
        download.mediaRuns[track] = starts.isEmpty ? nil : starts
        download.segments = [Segment(start: 0, end: Int64.max - 1, written: offset)]
        emit()
    }

    private func emit() {
        onProgress(DownloadProgress(state: download.state, bytes: download.bytesReceived, total: nil, segments: download.segments,
                                    bytesPerSecond: 0, eta: nil, mediaDone: download.mediaDone, mediaTotal: download.mediaTotal,
                                    mediaOffset: download.mediaOffset, mediaTrack: download.mediaTrack, mediaRuns: download.mediaRuns))
    }
}
