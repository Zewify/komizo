import Foundation
import Testing
@testable import KomizoCore

/// Which cookies reach which host, through everything that makes a request: the probe, a file, two tracks, a stream.
/// The hosts are names of one loopback server: `www` and `cdn` are of one site, `other` is not.
struct CookieScopeTests {
    let server: TestServer
    let folder: URL

    init() throws {
        server = try TestServer()
        folder = FileManager.default.temporaryDirectory.appendingPathComponent("komizo-cookies-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    }

    static let www = "www.site.localhost", cdn = "cdn.site.localhost", other = "other.localhost"
    func address(_ host: String, _ path: String) -> URL { URL(string: "http://\(host):\(server.port)\(path)")! }

    /// What the extension sends: `own` is of `www` alone, `shared` of the whole site, `deep` of one folder.
    func incoming(_ url: URL, kind: String? = nil, audio: URL? = nil, scoped: Bool = true) throws -> IncomingDownload {
        var body: [String: Any] = ["url": url.absoluteString, "cookies": "own=1; shared=1"]
        body["kind"] = kind
        body["audioUrl"] = audio?.absoluteString
        if scoped {
            body["jar"] = [
                ["name": "own", "value": "1", "domain": Self.www, "hostOnly": true, "path": "/", "secure": false],
                ["name": "shared", "value": "1", "domain": "site.localhost", "hostOnly": false, "path": "/", "secure": false],
                ["name": "deep", "value": "1", "domain": "site.localhost", "hostOnly": false, "path": "/deep", "secure": false],
            ]
        }
        return try JSONDecoder().decode(IncomingDownload.self, from: JSONSerialization.data(withJSONObject: body))
    }

    /// The cookies each path was asked for with, "-" for none.
    var sent: [String: Set<String>] {
        Dictionary(server.requests.map { ($0.path, [$0.headers["cookie"] ?? "-"]) }, uniquingKeysWith: { $0.union($1) })
    }

    func save(_ incoming: IncomingDownload, _ kind: DownloadKind) async -> Download {
        var download = Download(url: URL(string: incoming.url)!, kind: kind, name: "Clip.mp4", folder: folder, context: incoming.context)
        download.audioURL = incoming.audioUrl.flatMap(URL.init(string:))
        switch kind {
        case .dash: return await DashTask(download: download, connections: 2, session: .shared, retryDelays: []) { _ in }.run()
        case .file: return await DownloadTask(download: download, connections: 2, session: .shared, retryDelays: []) { _ in }.run()
        default: return await StreamTask(download: download, session: .shared, retryDelays: []) { _ in }.run()
        }
    }

    /// A master playlist on `www`, its variant on `cdn`, with pieces, a key and an init segment on hosts of both sites.
    func serveStream() {
        server["/master.m3u8"] = .init(data: Data("#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\n\(address(Self.cdn, "/variant.m3u8"))\n".utf8))
        server["/variant.m3u8"] = .init(data: Data("""
        #EXTM3U
        #EXT-X-MAP:URI="\(address(Self.other, "/init"))"
        #EXTINF:1,
        /near
        #EXTINF:1,
        \(address(Self.www, "/home"))
        #EXTINF:1,
        \(address(Self.www, "/deep/piece"))
        #EXTINF:1,
        \(address(Self.other, "/far"))
        #EXT-X-KEY:METHOD=AES-128,URI="\(address(Self.other, "/key"))"
        #EXTINF:1,
        /last
        #EXT-X-ENDLIST
        """.utf8))
        for path in ["/init", "/near", "/home", "/deep/piece", "/far", "/last"] { server[path] = .init(data: Data(count: 16)) }
        server["/key"] = .init(data: Data(count: 16))
    }

    @Test func aCookieGoesWhereTheBrowserWouldSendIt() {
        let host = Cookie(name: "a", value: "1", domain: "site.example"), site = Cookie(name: "a", value: "1", domain: "site.example", hostOnly: false)
        let deep = Cookie(name: "a", value: "1", domain: "site.example", path: "/a"), secure = Cookie(name: "a", value: "1", domain: "site.example", secure: true)
        let v6 = Cookie(name: "a", value: "1", domain: "[::1]", secure: true), nowhere = Cookie(name: "a", value: "1", domain: "", hostOnly: false)
        let rows: [(Cookie, String, Bool)] = [
            (host, "http://site.example", true), (host, "https://SITE.example:8443/x", true), (host, "http://www.site.example/", false),
            (site, "http://www.site.example/", true), (site, "http://notsite.example/", false), (site, "http://site.example.other/", false), (site, "http://example/", false),
            (deep, "http://site.example/a", true), (deep, "http://site.example/a/b", true), (deep, "http://site.example/ab", false), (deep, "http://site.example/", false),
            (secure, "https://site.example/", true), (secure, "http://site.example/", false),
            (v6, "http://[::1]:80/", true), (nowhere, "http://site.example./", false),
        ]
        for (cookie, url, goes) in rows { #expect(cookie.goes(to: URL(string: url)!) == goes, "\(cookie.domain)\(cookie.path) \(url)") }
    }

    @Test func aStreamsPiecesGetTheCookiesOfTheirOwnHost() async throws {
        serveStream()
        _ = await save(try incoming(address(Self.www, "/master.m3u8"), kind: "hls"), .hls)
        #expect(sent == ["/master.m3u8": ["own=1; shared=1"], "/variant.m3u8": ["shared=1"], "/near": ["shared=1"], "/last": ["shared=1"],
                         "/home": ["own=1; shared=1"], "/deep/piece": ["own=1; shared=1; deep=1"], "/init": ["-"], "/far": ["-"], "/key": ["-"]])
    }

    @Test func anOlderExtensionsCookiesStayOnTheHostTheyCameWith() async throws {
        serveStream()
        _ = await save(try incoming(address(Self.www, "/master.m3u8"), kind: "hls", scoped: false), .hls)
        #expect(sent == ["/master.m3u8": ["own=1; shared=1"], "/variant.m3u8": ["-"], "/near": ["-"], "/last": ["-"],
                         "/home": ["own=1; shared=1"], "/deep/piece": ["own=1; shared=1"], "/init": ["-"], "/far": ["-"], "/key": ["-"]])
    }

    @Test(arguments: [(www, "own=1; shared=1"), (cdn, "shared=1"), (other, "-")])
    func aSoundTrackGetsTheCookiesOfItsOwnHost(host: String, cookies: String) async throws {
        server["/picture"] = .init(data: Data(count: 100))
        server["/sound"] = .init(data: Data(count: 100))
        _ = await save(try incoming(address(Self.www, "/picture"), kind: "dash", audio: address(host, "/sound")), .dash)
        #expect(sent == ["/picture": ["own=1; shared=1"], "/sound": [cookies]])
    }

    @Test(arguments: [(www, "own=1; shared=1"), (cdn, "shared=1"), (other, "-")])
    func aRedirectGetsTheCookiesOfWhereItLeads(host: String, cookies: String) async throws {
        server["/go"] = .init(data: Data(), headers: ["Location": address(host, "/file").absoluteString], status: 302)
        server["/file"] = .init(data: TestServer.blob(300_000))
        let result = await save(try incoming(address(Self.www, "/go")), .file)
        #expect(result.state == .finished)
        #expect(sent == ["/go": ["own=1; shared=1"], "/file": [cookies]])
    }

    @Test func cookiesDroppedByARedirectDoNotComeBack() async throws {
        server["/go"] = .init(data: Data(), headers: ["Location": address(Self.other, "/back").absoluteString], status: 302)
        server["/back"] = .init(data: Data(), headers: ["Location": address(Self.www, "/file").absoluteString], status: 302)
        server["/file"] = .init(data: Data(count: 10))
        _ = try await Probe.run(address(Self.www, "/go"), context: try incoming(address(Self.www, "/go")).context, session: .shared)
        #expect(sent == ["/go": ["own=1; shared=1"], "/back": ["-"], "/file": ["-"]])
    }

    @Test func aLibraryOfAnOlderVersionKeepsItsCookiesForTheirOwnHost() async throws {
        server["/file"] = .init(data: Data(count: 10))
        let old = """
        {"id":"\(UUID())","url":"\(address(Self.www, "/file"))","name":"file","folder":"\(folder.absoluteString)","context":{"cookies":"own=1; t=a=b","headers":{}}}
        """
        let download = try JSONDecoder().decode(Download.self, from: Data(old.utf8))
        let again = try JSONDecoder().decode(Download.self, from: JSONEncoder().encode(download))
        #expect(again == download)
        _ = try await Probe.run(address(Self.www, "/file"), context: again.context, session: .shared)
        _ = try await Probe.run(address(Self.cdn, "/file?2"), context: again.context, session: .shared)
        #expect(sent == ["/file": ["own=1; t=a=b"], "/file?2": ["-"]])
    }

    /// A bare header counts only beside an address that every reader takes for the same host.
    @Test func anOlderExtensionsCookiesNeedAPlainAddress() throws {
        func cookies(_ url: String) throws -> [String] {
            try JSONDecoder().decode(IncomingDownload.self, from: JSONSerialization.data(withJSONObject: ["url": url, "cookies": "own=1"])).cookies?.map(\.name) ?? []
        }
        for url in ["http://www.site.example/a?b=\\@c", "HTTPS://Site.example:8443", "http://192.168.1.1/a", "http://[::1]:80/a", "http://a_b.example#c"] {
            #expect(try cookies(url) == ["own"], "\(url)")
        }
        for url in ["http://www.site.example\\@other.example/a", "http://www.site.example@other.example/a", "http://www.site.example\\.other.example/a", "http://site.example%2F.other.example/a", "http://site.example\t.other.example/a"] {
            #expect(try cookies(url) == [], "\(url)")
        }
        let item = try JSONDecoder().decode(InspectRequest.Item.self, from: Data(#"{"url":"http://www.site.example\\@other.example/a","kind":"file","cookies":"own=1"}"#.utf8))
        #expect(item.cookies == [])
    }

    @Test(arguments: [
        ("https://www.site.example/watch?token=1#t=5", "https://www.site.example/v.mp4", "https://www.site.example/watch?token=1"),
        ("https://me:pw@www.site.example/watch", "https://www.site.example:443/v.mp4", "https://www.site.example/watch"),
        ("https://www.site.example/watch?token=1", "https://cdn.site.example/v.mp4", "https://www.site.example/"),
        ("https://www.site.example:8443/watch", "https://www.site.example/v.mp4", "https://www.site.example:8443/"),
        ("https://www.site.example/watch?token=1", "http://www.site.example/v.mp4", nil),
        ("http://www.site.example/watch?token=1", "https://www.site.example/v.mp4", "http://www.site.example/"),
        ("http://[::1]:8000/a?b", "http://other.example/", "http://[::1]:8000/"),
        ("about:srcdoc", "https://www.site.example/", nil),
    ] as [(String, String, String?)])
    func thePageIsNamedAsABrowserNamesIt(page: String, url: String, referer: String?) {
        #expect(RequestContext(referrer: page).headers(for: URL(string: url)!)["Referer"] == referer)
    }

    @Test func aRedirectNamesThePageForWhereItLeads() async throws {
        server["/go"] = .init(data: Data(), headers: ["Location": address(Self.other, "/file").absoluteString], status: 302)
        server["/file"] = .init(data: Data(count: 10))
        let page = address(Self.www, "/watch?token=1").absoluteString
        _ = try await Probe.run(address(Self.www, "/go"), context: RequestContext(referrer: page), session: .shared)
        #expect(server.requests.map { $0.headers["referer"] } == [page, address(Self.www, "/").absoluteString])
    }
}
