import Foundation
import KomizoCore

#if DEBUG
extension AppModel {
    /// Puts a fake catch in the panel for UI checks: `-KomizoShow catch|finding|refused`.
    func debugInjectCatch(_ state: String = "catch") {
        let incoming = IncomingDownload(url: "https://example.com/files/Example%20Archive.zip", filename: "Example Archive.zip", referrer: "https://example.com/")
        var pending = PendingCatch(incoming: incoming, media: false, name: "Example Archive.zip", folder: folder)
        pending.probe = ProbeResult(finalURL: URL(string: incoming.url)!, size: 734_003_200, acceptsRanges: true, validator: nil,
                                    suggestedName: "Example Archive.zip", contentType: "application/zip")
        if state != "catch" { pending.probe = nil }
        if state == "finding" { pending.stage = .finding }
        if state == "refused" { pending.stage = .refused("Komizo could not reach the file: the site did not allow it.") }
        appendPendingForDebugging(pending)
    }
}
#endif
