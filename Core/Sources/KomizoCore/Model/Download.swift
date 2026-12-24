import Foundation

/// A cookie with the scope the browser keeps it under, so it only goes where the browser would send it.
public struct Cookie: Codable, Hashable, Sendable {
    public var name: String
    public var value: String
    /// Without a leading dot.
    public var domain: String
    /// For `domain` itself and none of its subdomains.
    public var hostOnly: Bool
    public var path: String
    /// Only over https. The extension also marks every cookie of an https address so: none goes out in the clear.
    public var secure: Bool

    public init(name: String, value: String, domain: String, hostOnly: Bool = true, path: String = "/", secure: Bool = false) {
        self.name = name
        self.value = value
        self.domain = domain
        self.hostOnly = hostOnly
        self.path = path
        self.secure = secure
    }

    /// The cookies of a bare `Cookie` header, from an older extension or library: nothing says which hosts share them,
    /// so they are for the host of the address they came with alone, and only when that address is plainly written: every
    /// reader, the browser included, has to take it for the same host.
    public static func header(_ header: String, for url: URL) -> [Cookie] {
        guard url.absoluteString.range(of: #"^https?://([a-z0-9._-]+|\[[0-9a-f:.]+\])(:[0-9]+)?([/?#]|$)"#, options: [.regularExpression, .caseInsensitive]) != nil else { return [] }
        return header.components(separatedBy: "; ").filter { !$0.isEmpty }.map { pair in
            let parts = pair.split(separator: "=", maxSplits: 1, omittingEmptySubsequences: false).map(String.init)
            return Cookie(name: parts.count > 1 ? parts[0] : "", value: parts.last ?? "", domain: host(url), secure: url.scheme?.lowercased() == "https")
        }
    }

    func goes(to url: URL) -> Bool {
        let host = Self.host(url), path = url.path(percentEncoded: true)
        guard host == domain || (!hostOnly && !domain.isEmpty && host.hasSuffix("." + domain)) else { return false }
        guard !secure || Self.isSafe(url) else { return false }
        return self.path == "/" || path == self.path || path.hasPrefix(self.path.hasSuffix("/") ? self.path : self.path + "/")
    }

    /// Whether nobody on the way can read a request: https, or this Mac's own addresses, which browsers count as safe too.
    fileprivate static func isSafe(_ url: URL) -> Bool {
        let host = host(url)
        return url.scheme?.lowercased() == "https" || host == "localhost" || host.hasSuffix(".localhost") || host == "127.0.0.1" || host == "[::1]"
    }

    /// As the browser writes it in a cookie's domain: lower case, an IPv6 address in brackets.
    private static func host(_ url: URL) -> String {
        let host = (url.host ?? "").lowercased()
        return host.contains(":") && !host.hasPrefix("[") ? "[\(host)]" : host
    }
}

/// What the browser knew when it handed a download over, so the engine can fetch the file as the browser would have.
public struct RequestContext: Codable, Hashable, Sendable {
    public var referrer: String?
    public var cookies: [Cookie]?
    public var userAgent: String?
    public var headers: [String: String]

    // `cookies` was a bare header until 0.4.3; the new name keeps either version's library readable by the other.
    private enum CodingKeys: String, CodingKey { case referrer, cookies = "jar", userAgent, headers }

    public init(referrer: String? = nil, cookies: [Cookie]? = nil, userAgent: String? = nil, headers: [String: String] = [:]) {
        self.referrer = referrer
        self.cookies = cookies
        self.userAgent = userAgent
        self.headers = headers
    }

    /// The headers for a request to `url`. The only way to a request's headers, so that everything Komizo fetches (a file,
    /// a sound track, a stream's pieces and keys, an address a redirect led to) gets the cookies of its own host.
    public func headers(for url: URL) -> [String: String] {
        var all = headers
        if let page = referer(for: url) { all["Referer"] = page }
        let sent = (cookies ?? []).filter { $0.goes(to: url) }
        if !sent.isEmpty { all["Cookie"] = sent.map { "\($0.name)=\($0.value)" }.joined(separator: "; ") }
        if let userAgent { all["User-Agent"] = userAgent }
        all["Accept-Encoding"] = "identity"
        return all
    }

    /// The page as a browser names it by default (`strict-origin-when-cross-origin`): its address to its own origin, the
    /// origin alone to any other, and nothing from https to http.
    private func referer(for url: URL) -> String? {
        guard let referrer, var page = URLComponents(string: referrer), let scheme = page.scheme?.lowercased(), ["http", "https"].contains(scheme) else { return nil }
        (page.user, page.password, page.fragment) = (nil, nil, nil)
        let origin = { (scheme: String?, host: String?, port: Int?) in "\(scheme ?? "")://\(host ?? ""):\(port ?? (scheme == "https" ? 443 : 80))".lowercased() }
        if origin(scheme, page.url?.host, page.port) == origin(url.scheme?.lowercased(), url.host, url.port) { return page.string }
        guard scheme == "http" || Cookie.isSafe(url) else { return nil }
        (page.path, page.query) = ("/", nil)
        return page.string
    }

    /// The request a redirect asks for, with the cookies and the page's name for where it leads. Once a redirect has left
    /// the cookies behind, the ones after it do not bring them back.
    func redirected(_ request: URLRequest) -> URLRequest {
        guard let url = request.url else { return request }
        var next = request
        let all = headers(for: url)
        next.setValue(all["Referer"], forHTTPHeaderField: "Referer")
        if request.value(forHTTPHeaderField: "Cookie") != nil { next.setValue(all["Cookie"], forHTTPHeaderField: "Cookie") }
        return next
    }
}

/// One byte range of a download, `start...end` inclusive, and how much of it has reached the disk.
public struct Segment: Codable, Hashable, Sendable {
    public var start: Int64
    public var end: Int64
    public var written: Int64

    public init(start: Int64, end: Int64, written: Int64 = 0) {
        self.start = start
        self.end = end
        self.written = written
    }

    public var length: Int64 { end - start + 1 }
    public var remaining: Int64 { max(0, length - written) }
    public var isComplete: Bool { written >= length }
    /// Where the next byte goes.
    public var position: Int64 { start + written }
}

public enum DownloadState: Codable, Hashable, Sendable {
    case queued, probing, downloading, paused, finished, cancelled
    case failed(String)

    /// Queued or running: the queue counts these and Pause All touches them.
    public var isActive: Bool {
        switch self {
        case .queued, .probing, .downloading: true
        case .paused, .finished, .cancelled, .failed: false
        }
    }

    public var isRunning: Bool {
        switch self {
        case .probing, .downloading: true
        default: false
        }
    }
}

public enum DownloadKind: String, Codable, Sendable {
    case file, hls
    /// A video track and an audio track from a DASH site, downloaded separately and joined into one file.
    case dash
    /// A DASH manifest (MPD): the segments of its best video and audio, fetched like HLS and joined.
    case mpd

    /// HLS or a DASH manifest: fetched segment by segment from a playlist, counted in segments.
    public var isStream: Bool { self == .hls || self == .mpd }
}

/// One download, as the library stores it. Everything the engine needs to resume it is here.
public struct Download: Codable, Identifiable, Hashable, Sendable {
    public var id: UUID
    public var url: URL
    /// Where the probe ended up after redirects; segments are fetched from here.
    public var finalURL: URL?
    public var kind: DownloadKind
    /// The filename the finished file gets.
    public var name: String
    public var folder: URL
    public var size: Int64?
    public var context: RequestContext
    public var state: DownloadState
    public var segments: [Segment]
    /// Whether the server honoured ranges; without it a pause starts over.
    public var resumable: Bool
    /// The ETag or Last-Modified the probe saw; a change means the file changed and the download restarts.
    public var validator: String?
    public var contentType: String?
    public var added: Date
    public var finished: Date?
    /// The `.komizopart` file while downloading.
    public var partPath: String?
    /// The finished file.
    public var finalPath: String?
    /// For a stream: segments saved, segments in the stream, and the byte the next segment goes at in the current part.
    public var mediaDone: Int?
    public var mediaTotal: Int?
    public var mediaOffset: Int64?
    /// For a stream whose sound comes separately: 0 while the video track downloads, 1 for the audio track.
    public var mediaTrack: Int?
    /// For a stream of several clips: the byte each clip after the first begins at, per track.
    public var mediaRuns: [Int: [Int64]] = [:]
    /// A security-scoped bookmark for a folder chosen for this download alone, so the sandbox lets the app back in.
    public var folderBookmark: Data?
    /// For a DASH download: where the audio track comes from (the video track is `url`).
    public var audioURL: URL?
    /// Whether this came through the grabber; finished media is inspected and `mediaNote` set when it has no sound.
    public var media: Bool = false
    public var mediaNote: String?

    public init(id: UUID = UUID(), url: URL, kind: DownloadKind = .file, name: String, folder: URL,
                context: RequestContext = RequestContext(), added: Date = Date()) {
        self.id = id
        self.url = url
        self.kind = kind
        self.name = name
        self.folder = folder
        self.context = context
        self.state = .queued
        self.segments = []
        self.resumable = false
        self.added = added
    }

    private enum CodingKeys: String, CodingKey {
        case id, url, finalURL, kind, name, folder, size, context, state, segments, resumable, validator, contentType, added, finished,
             partPath, finalPath, mediaDone, mediaTotal, mediaOffset, mediaTrack, mediaRuns, folderBookmark, audioURL, media, mediaNote
    }

    /// A library written by 0.4.3 or before.
    private struct OldContext: Decodable { var cookies: String }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(UUID.self, forKey: .id)
        url = try c.decode(URL.self, forKey: .url)
        finalURL = try c.decodeIfPresent(URL.self, forKey: .finalURL)
        kind = try c.decodeIfPresent(DownloadKind.self, forKey: .kind) ?? .file
        name = try c.decode(String.self, forKey: .name)
        folder = try c.decode(URL.self, forKey: .folder)
        size = try c.decodeIfPresent(Int64.self, forKey: .size)
        context = try c.decodeIfPresent(RequestContext.self, forKey: .context) ?? RequestContext()
        if context.cookies == nil, let old = try? c.decode(OldContext.self, forKey: .context).cookies { context.cookies = Cookie.header(old, for: url) }
        state = try c.decodeIfPresent(DownloadState.self, forKey: .state) ?? .paused
        segments = try c.decodeIfPresent([Segment].self, forKey: .segments) ?? []
        resumable = try c.decodeIfPresent(Bool.self, forKey: .resumable) ?? false
        validator = try c.decodeIfPresent(String.self, forKey: .validator)
        contentType = try c.decodeIfPresent(String.self, forKey: .contentType)
        added = try c.decodeIfPresent(Date.self, forKey: .added) ?? Date()
        finished = try c.decodeIfPresent(Date.self, forKey: .finished)
        partPath = try c.decodeIfPresent(String.self, forKey: .partPath)
        finalPath = try c.decodeIfPresent(String.self, forKey: .finalPath)
        mediaDone = try c.decodeIfPresent(Int.self, forKey: .mediaDone)
        mediaTotal = try c.decodeIfPresent(Int.self, forKey: .mediaTotal)
        mediaOffset = try c.decodeIfPresent(Int64.self, forKey: .mediaOffset)
        mediaTrack = try c.decodeIfPresent(Int.self, forKey: .mediaTrack)
        mediaRuns = try c.decodeIfPresent([Int: [Int64]].self, forKey: .mediaRuns) ?? [:]
        folderBookmark = try c.decodeIfPresent(Data.self, forKey: .folderBookmark)
        audioURL = try c.decodeIfPresent(URL.self, forKey: .audioURL)
        media = try c.decodeIfPresent(Bool.self, forKey: .media) ?? false
        mediaNote = try c.decodeIfPresent(String.self, forKey: .mediaNote)
    }

    public var bytesReceived: Int64 { segments.reduce(0) { $0 + $1.written } }

    /// The part files of a download saved as two tracks; they and the clips go with it when it is cancelled or removed.
    public var trackParts: (video: PartFile, audio: PartFile) { trackParts(stem) }

    /// The name, whole: a stream's has no extension, and what follows a dot in it may be all that tells two apart.
    private var stem: String { kind == .dash && name.hasSuffix(".mp4") ? String(name.dropLast(4)) : name }

    private func trackParts(_ stem: String) -> (video: PartFile, audio: PartFile) {
        let ext = kind == .dash ? ".mp4" : ""
        return (PartFile(folder: folder, name: stem + " (video)" + ext), PartFile(folder: folder, name: stem + " (audio)" + ext))
    }

    public var trackPartPaths: [String] {
        guard kind != .file else { return [] }
        return [trackParts.video.url.path, trackParts.audio.url.path] + (kind.isStream ? [clipsFolder.path] : [])
    }

    /// Every path that is this download's alone until it is over.
    var heldPaths: [String] { partPath.map { [$0] + trackPartPaths } ?? [] }

    /// What 0.5.1 called the two parts, when that was not this: it cut the name at its last dot, so others may have written there too.
    var formerTrackPartPaths: [String] {
        let former = (name as NSString).deletingPathExtension
        guard kind != .file, former != stem else { return [] }
        return [trackParts(former).video.url.path, trackParts(former).audio.url.path]
    }

    /// Where the clips of a stream are while they are joined.
    var clipsFolder: URL { PartFile(folder: folder, name: stem + " (clips)").url }

    /// What a stream is called once its tracks or clips are joined.
    var joinedName: String { name.hasSuffix(".mp4") ? name : name + ".mp4" }

    /// 0...1 while the size is known (segments, for a stream), nil otherwise.
    public var fraction: Double? {
        if state == .finished { return 1 }
        if kind.isStream || kind == .dash {
            guard let mediaDone, let mediaTotal, mediaTotal > 0 else { return nil }
            return min(1, Double(mediaDone) / Double(mediaTotal))
        }
        guard let size, size > 0 else { return nil }
        return min(1, Double(bytesReceived) / Double(size))
    }
}
