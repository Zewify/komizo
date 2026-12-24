# Komizo

A free Mac download manager in the mould of Internet Download Manager, by Zewify: a browser extension hands downloads to the app, which fetches them over several connections, resumes them, queues them, and grabs video from pages.
Free and published from zewify.com (owner's decision, 2026-10-14): no Pro tier, no Mac App Store edition, one build with everything in it.
Named Komizo on 2026-10-17 (Greek κομίζω, "I carry, I bring home"), the owner's pick. It was Haul until 0.2.1, renamed because another free Mac download manager called Haul (github.com/sibiraj-s/haul) had launched on 2026-10-01, and Downhaul for 0.3.0 only. The design and plan docs below, and the release notes up to 0.3.0, keep the names of their day. A desk search found no app or project called Komizo (Komiko, a sales tool, is close; the owner accepted that); the owner chose no lawyer's clearance search (free, not promoted). Old `zewify.com/haul/` and `/downhaul/` links and both old install commands redirect to Komizo's, and the installer removes an old Haul.app or Downhaul.app.
Design: `docs/superpowers/specs/2026-10-13-haul-design.md`. Plan: `docs/superpowers/plans/2026-10-13-haul.md`. Launch work: `docs/launch-checklist.md`.

## Layout

- `Core/` — the `KomizoCore` package: the model and library, filenames, the probe, the segment planner, the part file, `DownloadTask`, `DownloadEngine` (the queue), the local `ExtensionServer`, streams (`HLS`, `DASHManifest`, `StreamPlan`, `SegmentDownloader`, `StreamRuns`, `StreamTask`), DASH joining (`DashTask`, `Muxer`), the Facebook page parser. Foundation, Network and AVFoundation only; no AppKit.
- `App/` — the SwiftUI app: `Model/AppModel.swift` (library, engine, server delegate, catches), `UI/` (main window, rows, segment map, catch panel, settings, Pro, menu bar).
- `Extension/` — the WebExtension shared by Chrome (load unpacked) and Safari (packaged by the `KomizoSafari` target): `background.js` (module service worker), `content.js`, popup, options, `lib/` (pure logic, node-tested), `icons/`.
- `SafariExtension/` — the Safari app extension's handler and Info.plist.
- `AppTests/` — app-hosted tests. `scripts/` — build, test, install, icon, screenshots, the Chrome end-to-end.
- `project.yml` — XcodeGen spec. The `.xcodeproj` is generated and gitignored; never edit or commit it.

## Commands

- `./scripts/test.sh` — core package, extension logic (`node --test`), then hosted tests. Silent on success; the exit code is the verdict. Run before every commit.
- `./scripts/build.sh [Debug|Release]` — generates the project and builds; prints the app path.
- `./scripts/install-local.sh` — Release build into `/Applications/Komizo.app`, then launches it.
- `KOMIZO_CHROME=<chrome-for-testing> node scripts/e2e-chrome.mjs <page-url> <file-name>` — the Chrome end-to-end against a running Komizo (see the script's header).
- `KOMIZO_CHROME=<chrome-for-testing> node scripts/e2e-media.mjs <page-url> [seconds]` — the grabber end-to-end: opens a page in a throwaway Chrome, prints what the sniffer found, grabs it, and waits for the file. Needs a running Komizo.
- `swift scripts/make-icon.swift App/Resources/Assets.xcassets/AppIcon.appiconset Extension/icons` — re-renders the icons.
- `swift scripts/window-shot.swift <dir> <prefix>` — screenshots every Komizo window.

## Rules that are not obvious

- **There is no paywall.** `Limits` (32 connections, 8 downloads at a time) are the engine's own ceilings. The Pro tier, licences, `licensetool`, the `FeatureGate` and the store/direct editions were removed on 2026-10-14 when the owner made Komizo free; the server's `features.media` field stays `true` so the extension's check keeps working.
- **The extension talks to the app over `127.0.0.1:48512`**, never native messaging. Every write needs an `Origin` with an extension scheme plus the bearer token issued at pairing; `/status` is open. Pairing is an `NSAlert` the user approves once per browser.
- **The engine claims a download's name at `add`** (`Filename.available` plus an empty part file), so two downloads of one name never share a part file. The task re-probes on every start; a changed validator or size restarts from zero, once.
- **`HTTPStream` has flow control**: at most about 1 MiB waits unread per connection; past that the data task is suspended until the reader acknowledges chunks (`consumed`), so a slow reader slows the socket instead of filling memory.
- **The speed limit is one `SpeedLimiter` for the whole engine** (`DownloadEngine.speedLimit`, from `Settings.effectiveSpeedLimit`; `limitSpeed` and `speedLimit` are kept apart so the menu toggles without losing the number). Readers spend bytes in 64 KB slices *before* writing them (`DownloadTask.write`, `MediaFetcher`); a token bucket with a quarter second of credit and debt makes the waits. Suspending the socket alone did not hold the cap: the kernel buffer kept filling and arrived as one multi-megabyte chunk, a 7 MB/s burst under a 2 MB/s cap (measured 2026-10-17). A cap change releases every wait at once. Engine tests that need downloads in flight hold them with `speedLimit = SpeedLimiter.minimum` rather than a slow test server, which raced on a busy machine.
- **Settings opens through SwiftUI's `openSettings`**, lent to `WindowManager` by the menu bar icon; the `showSettingsWindow:` action does nothing for a SwiftUI Settings scene on current macOS and left the menu's Settings… dead until 2026-10-17.
- **Rebalancing** happens in `DownloadTask.fetchLoop`: when a segment finishes, the largest remaining range over 2 MiB is split and its tail given to the idle connection; a worker stops writing at its (possibly shortened) end.
- **The library is saved every second while anything runs** (`AppModel.start`), and at once on every change, so a crash loses at most a second of segment state.
- **Google Chrome 137+ ignores `--load-extension`**; the end-to-end uses Chrome for Testing. Users load the extension unpacked, for good: the owner chose no Chrome Web Store (2026-10-17). The release zip holds `Komizo.app` and `Extension/` side by side (`scripts/package.sh`, tests left out), and `scripts/install.sh` puts the extension in `~/Library/Application Support/Komizo/Extension`, swapped in place like the app, so Chrome's unpacked entry keeps its path across updates and only needs a reload. It is never put inside the app bundle, which is signed. Settings → Browser shows the path and copies it (`Format.extensionFolder`).
- **Chrome lists an idle extension worker nowhere**; the e2e finds Komizo's id through `chrome://extensions` and talks to the background through the popup page.
- **Safari needs the extension turned on** in Safari → Settings → Extensions; an ad-hoc build needs "Allow unsigned extensions" in the Develop menu, each Safari launch.
- **The grabber sees two kinds of thing.** The sniffer (`webRequest`) records media responses: HLS playlists (`hls`), DASH manifests (`mpd`) and plain media files (`file`), with chunk parameters (`bytestart`, `byteend`, `range`) stripped so a file fetched in pieces is one item; the page scan (`KomizoMedia.findInPage`, asked through the content script) pulls muxed progressive URLs out of the page's own scripts (Facebook's `browser_native_hd_url`/`sd_url`) and plain `<video>` sources.
- **A tab's list of sniffed files is dropped when its content script reports a new document** (`loaded`), not on the browser's 'loading' status: Chrome sends that as well when a page only changes its own address (`pushState`), and opening a video from Facebook's feed so lost the video's files, its picture, and "Not playing" stood under a playing video.
  The new page begins with its answer (`responseStart`), because the one before goes on fetching until then.
- **What a page asked for before it changed its own address belongs to the page it was** (`movedAt` in `background.js`, `since` in `popupView`).
  Chrome tells of the change before anything the page asks for next, and a request counts by when it was sent (`first`, `seen`), not answered.
  Such a video stays in the list as "From the page before", saved under the site's name only; it is the main video only on proof: the address on screen, the id Facebook gives the player, or pieces of its stream still being fetched (`used`).
  Its length alone is no proof, nor is being the only one there.
  A player that goes on through the change with everything already loaded is so not recognised, and the list opens.
- **The popup lists the stream, not its pieces** (`KomizoMedia.tidyMedia`): once a tab has a playlist or manifest, plain files from that stream's host are its segments and are hidden; a master playlist is read once (`hlsChildren`) so its variant and audio playlists are hidden; ad-network hosts (`AD_HOSTS`) are never listed. The per-tab list keeps 30 items and evicts plain files first (`recordMedia`), because a player fetches hundreds of segments and they once pushed the `.mpd` itself out.
- **Streams, HLS or DASH, resolve to a `StreamPlan`** (`StreamSource.plan`): a video track and, when the site keeps sound apart, an audio track. HLS takes the highest-bandwidth variant and its group's default `EXT-X-MEDIA TYPE=AUDIO` rendition (TED does this; before 2026-10-17 Komizo saved such streams silent); `EXT-X-BYTERANGE` segments are fetched as ranges. `DASHManifest` reads any site's MPD: `SegmentTemplate` (`$Number$`/`$Time$`, `SegmentTimeline`), `SegmentList` and `SegmentBase`, the longest period, H.264 over HEVC over AV1, VP9 and WebM skipped. `StreamTask` saves one track straight into the download's part file, or two into `<name> (video).komizopart` and `(audio).komizopart` one after the other (`mediaTrack` says which, for resume) and joins them with `Muxer`.
- **Every download has part names of its own**: a stream's are its whole name plus " (video)", " (audio)" or " (clips)", since what follows a dot may be all that tells two apart ("Lesson 1.5", "Lesson 1.6"), and `claimName` refuses a name whose parts another unfinished download holds.
  0.5.1 cut the name at its last dot; a stream it left half done under such a name starts again once, its old parts removed (`clearFormerParts`).
- **Numbers a site sends are bounded before they are added up or used as an index**, or added up in a `Double` or with `&+`: in a playlist, a manifest, an MP4 box and a header alike.
  A manifest's list ends at 200,000 pieces, and taking a file's clips apart stops when the download is paused or cancelled.
- **A stream can be several clips one after another** (`#EXT-X-DISCONTINUITY`: TED puts its intro before each talk), each with its own clock.
  Written as one file and joined in one go, it lost the end of the last clip: 3.5 s of every TED talk, up to and including 0.5.1.
  `StreamTrack.breaks` says where a clip begins, `SegmentDownloader` notes the byte it begins at (`Download.mediaRuns`, for resume), `StreamRuns` cuts the part file there and `Muxer` puts the clips one after another, picture and sound of each starting together.
  The tag alone proves nothing, nor does an init segment under another address (a signed link): a clip whose clock simply goes on is no new clip, and such a stream is saved as one file, because a cut costs a moment of sound.
  The clock is read from the packets at the cut in `.ts`, and from the fragments' own times in fMP4 (`MP4Fragments`), because macOS's own duration of such a file is not to be trusted.
  An init segment is written only where its bytes change; a clip that needs the one before gets it when it is cut out.
  AVFoundation passes over what it cannot read without a word, HEVC in `.ts` for one, so `Muxer` refuses a clip that holds more than it sees: the whole `.ts` is kept then, and separate tracks fail with both parts kept.
  A stream of several clips is saved as `.mp4`; cutting needs its size free on the disk once more while it is joined, in `<name> (clips).komizopart`, which goes with the download like its other parts.
  An unfinished download from 0.5.1 has no `mediaRuns`: a track already past a break starts again from its beginning.
- **The popup shows videos, not files** (2026-12-24, the owner's pick after nine rows for three videos): the one being watched on top with one button, the rest behind a closed "Other videos" line.
  `KomizoMedia.popupView` makes both from the sniffed items, and is the place to change what the popup says; `popup.js` only draws it.
  `groupVideos` puts the files of one video together: Facebook by the video and asset ids in `efg`, others only on strong evidence (`sameVideo`, `namedAsSizes`), because a close length alone once hid one clip behind another and saved the wrong one.
  A file a `<video>` plays by its own address is never merged with another size.
  Two files that cannot be told apart stay two rows.
  A sound track goes with a silent picture of its length and is then no row; a sound beside a video that has its own is.
  `chooseMain` picks what is on screen: `frameVideos` in `background.js` reports every visible `<video>`, shadow DOM and frames included, and `rankPlaying` orders them playing, not looping, unmuted, biggest.
  The page's address counts only when nothing on screen contradicts it, because Facebook's address lags behind its feed; with nothing to go by the popup does not guess and opens the list.
  Facebook marks each player with its video's id (`data-video-id`), which settles which video it plays, also when none of its files was seen.
  A length on screen is matched to the closest file, within half a second (`mayBe`, `groupOf`); when another file fits as well, the main video is `unsure`, the popup says so and opens the list.
  Two allowances, each from a real page: a `blob:` player may round its length up to a whole second (Bilibili says 314 for 313.366), and a stream's stated shape is its biggest version's or just 16:9, so it ranks streams but never rules one out (Mux's test stream at 320×184).
  Every page state met so far is a row of the `PAGES` table in `media.test.js`: add the page there before changing a matching rule.
- **The popup loads nothing from the network** (no `poster`, no `og:image`): pictures are a frame drawn in the page or a crop of the visible tab, and the policy in `popup.html` (`img-src 'self' data:`) refuses anything else.
- **A request Komizo makes carries the cookies the browser itself would send with it, and no others.**
  The extension decides which cookies (`KomizoRequest.browserCookies`, through `cookiesFor`): those in the `Cookie` header Chrome was seen to send (`sentCookies`, from `onSendHeaders`), which also gets sister hosts and blocked third-party cookies right.
  A cookie there counts by name and value together.
  One whose value is another by now is taken as it is now only when the site's own page alone asked (`askerOf`: a request of a frame never counts as the page's), else as it was sent, for that host alone.
  Without that header (Safari, an address only named in the page's text) it is all of them within one site, proven by a cookie both hosts share, else none.
  Safari reports an unmarked cookie as `no_restriction`, so the mark is not used there; a signed-in video on a sister host that shares no cookie, or in a player embedded in another site or a frame, is refused in Safari.
  An address the user picked (a real click on a link, the context menu) gets what a click in the browser brings along (`clickedCookies`): from another site's page, not the `SameSite=Strict` cookies.
  A click by a script is left to the browser; the download it may start is taken over with the cookies the browser sent, or left with the browser when those were not seen.
  What was seen of a video travels with its copies in the popup (`asked`), because the browser may put the background to sleep, and it forgets, while the popup is open.
- **The app decides where each cookie goes** (`Cookie.goes(to:)`): the extension sends a `jar` with every cookie's domain, host-only flag, path and secure flag, and `RequestContext.headers(for:)` is the only way to a request's headers, for files, sound tracks, playlists, pieces, keys and redirects alike.
  A cookie from an https address never goes over http.
  Within one chain of redirects, cookies once left behind do not come back; a download's later requests ask the final address directly, with that host's own.
- **`Referer` is what a browser sends by default** (`strict-origin-when-cross-origin`, in `RequestContext`): the page's address to its own origin, the origin alone to any other, nothing from https to http.
- **The bare `cookies` header beside the `jar` is for an app that does not read `jar`**: whole files get it, a picture and sound only what both addresses share, streams nothing, so a signed-in stream needs an app that does.
  When only the bare header comes (an older extension, an older library), it is for that address's own host alone, so a stream with pieces on a sister host needs the newer extension.
  It is taken only beside a plainly written address (`Cookie.header`), and the extension spells every address it finds in a page's text the way the browser reads it (`pageItems`).
- **`readPlaylist` sends cookies only when the browser sent them all**, and then follows no redirect; a playlist that wants only some is asked for again from the frame that played it, where the browser picks them.
- **In a private window Komizo does nothing**: no video is listed or read, no download is caught, nothing is sent to the app, and the popup says so.
- **Each frame of the page reports by itself** (`videosInTab`), because `executeScript` over all frames waits for the slowest: one advert frame still loading held TED's popup up for 3 to 16 seconds.
- **The main button takes the sharpest copy with sound that this Mac plays** (`copiesOf`), AV1 included when the app says the Mac decodes it (`features.av1` in `/status`, `VTIsHardwareDecodeSupported`); the copy that plays anywhere is then the first row of the others.
  `MAIN_TAKES_AV1` in `lib/media.js` turns that off in one place.
  An app too old to answer gets the best copy that is not AV1.
  When Komizo refuses a copy (400), the next one is tried, and the popup then says what was taken.
- **The app reads what each item is** (`POST /inspect`, `MediaInspector`): a file's first 256 KB for its `moov` (`MP4Probe`: length, tracks, size, codec, `sidx` for fragmented files), refetching up to 16 MB when a long video's `moov` is cut short (a track past the cut must not read as missing), and a playlist's segment lengths, size and codec.
  It reports live streams and links it cannot open (Dailymotion's one-time `cdndirector` playlist; its `dmxleo` ".m3u8" is an ad schedule).
  Lengths match a `blob:` player to its files: TikTok's largest file was a feed neighbour, Reddit's first stream an ad.
  Bilibili's tracks are `.m4s` files fetched in byte ranges, which the sniffer counts as files when Content-Range gives a total of 1 MB or more.
  Error responses are never recorded.
- **The tested-sites list** is printed twice: the app's toolbar "?" popover (`App/Sources/Model/TestedSites.swift`, `UI/TestedSitesView.swift`) and zewify.com/komizo (the zewify repo's `src/komizo/data.ts`, `testedSites`/`unsupportedSites`). Change both together, and only list a site after a grab of it was checked by its file's tracks and a frame.
- **Names come from the page** (`Filename.displayTitle`): the tab title, or `og:title` when the tab title is only the site's name; first line only, " : " and "/" made dashes (a Reddit title once became "CompetitivePUBG.mp4"), and cut to 150 bytes, because a two-track download's parts add " (video).mp4.komizopart" and a caption once pushed them past 255 bytes, which macOS reports as a permission error.
- **The catch panel opens before anything is known of the download** (`AppModel.open`), because finding it can take seconds: a page has to be read, a site may be slow (measured 2026-12-24: 5 to 6 s for a Facebook page, now about 0.1 s for every kind).
  `find` then looks for at most 25 seconds, since Chrome gives up on the extension's request at 30 and the browser would then download the file as well; only then does `/media` or `/downloads` answer (one with an `id` at once, see below).
  What the user typed or chose is kept (`PendingCatch.name`), Start before it is found starts it when found, and Cancel stops the work.
  The window's close button is Cancel before Start; after it, the window goes and the download carries on into the list, and only a refusal brings the window back.
  Quitting waits for a started download to be found (`settleStarted`), so that it is in the saved list.
  A cancelled request is answered 201 with `cancelled`, so no other copy is tried; a refused one 400, and its reason stays in the window.
  All copies of one click share a `grab` id and so one window; `more` says another follows, `browserKeeps` that the browser downloads it itself when Komizo cannot, which only a download the browser has started can say.
  A clicked link that is refused is opened again as below, and its download then comes back with `browserKeeps`; when the browser cannot take it, the extension says so (`POST /lost`) and the window offers Try Again.
  A refusal of something the browser started by itself (it comes without a page title, `PendingCatch.picked`) leaves no notice, because a page can start any number of those.
- **What was caught is the browser's until the user presses Start** (`hold` and `settle` in `background.js`), so Cancel, closing the window, a refusal, or Komizo quitting leaves the file with the browser.
  A download the browser started waits there, paused, and goes on or is cancelled; one that finished before the pause stays there, and no window opens.
  A clicked link has no download yet, so it is opened again (`openAgain`), marked as given back so that it is not caught again: by its own page and in its own frame (`clickAgain` in `content.js`, only for a link it handed over).
  The extension never opens a tab on an address a page chose, or loads one in a tab: the browser takes that for the user's own doing, `SameSite=Strict` cookies included.
  So a link whose page is gone is only told of in Komizo (`/lost`), and a PDF meant for a new tab opens in the one the link was in, where Back returns.
  Links of one frame go one after the other, each when the site has answered the one before: a page that opens a second file sooner drops the first.
  The browser has it when `onCreated` says so or the tab shows the file (`browserHas`, which watches the request, and knows an address again as https and without its `#`); 30 seconds after the site's answer with neither, `/lost` opens the window and says so.
  That is also what an unanswered "Download multiple files" of Chrome comes to; Allow still saves them all, also later.
  The extension names each one (`id`, which becomes the download's own id), and one question asks about all of them (`POST /decision` with `ids`), because the browser opens six connections to Komizo at most: nothing may hold one per window, so a hand-over with an `id` is answered at once too.
  It is held for 20 seconds at a time, because Chrome ends a worker whose request takes 30, and asked anew when another one joins.
  What it waits for is in the extension's storage, so a slept worker or a restarted browser goes on with it, at the latest with the next 30-second alarm; one that Komizo could not be told of is forgotten after a day.
  What the user sent on purpose, from the popup or the right-click item, is never held: Cancel means nobody downloads it.
  `blob:` and `data:` downloads, and what a form sent (POST), cannot be asked for by address and stay with the browser from the start.
  Safari has no downloads API, so there only clicked links are caught and given back.
  Komizo 0.5.1 does not know `/decision` (404); its Cancel still loses the file.
  Start pressed while the browser is closed, and Komizo then quit before the browser is back, gives a second copy: with nobody to ask, the browser goes on.
- **Streams are read when the catch arrives** (`AppModel.look`), so a protected (`ContentProtection`, `SAMPLE-AES`), live (`type="dynamic"`, or an HLS media playlist with no `EXT-X-ENDLIST` and not `PLAYLIST-TYPE:VOD`; Rumble's 24/7 channels) or unplayable stream is refused at once, in a plain sentence the popup shows, and a DASH manifest whose tracks are each one whole file becomes a `dash` download through the segmented file engine. Vimeo encrypts its streams (CENC, Widevine and PlayReady; checked 2026-10-17), so Vimeo is refused as DRM; saving DRM video is out of scope for good.
- **Checked end to end on 2026-10-17** with `scripts/e2e-media.mjs`, which judges a grab by the new download in Komizo's own library (state, file, `mediaNote`) and presses Start in the catch panel through the AX API (`scripts/press-start.swift`, used by `catch-panel.mjs`), never a Return keystroke, which goes to whatever app is in front. System Events cannot read SwiftUI's button labels (they live in `AXDescription`; its `name` and `description` come back empty or "button"), so it is the wrong tool for checking them; the buttons are labelled. See the round in `docs/launch-checklist.md`.
- **DASH sites are joined natively.** `Extension/lib/media.js` `findDashSets` reads the DASH representations Facebook embeds in every page (`all_video_dash_prefetch_representations`, whole-file URLs, the video id inside each URL's `efg` parameter) as one "video + audio" copy per codec family; `DashTask` downloads the two tracks as ordinary segmented downloads and `Muxer` joins them with an AVFoundation passthrough export (no re-encoding, no ffmpeg). VP9 is listed but never grabbed, because AVFoundation cannot read it. A finished grab is inspected (`MediaInfo`) and a silent file gets `mediaNote`, shown in its row.
- **Facebook serves different video to different browsers.** As Chrome it embeds a DASH table (`all_video_dash_prefetch_representations`), often VP9- or AV1-only, and VP9 in MP4 is what AVFoundation and QuickTime cannot read, so a sniffed track "does not play". As Safari it embeds progressive H.264 720p "HD" and SD files (`browser_native_hd_url`/`sd_url`), listed per video right after that video's `dash_manifest_url?v=<id>`, which is how `FacebookPage.nativePairs` tells them apart. A plain fetch with a browser user agent gets HTTP 400 and the crawler endpoints serve placeholders, so `PageReader` (an offscreen `WKWebView`, Safari agent first, then Chrome) is the only way the app reads a page by itself.
  It looks at the page's HTML while it loads and stops as soon as the video is in it (about 1 s; it once waited out 4 s after the load); the Chrome reading joins in after 2 s, for a page that gives Safari nothing.
  A reel's URL id is the video's own id in these tables; a `/share/` link names none, so only then does the page's first video count.
- **The extension's surest Facebook grab is the page itself**, but the slowest: every Facebook video whose id is known gets a `kind: page` copy (`copiesOf`), counted as 720p and called "Up to 720p", since only the page says which file it offers.
  A copy with an address that is as big and plays here goes before it; the HD file named in the page's text borrows the SD file's sound until Komizo has read that it has its own.
  So the page is read when the video's files are not in the page's text (opened from the feed) and what the player fetched is smaller, VP9, or AV1 without the app's word that this Mac plays it (0.4.3 never says); the app loads the page as Safari and takes the H.264 file, lending the SD file's sound if the HD one is silent (`DashTask` keeps a first part that already has sound). Pasted Facebook links in Add URL take the same path.
- **The menu bar icon is the app icon** (`MenuBarGlyph` in `KomizoApp.swift`), the way TickThock's is: `NSApp.applicationIconImage` cropped to its tile and drawn at 18 points, never a template, so changing the icon changes it too; while anything downloads, a thin blue bar along the tile's bottom edge shows the combined progress.
- **Media is named after the page title** (`Filename.mediaName`), because CDN names are hashes; a `Content-Disposition` name still wins.
- **Debug launch arguments:** `-KomizoShow settings|catch|finding|refused`.
- **A Debug build shares the installed app's sandbox container**, `~/Library/Containers/com.zewify.komizo`, and so its `library.json`.
- zsh has a `log` builtin; use `/usr/bin/log stream --predicate 'subsystem == "com.zewify.komizo"'`.
- Zewify rule: nothing in the app, repo or site may identify the person who builds it (the Developer ID signature on the direct edition is the accepted exception).
