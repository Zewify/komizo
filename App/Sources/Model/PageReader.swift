import Foundation
import WebKit

/// Loads a web page the way a browser would, offscreen, and looks for something in its HTML.
/// Needed for sites that refuse plain fetches or fill their pages by script (Facebook does both), so a pasted link
/// can be read for its video without the browser extension.
@MainActor
final class PageReader: NSObject, WKNavigationDelegate {
    private let webView: WKWebView
    private var committed = false
    private var finished: ContinuousClock.Instant?
    private var failure: Error?

    /// Facebook tailors its page to the browser: Safari gets progressive H.264 files, Chrome gets the DASH table
    /// (often VP9 or AV1 only). The reader loads as either.
    enum Browser {
        case safari, chrome
        var userAgent: String {
            switch self {
            case .safari: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15"
            case .chrome: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Safari/537.36"
            }
        }
    }

    init(as browser: Browser) {
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .nonPersistent()
        configuration.mediaTypesRequiringUserActionForPlayback = .all
        webView = WKWebView(frame: CGRect(x: 0, y: 0, width: 1280, height: 900), configuration: configuration)
        webView.customUserAgent = browser.userAgent
        super.init()
        webView.navigationDelegate = self
    }

    /// What `find` finds in the page's HTML, as soon as it is there: a page often holds it long before it has finished loading.
    /// nil when the page has loaded, had `settle` to fill itself in, and still does not hold it.
    func read<Found: Sendable>(_ url: URL, settle: Duration = .seconds(4), timeout: Duration = .seconds(20),
                               find: @escaping @Sendable (String) -> Found?) async throws -> Found? {
        defer { webView.stopLoading() }
        let clock = ContinuousClock(), started = clock.now
        var elements = 0
        webView.load(URLRequest(url: url))
        while true {
            try await Task.sleep(for: .milliseconds(100))
            let settled = finished.map { clock.now - $0 >= settle } ?? false
            let last = settled || failure != nil || clock.now - started >= timeout
            // The HTML is megabytes, so it is only fetched when the page has grown.
            if committed, let count = try? await webView.evaluateJavaScript("document.readyState === 'loading' ? 0 : document.getElementsByTagName('*').length") as? Int,
               count != elements || last, let html = try? await webView.evaluateJavaScript("document.documentElement.outerHTML") as? String {
                elements = count
                if let found = await Task.detached(operation: { find(html) }).value { return found }
            }
            if settled { return nil }
            if let failure { throw failure }
            if last { throw PageReadError.timedOut }
        }
    }

    enum PageReadError: Error, LocalizedError {
        case timedOut
        var errorDescription: String? {
            switch self {
            case .timedOut: "The page took too long to load."
            }
        }
    }

    func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
        committed = true
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        finished = .now
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        failure = error
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        failure = error
    }
}
