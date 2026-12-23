// How a network response is recognised as a video or stream worth grabbing (direct edition only).
(function (root) {
  const HLS_TYPES = ['application/vnd.apple.mpegurl', 'application/x-mpegurl', 'audio/mpegurl', 'audio/x-mpegurl'];
  const DASH_TYPES = ['application/dash+xml'];
  const SEGMENT_EXTENSIONS = new Set(['ts', 'm4s', 'aac', 'vtt']);
  const SEGMENT_TYPES = ['video/mp2t', 'video/iso.segment'];
  const FILE_EXTENSIONS = new Set(['mp4', 'm4v', 'webm', 'mov', 'mkv', 'm4a', 'mp3', 'flac', 'wav', 'ogg', 'opus']);

  function extensionOf(url) {
    let path;
    try { path = new URL(url).pathname; } catch { return ''; }
    const last = path.slice(path.lastIndexOf('/') + 1);
    const dot = last.lastIndexOf('.');
    return dot < 0 ? '' : last.slice(dot + 1).toLowerCase();
  }

  // The whole length behind a Content-Range ("bytes 0-999/123456"), when the server says it.
  function rangeTotal(contentRange) {
    const m = /\/(\d+)\s*$/.exec(contentRange || '');
    return m ? Number(m[1]) : undefined;
  }

  // A track fetched in pieces is a whole file, not a stream segment, once its total is known and real (Bilibili's .m4s).
  const WHOLE_TRACK_MIN = 1 << 20;

  // 'hls' | 'mpd' | 'file' | null. `response` is { status, range } (its Content-Range), when known.
  function classifyResponse(url, contentType, response = {}) {
    if (response.status >= 400) return null;   // a refused request is not something to offer
    const type = (contentType || '').split(';')[0].trim().toLowerCase();
    const ext = extensionOf(url);
    if (ext === 'm3u8' || HLS_TYPES.includes(type)) return 'hls';
    if (ext === 'mpd' || DASH_TYPES.includes(type)) return 'mpd';
    if (ext === 'm4s' && (rangeTotal(response.range) || 0) >= WHOLE_TRACK_MIN) return 'file';
    if (SEGMENT_EXTENSIONS.has(ext) || SEGMENT_TYPES.includes(type)) return null;
    if (type.startsWith('video/') || type.startsWith('audio/')) return 'file';
    if (FILE_EXTENSIONS.has(ext)) return 'file';
    return null;
  }

  // Facebook and others fetch one file in chunks through query parameters; without them the URL is the whole file.
  const CHUNK_PARAMS = ['bytestart', 'byteend', 'range'];
  function normaliseMediaURL(url) {
    let u;
    try { u = new URL(url); } catch { return url; }
    let changed = false;
    for (const key of CHUNK_PARAMS) if (u.searchParams.has(key)) { u.searchParams.delete(key); changed = true; }
    return changed ? u.toString() : url;
  }

  // Muxed progressive files that a page's own scripts know about (Facebook's HD/SD urls), plus plain <video> sources.
  const PAGE_PATTERNS = [
    { re: /"browser_native_hd_url":"((?:https?:)?(?:\\\/|\/)[^"]+)"/g, unescape: unescapeJSON, native: 'hd' },
    { re: /"browser_native_sd_url":"((?:https?:)?(?:\\\/|\/)[^"]+)"/g, unescape: unescapeJSON, native: 'sd' },
    { re: /<(?:video|source)[^>]+src="(https?:[^"]+\.(?:mp4|webm|m4v|mov)(?:\?[^"]*)?)"/g, unescape: unescapeHTML },
  ];
  function unescapeJSON(text) {
    return text.replace(/\\u([0-9a-fA-F]{4})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16))).replace(/\\\//g, '/');
  }
  function unescapeHTML(text) {
    return text.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');
  }
  function findInPage(html) {
    const found = [];
    const seen = new Set();
    // Facebook lists a video's two files right after that video's manifest, and only the manifest names the video.
    const manifests = [...html.matchAll(/"dash_manifest_url":"[^"]*?v=(\d+)/g)];
    for (const { re, unescape, native } of PAGE_PATTERNS) {
      re.lastIndex = 0;
      const taken = new Set();
      let match;
      while ((match = re.exec(html))) {
        const url = unescape(match[1]);
        if (!/^https?:/.test(url) || seen.has(url)) continue;
        seen.add(url);
        const owner = native && manifests.findLast((m) => m.index < match.index);
        const named = owner && !taken.has(owner) ? { videoId: owner[1], native } : {};   // one of each to a manifest
        taken.add(owner);
        found.push({ url, kind: 'file', ...named });
      }
    }
    return found;
  }

  // The video a page is about, from its URL: /reel/<id>, /watch/?v=<id>, /videos/<id>/.
  function pageVideoId(href) {
    let u;
    try { u = new URL(href); } catch { return null; }
    const v = u.searchParams.get('v');
    if (v && /^\d+$/.test(v)) return v;
    const m = /\/(?:reel|reels|videos)\/(\d+)/.exec(u.pathname);
    return m ? m[1] : null;
  }

  // Facebook embeds every DASH representation of every video on the page, as whole-file URLs, in
  // "all_video_dash_prefetch_representations". Each URL's efg parameter is base64 JSON naming the video, the asset
  // behind every copy of it (progressive files and Instagram's carry only that one), its length and its encoding.
  function decodeEfg(url) {
    try {
      const raw = new URL(url).searchParams.get('efg') || '';
      const text = atob(raw.replace(/=+$/, '').replace(/-/g, '+').replace(/_/g, '/'));
      // Read the ids as text: Facebook ids exceed JavaScript's safe integer range, and JSON.parse would round them.
      const id = /"video_id":\s*"?(\d+)"?/.exec(text);
      const asset = /"xpv_asset_id":\s*"?(\d+)"?/.exec(text);
      const duration = /"duration_s":\s*"?(\d+(?:\.\d+)?)"?/.exec(text);
      const tag = /"vencode_tag":\s*"([^"]*)"/.exec(text);
      return { videoId: id ? id[1] : null, assetId: asset ? asset[1] : null, duration: duration ? Number(duration[1]) : undefined, tag: tag ? tag[1].toLowerCase() : '' };
    } catch { return { videoId: null, assetId: null, tag: '' }; }
  }
  function balancedArray(text, start) {
    let depth = 0, inString = false, escaped = false;
    for (let i = start; i < text.length; i++) {
      const c = text[i];
      if (inString) { if (escaped) escaped = false; else if (c === '\\') escaped = true; else if (c === '"') inString = false; continue; }
      if (c === '"') inString = true;
      else if (c === '[') depth++;
      else if (c === ']') { depth--; if (depth === 0) return text.slice(start, i + 1); }
    }
    return null;
  }
  // H.264 and HEVC play on every Mac Komizo runs on; AV1 only on newer ones. null: VP9 and the rest, which cannot be
  // joined into an MP4 on a Mac.
  function codecFamily(codec) {
    const c = (codec || '').toLowerCase();
    if (c.startsWith('avc1') || c.startsWith('avc3')) return 'H.264';
    if (c.startsWith('hvc1') || c.startsWith('hev1')) return 'HEVC';
    if (c.startsWith('av01')) return 'AV1';
    return null;
  }
  function findDashSets(html) {
    const key = '"all_video_dash_prefetch_representations":';
    const byVideo = new Map();
    let from = 0;
    while (true) {
      const at = html.indexOf(key, from);
      if (at < 0) break;
      from = at + key.length;
      const raw = balancedArray(html, from);
      if (!raw) continue;
      let sets;
      try { sets = JSON.parse(raw); } catch { continue; }
      for (const set of sets) {
        for (const rep of set.representations || []) {
          if (!rep.base_url || !rep.mime_type) continue;
          const url = String(rep.base_url).replace(/\\\//g, '/').replace(/\\u0025/gi, '%');
          const { videoId, duration } = decodeEfg(url);
          if (!videoId) continue;
          const entry = byVideo.get(videoId) || { video: [], audio: [], duration };
          (rep.mime_type.startsWith('audio/') ? entry.audio : entry.video).push({ url, codecs: rep.codecs, width: rep.width, height: rep.height, bandwidth: rep.bandwidth });
          byVideo.set(videoId, entry);
        }
      }
    }
    return itemsFor(byVideo);
  }

  // One item per codec family per video, with the biggest picture and the loudest audio. VP9 is listed too: it cannot be
  // grabbed, but it says how long and how big the video is.
  function itemsFor(byVideo) {
    const items = [];
    for (const [videoId, entry] of byVideo) {
      if (!entry.video.length || !entry.audio.length) continue;
      const audio = entry.audio.slice().sort((a, b) => b.bandwidth - a.bandwidth)[0];
      const families = new Map();
      for (const v of entry.video) {
        const family = codecFamily(v.codecs);
        const best = families.get(family);
        if (!best || v.height > best.height || (v.height === best.height && v.bandwidth > best.bandwidth)) families.set(family, v);
      }
      for (const v of [...families.values()].sort((a, b) => codecRank(b.codecs) - codecRank(a.codecs))) {
        items.push({ kind: 'dash', videoId, url: v.url, audioUrl: audio.url, duration: entry.duration, width: v.width, height: v.height, codec: v.codecs });
      }
    }
    return items;
  }
  const codecRank = (codec) => ['AV1', 'HEVC', 'H.264'].indexOf(codecFamily(codec));

  // On a Facebook video page the surest grab is to let Komizo read the page itself as Safari would: Facebook then
  // offers a progressive H.264 file, while Chrome is served VP9 or AV1 tracks a Mac may not play.
  function isFacebook(tabUrl) {
    const host = hostOf(tabUrl);
    return host === 'facebook.com' || host.endsWith('.facebook.com');
  }
  function pageReaderItem(tabUrl) {
    const videoId = isFacebook(tabUrl) ? pageVideoId(tabUrl) : null;
    return videoId ? { kind: 'page', url: tabUrl, videoId } : null;
  }

  // A DASH manifest (Facebook's dash_mpd_debug.mpd?v=<id>, fetched with the user's session) for one video.
  function parseMPD(xml, videoId) {
    if (!/<MPD[\s>]/.test(xml)) return [];
    const attrs = (tag) => Object.fromEntries([...tag.matchAll(/(\w+)="([^"]*)"/g)].map((m) => [m[1], m[2]]));
    const durationMatch = /mediaPresentationDuration="PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?"/.exec(xml);
    const duration = durationMatch ? (Number(durationMatch[1] || 0) * 3600 + Number(durationMatch[2] || 0) * 60 + Number(durationMatch[3] || 0)) : undefined;
    const entry = { video: [], audio: [], duration };
    for (const set of xml.matchAll(/<AdaptationSet([^>]*)>([\s\S]*?)<\/AdaptationSet>/g)) {
      const setMime = attrs(set[1]).mimeType || '';
      for (const rep of set[2].matchAll(/<Representation([^>]*)>([\s\S]*?)<\/Representation>/g)) {
        const a = attrs(rep[1]);
        const base = /<BaseURL>([^<]+)<\/BaseURL>/.exec(rep[2]);
        if (!base) continue;
        const mime = a.mimeType || setMime;
        const item = { url: unescapeHTML(base[1].trim()), codecs: a.codecs, width: Number(a.width || 0), height: Number(a.height || 0), bandwidth: Number(a.bandwidth || 0) };
        (mime.startsWith('audio/') ? entry.audio : entry.video).push(item);
      }
    }
    return itemsFor(new Map([[videoId, entry]]));
  }

  // The playlists a master playlist points at (its variants and separate audio), so the popup lists the master alone.
  function hlsChildren(text, base) {
    const lines = String(text || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    if (!lines[0] || !lines[0].startsWith('#EXTM3U')) return [];
    const resolve = (uri) => { try { return normaliseMediaURL(new URL(uri, base).toString()); } catch { return null; } };
    const children = [];
    let variantNext = false;
    for (const line of lines) {
      if (line.startsWith('#EXT-X-STREAM-INF:')) { variantNext = true; continue; }
      const uri = /^#EXT-X-(?:MEDIA|I-FRAME-STREAM-INF):.*\bURI="([^"]+)"/.exec(line);
      if (uri) { const url = resolve(uri[1]); if (url) children.push(url); continue; }
      if (line.startsWith('#')) continue;
      if (variantNext) { const url = resolve(line); if (url) children.push(url); variantNext = false; }
    }
    return children;
  }

  // Video ads play through a page's own player and show up beside the real stream; these networks never carry it.
  const AD_HOSTS = ['doubleclick.net', '2mdn.net', 'googlesyndication.com', 'googleadservices.com', 'imasdk.googleapis.com', 'innity.net',
    'adnxs.com', 'amazon-adsystem.com', 'springserve.com', 'spotxchange.com', 'teads.tv', 'moatads.com', 'serving-sys.com', 'adsrvr.org',
    'pubmatic.com', 'rubiconproject.com', 'smartadserver.com', 'criteo.com', 'taboola.com', 'outbrain.com', 'yieldmo.com', 'flashtalking.com',
    'viously.com', 'gvt1.com'];
  function hostOf(url) { try { return new URL(url).host.toLowerCase(); } catch { return ''; } }
  function isAdHost(url) {
    const host = hostOf(url);
    return AD_HOSTS.some((ad) => host === ad || host.endsWith('.' + ad));
  }

  // MARK: A page that changes its own address

  /// Whether an address is still the same page's: an anchor, or a tracking parameter less, makes no other page.
  function samePage(from, to) {
    const bare = (address) => {
      const url = new URL(address);
      if (!/^#[!/]/.test(url.hash)) url.hash = '';   // those are how some sites name their pages
      for (const key of [...url.searchParams.keys()]) if (/^(utm_.+|.*clid|igsh.*|mibextid|rdid|share_url|si)$/.test(key)) url.searchParams.delete(key);
      return url.href;
    };
    try { return bare(from) === bare(to); } catch { return false; }
  }

  /// Whether an address is a piece of a stream: it lies in the folder of its playlist, or of a playlist that one names.
  function isPieceOf(url, item) {
    return isStream(item) && [item.url, ...(item.children || [])].some((list) => {
      const { folder } = placeOf(list), place = placeOf(url);
      return folder !== `${place.host}/` && (place.host + place.path).startsWith(folder) && normaliseMediaURL(url) !== list;
    });
  }

  /// When the page last asked for an item, its pieces included.
  const lastUse = (i) => (i.seen === undefined ? undefined : Math.max(i.seen, i.used || 0));

  // What the popup lists of what the sniffer saw: no ads; when a page streams, the stream and not its pieces
  // (segments on the stream's own host, the variant playlists of a master). `since` as in `popupView`.
  function tidyMedia(items, since) {
    const kept = (items || []).filter((i) => !isAdHost(i.url));
    const streams = kept.filter((i) => i.kind === 'hls' || i.kind === 'mpd');
    if (!streams.length) return kept;
    const before = (i) => lastUse(i) < since;
    const children = new Set(streams.flatMap((i) => i.children || []));
    return kept.filter((i) => {
      if (i.kind === 'file') return !streams.some((s) => hostOf(s.url) === hostOf(i.url) && (!before(s) || before(i)));
      if (i.kind === 'hls') return !children.has(i.url);
      return true;
    });
  }

  // Adds a sniffed item, keeping at most `cap`: a busy player fetches hundreds of pieces, and they must never push
  // the stream itself out, so the oldest plain file goes first.
  function recordMedia(list, item, cap = 30) {
    const known = list.findIndex((i) => i.url === item.url);
    if (known >= 0) {
      // Fetched again: the player is on it now, so it counts as the newest.
      const [again] = list.splice(known, 1);
      const sent = (item.sent || '').length > (again.sent || '').length ? { sent: item.sent } : {};   // the most the browser sent it
      list.push(Object.assign(again, sent, { seen: Math.max(again.seen || 0, item.seen || 0), from: [...new Set([...(again.from || []), ...(item.from || [])])] }));
      return false;
    }
    list.push(item);
    while (list.length > cap) {
      const index = list.findIndex((i) => i.kind === 'file');
      list.splice(index < 0 ? 0 : index, 1);
    }
    return true;
  }

  function clock(seconds) {
    const s = Math.round(seconds);
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = String(s % 60).padStart(2, '0');
    return h ? `${h}:${String(m).padStart(2, '0')}:${r}` : `${m}:${r}`;
  }

  // The tab's title, unless it is only the site's name ("X", "Instagram", "Facebook"): then the page's og:title, or
  // failing that its first heading with the site's name after it (a signed-in Facebook reel offers only "Quiet Wolf").
  function bestTitle(tabTitle, ogTitle, heading) {
    const isBare = (title) => !/\s/.test(title.replace(/\s*[-|·]\s*[^-|·]+$/, '').trim());
    // Facebook puts "378K views · 6.3K reactions | " before a video's own title.
    const named = (title) => (title || '').trim().replace(/^[\d.,]+[KMB]? (?:views|reactions|comments|shares)(?: · [\d.,]+[KMB]? \w+)* \| /i, '');
    const full = named(tabTitle), og = named(ogTitle), head = (heading || '').trim();
    const uncounted = full.replace(/^\(\d+\+?\)\s*/, '');   // "(3) Facebook": three unread notifications
    const bare = isBare(uncounted), tab = bare ? uncounted : full;
    if (!bare) return tab || og;
    if (og.length > tab.length) return og;
    if (head && head.toLowerCase() !== tab.toLowerCase()) return tab ? `${head} - ${tab}` : head;
    return tab || og;
  }

  // MARK: From files to videos

  /// Whether the main button takes an AV1 copy when that is the sharpest and this Mac plays it. AV1 is sharper on
  /// Facebook but plays only on newer Macs; the copy that plays anywhere is then the first of the other rows.
  /// false: the main button always takes the copy that plays anywhere.
  const MAIN_TAKES_AV1 = true;

  const isStream = (i) => i.kind === 'hls' || i.kind === 'mpd';
  const isSilent = (i) => i.kind === 'file' && i.video === true && i.audio === false;
  const isSound = (i) => i.kind === 'file' && i.video !== true && (i.audio === true || /^audio\//.test(i.contentType || ''));
  const shape = (i) => (i.width && i.height ? i.width / i.height : 0);
  const sameShape = (a, b) => !!shape(a) && !!shape(b) && Math.abs(shape(a) - shape(b)) < 0.02 * shape(a);
  function placeOf(url) {
    try {
      const u = new URL(url);
      const [, folder, name] = /^(.*\/|)([^/]*)$/.exec(u.pathname.replace(/\/$/, ''));
      return { host: u.host, path: u.pathname, folder: u.host + folder, name };
    } catch { return { host: '', path: url, folder: '', name: url }; }
  }

  // What the address itself says about a file: which video it is a copy of, how long, and how it is encoded.
  function withAddress(item) {
    const efg = decodeEfg(item.url);
    const codec = /vp9/.test(efg.tag) ? 'vp09' : /h264/.test(efg.tag) ? 'avc1' : /av1/.test(efg.tag) ? 'av01' : undefined;
    const known = { ...item, videoId: item.videoId || efg.videoId, assetId: efg.assetId, duration: item.duration || efg.duration, codec: item.codec || codec };
    known.tagged = Number(/_(\d{3,4})p$/.exec(efg.tag)?.[1]) || undefined;
    known.rough = (item.kind === 'dash' || !item.duration) && Number.isInteger(known.duration);   // whole seconds, cut short
    if (/audio/.test(efg.tag) && item.kind === 'file' && item.audio == null) Object.assign(known, { video: false, audio: true });
    return known;
  }

  // true or false when the ids settle it, null when they do not.
  function sameId(a, b) {
    for (const key of ['assetId', 'videoId']) if (a[key] && b[key]) return a[key] === b[key];
    return null;
  }

  const apart = (a, b) => (a.duration && b.duration ? Math.abs(a.duration - b.duration) : null);
  const sameSize = (a, b) => a.width === b.width && a.height === b.height;
  /// The sounds that could be this video's: a track's length differs from its picture's by a fraction of a second.
  const fitting = (item, sounds) => sounds.filter((s) => sameId(item, s) ?? (apart(item, s) ?? 2) <= 1);

  /// Whether two files are copies of one video. Two that cannot be told apart stay two, so neither is hidden behind the
  /// other: a length that is only close, or one name pattern, is not enough. `direct` holds the addresses the page's
  /// <video> elements play themselves.
  function sameVideo(a, b, sounds, direct = new Set()) {
    const byId = sameId(a, b);
    if (byId !== null) return byId;
    if (normaliseMediaURL(a.url) === normaliseMediaURL(b.url)) return true;
    const off = apart(a, b);
    const [pa, pb] = [placeOf(a.url), placeOf(b.url)];
    // One file or stream under two signed links, or one file on two mirror servers; get.php?id=1 and ?id=2 are not. A
    // stream Komizo could not open has no length to compare.
    if (a.kind === b.kind && pa.path === pb.path && (pa.host === pb.host || !isStream(a))) {
      const alike = off !== null && off < 0.05 && sameSize(a, b) && a.codec === b.codec;
      return isStream(a) ? off === null || alike : alike && !!a.size && a.size === b.size;
    }
    // Sizes of one picture whose sound comes apart (Bilibili's <id>-1-30080.m4s, Reddit's DASH_720.mp4). A player joins
    // those itself, so a file the page plays by its own address is a video of its own.
    return isSilent(a) && isSilent(b) && off !== null && off <= 0.15 && sameShape(a, b) && !(sameSize(a, b) && a.codec === b.codec)
      && ![a, b].some((i) => direct.has(normaliseMediaURL(i.url))) && namedAsSizes(a, b, fitting(a, sounds));
  }

  /// Whether two addresses name sizes of one picture: they differ only in numbers, and either those numbers are the sizes
  /// themselves (/360/v.mp4), or every sound of that length begins the way both do and then goes its own way. 101.mp4 and
  /// 102.mp4 begin with nothing in common, and a101-sound.mp4 is a101's alone. Two sounds may well be two videos, and so
  /// may two servers, unless the beginning holds an id.
  function namedAsSizes(a, b, sounds) {
    const [pa, pb] = [placeOf(a.url), placeOf(b.url)], places = sounds.map((s) => placeOf(s.url));
    if (!places.length || pa.path.replace(/\d+/g, '#') !== pb.path.replace(/\d+/g, '#')) return false;
    const parts = (place) => place.path.split(/(\d+)/);
    const [na, nb] = [parts(pa), parts(pb)], at = na.findIndex((part, i) => part !== nb[i]);
    const shared = na.slice(0, at).join(''), start = shared.slice(shared.lastIndexOf('/') + 1);
    const isSize = (number, item) => Math.abs(number - side(item)) <= 0.02 * side(item);
    const named = start && places.every((s) => s.path.startsWith(shared) && ![na[at], nb[at]].includes(parts(s)[at]));
    if (named && /\d{5}/.test(start)) return true;
    return places.length === 1 && pa.host === pb.host && (named || (isSize(na[at], a) && isSize(nb[at], b)));
  }

  /// The videos behind a page's files: every copy of one video together, with the sound tracks that fit it. A sound
  /// that fits no silent picture stands alone: a video with its own sound does not need it.
  function groupVideos(items, playing) {
    const direct = new Set((playing || []).filter((v) => /^https?:/.test(v.src || '')).map((v) => normaliseMediaURL(v.src)));
    const known = (items || []).map(withAddress);
    const sounds = known.filter(isSound);
    let groups = [];
    // Files with a length first, so that one without cannot tie two different videos together.
    for (const item of known.filter((i) => !isSound(i)).sort((a, b) => !a.duration - !b.duration)) {
      const same = groups.filter((g) => g.items.some((i) => sameVideo(i, item, sounds, direct)));
      const joined = item.videoId || item.assetId || same.length < 2 ? same : [];
      groups = groups.filter((g) => !joined.includes(g)).concat({ items: joined.flatMap((g) => g.items).concat(item), sounds: [] });
    }
    for (const g of groups) describeGroup(g);
    const alone = [];
    for (const sound of sounds) {
      const homes = groups.filter((g) => sameId(g, sound) ?? (g.items.some(isSilent) && fitting(g, [sound]).length > 0));
      for (const g of homes) g.sounds.push(sound);
      if (!homes.length && !alone.some((g) => sameVideo(g.items[0], sound, sounds))) alone.push(describeGroup({ items: [sound], sounds: [], sound: true }));
    }
    return groups.concat(alone);
  }

  function describeGroup(g) {
    for (const key of ['videoId', 'assetId']) g[key] = g.items.map((i) => i[key]).find(Boolean) || null;
    // A length read from a file beats the whole seconds an address gives.
    const measured = g.items.filter((i) => i.duration).sort((a, b) => !!a.rough - !!b.rough)[0] || {};
    g.duration = measured.duration;
    g.rough = measured.rough;
    g.seen = Math.max(0, ...g.items.map((i) => i.seen || 0));
    return g;
  }

  // What can be grabbed of a video, best first: with sound before without, what this Mac plays before what it does
  // not, then the bigger picture, then the codec more players know.
  function copiesOf(group, { av1, tabUrl } = {}) {
    const copies = [];
    for (const item of group.items) {
      if (item.live || item.error) continue;
      if (item.kind === 'dash') { if (codecFamily(item.codec)) copies.push({ ...item, audio: true }); continue; }
      // A bare VP9 picture cannot be joined with its sound, nor played.
      if (item.kind === 'page' || (isSilent(item) && item.codec && !codecFamily(item.codec))) continue;
      // Facebook's bigger file has now and then no sound: until that is known, the smaller one lends its own, which Komizo
      // then needs only for that.
      const lender = item.native === 'hd' && item.audio !== true && group.items.find((i) => i.native === 'sd' && i.audio !== false);
      const sound = (isSilent(item) && soundFor(item, group.sounds)) || lender;
      copies.push(sound ? { ...item, kind: 'dash', audioUrl: sound.url, audio: true } : item);
    }
    // Komizo can read a Facebook video's own page as Safari would, which is offered H.264 at up to 720p.
    if (isFacebook(tabUrl) && group.videoId) {
      const named = group.items.find((i) => i.kind === 'page');
      const big = group.items.filter((i) => i.kind === 'dash').sort((a, b) => side(b) - side(a))[0];
      const scale = big && side(big) ? Math.min(1, 720 / side(big)) : 0;
      copies.push({ kind: 'page', url: named ? named.url : `https://www.facebook.com/reel/${group.videoId}`, videoId: group.videoId,
        width: scale ? Math.round(big.width * scale) : 720, height: scale ? Math.round(big.height * scale) : 720, audio: true });
    }
    // The file on the page Safari gets is the one named here as well, and reading a page takes a second or more, so the
    // page only goes before a copy that is clearly smaller.
    const asGood = (c, o) => c.kind !== 'page' && o.kind === 'page' && side(c) >= 0.95 * side(o);
    const score = (c) => (c.audio === false ? 0 : !playsHere(c, av1) ? 1 : c.audio || isStream(c) ? 3 : 2);
    copies.sort((a, b) => score(b) - score(a) || asGood(b, a) - asGood(a, b) || side(b) - side(a) || codecRank(b.codec) - codecRank(a.codec)
      || (b.size || 0) - (a.size || 0) || (b.seen || 0) - (a.seen || 0));
    // A silent copy is only for a video that has no other: never what a refused grab falls back to.
    const usable = copies.filter((c) => c.audio !== false || copies[0].audio === false);
    // One file is often known twice, from the page and from the player.
    return usable.filter((c, at) => usable.findIndex((o) => o.kind === c.kind && normaliseMediaURL(o.url) === normaliseMediaURL(c.url)) === at);
  }
  const side = (c) => Math.min(c.width || 0, c.height || 0) || c.tagged || 0;
  function playsHere(copy, av1) {
    if (/webm/.test(copy.contentType || '') || extensionOf(copy.url) === 'webm') return false;
    const family = codecFamily(copy.codec);
    return family === 'AV1' ? MAIN_TAKES_AV1 && av1 === true : !!family || !copy.codec;
  }
  // The sound kept beside the picture first, then the one closest in length, then the one named alike (a-v.mp4 and
  // a-a.mp4), then the one fetched along with it, then the biggest.
  function soundFor(picture, sounds) {
    const place = placeOf(picture.url);
    const near = (s) => placeOf(s.url).folder === place.folder;
    const off = (s) => Math.round(Math.abs((s.duration || 0) - (picture.duration || 0)) * 5);
    const alike = (s) => { const name = placeOf(s.url).name; let n = 0; while (n < name.length && name[n] === place.name[n]) n++; return n > 1 ? n : 0; };
    const later = (s) => Math.round(Math.abs((s.seen || 0) - (picture.seen || 0)) / 1000);
    return sounds.slice().sort((a, b) => near(b) - near(a) || off(a) - off(b) || alike(b) - alike(a) || later(a) - later(b) || (b.size || 0) - (a.size || 0))[0];
  }

  /// The <video> elements by how likely each is the one being watched: playing before paused, a real video before a
  /// looping clip, sound on before muted, then the most space on screen. An advert's own player never is.
  function rankPlaying(playing) {
    return (playing || []).filter((v) => v.started && !isAdHost(v.src))
      .sort((a, b) => (a.paused - b.paused) || (a.loop - b.loop) || (a.muted - b.muted) || (b.area - a.area));
  }

  /// How far a video's shape is from the one on screen, as a factor; 1 when either is not known.
  function skew(group, element) {
    const shapes = shape(element) ? group.items.map(shape).filter(Boolean) : [];
    return shapes.length ? Math.min(...shapes.map((s) => Math.max(s / shape(element), shape(element) / s))) : 1;
  }
  const SAME_SHAPE = 1.02;

  /// Whether a player that gives its length in whole seconds, rounded up, may be playing this (Bilibili says 314 for
  /// 313.366). Only a page that feeds the player itself can state such a length; a file's own is exact.
  const roundedUp = (group, element) => !/^https?:/.test(element.src || '') && !!group.duration && Math.ceil(group.duration) === element.duration;

  /// Whether what is known of a video allows it to be the one a <video> element plays. A file's own length is exact; an
  /// address gives whole seconds, and a stream's pieces add up to a little more or less than its player says. A file has
  /// the shape on screen; a stream states that of its biggest version, or just 16:9, so its shape rules nothing out.
  function mayBe(group, element) {
    if (sameId(group, element) === false) return false;
    const off = apart(group, element), stream = group.items.some(isStream);
    const slack = stream ? Math.min(10, Math.max(1, 0.03 * element.duration)) : group.rough ? 1.5 : 0.5;
    return (off === null || off <= slack || roundedUp(group, element)) && (stream || skew(group, element) < SAME_SHAPE);
  }

  // The video a <video> element plays: by its source or the id the page gives it, else (a blob: player) by length and shape. A stream of quite
  // another shape counts only when nothing else fits. Of several, the one closest in length; of those as good as equal,
  // one of the shape on screen, then one with a copy of the size on screen, then the one the page's address names, then
  // the closest to a tenth of a second, then the one fetched last. `unsure` when only such a guess was left.
  function groupOf(element, groups, named) {
    const src = /^https?:/.test(element.src || '') ? normaliseMediaURL(element.src) : null;
    const bySource = src && groups.find((g) => g.items.concat(g.sounds).some((i) => normaliseMediaURL(i.url) === src));
    if (bySource) return { group: bySource, unsure: false };
    const byId = groups.find((g) => sameId(g, element));
    if (byId) return { group: byId, unsure: false };
    const stated = (g) => Math.max(0, apart(g, element) - (g.rough ? 1 : 0));
    // A length that was rounded up is as good as a tenth off, but never beats one that needs no rounding.
    const off = (g) => (roundedUp(g, element) ? Math.min(0.1, stated(g)) : stated(g));
    // One the page before fetched may be just as long.
    const fits = groups.filter((g) => !g.sound && (!g.old || g === named) && apart(g, element) !== null && mayBe(g, element));
    const alike = fits.filter((g) => skew(g, element) < 1.4), pool = alike.length ? alike : fits;
    const closest = Math.min(...pool.map(off));
    const equal = pool.filter((g) => off(g) - closest <= 0.25);
    const exact = (g) => g.items.some((i) => sameSize(i, element));
    const rounded = (g) => stated(g) > 0.25 && pool.some((o) => stated(o) < 0.05);
    const group = equal.slice().sort((a, b) => rounded(a) - rounded(b) || (skew(a, element) >= SAME_SHAPE) - (skew(b, element) >= SAME_SHAPE)
      || exact(b) - exact(a) || (b === named) - (a === named) || Math.round(10 * off(a)) - Math.round(10 * off(b)) || b.seen - a.seen)[0];
    return { group, unsure: equal.length > 1 && group !== named, equal };
  }

  // The main video: the one being watched; with nothing to match on screen, the one the address names, then the only
  // one this page has. null when Komizo would have to guess.
  function chooseMain(groups, playing, tabUrl) {
    const id = isFacebook(tabUrl) ? pageVideoId(tabUrl) : null;
    const named = groups.find((g) => id && g.videoId === id);
    const watched = rankPlaying(playing)[0];
    if (watched) {
      const match = groupOf(watched, groups, named);
      if (match.group) return { ...match, element: watched };
      // A live stream has no length to match by, nor has anything Komizo could not read.
      const live = groups.filter((g) => !g.old && !g.duration && g.items.some((i) => i.live)).sort((a, b) => b.seen - a.seen);
      // A blob: player is fed by a stream: when just one could not be read (it is protected, say), that is the one.
      const unread = groups.filter((g) => !g.old && !g.duration && mayBe(g, watched) && (groups.length === 1 || (/^blob:/.test(watched.src) && g.items.every((i) => isStream(i) && i.error))));
      const only = live[0] || (unread.length === 1 ? unread[0] : null);
      if (only) return { group: only, element: watched };
    }
    // Neither the address nor being the only one outranks the screen: not when what plays has another length or shape.
    const own = groups.filter((g) => !g.carried);
    const group = named || (own.length === 1 ? own[0] : null);
    return group && (!watched || mayBe(group, watched)) ? { group } : null;
  }

  function describeCopy(copy, av1) {
    // Which file Komizo finds on a page it reads itself is only known then.
    const parts = [side(copy) ? `${copy.kind === 'page' ? 'up to ' : ''}${side(copy)}p` : '', copy.audio === true ? 'with sound' : copy.audio === false ? 'no sound' : '',
      codecFamily(copy.codec) === 'AV1' && av1 !== true ? 'plays on newer Macs only' : ''].filter(Boolean).join(', ');
    return parts ? parts[0].toUpperCase() + parts.slice(1) : 'Size not known';
  }

  /// What the popup shows: `main`, the video being watched (null when Komizo would have to guess), and `others`, one row
  /// per video. `copies` is what to grab, best first; the next is tried when Komizo refuses one.
  /// `elsewhere` marks a video other than the one the page's address (and so its title) names; `unsure`, a main video that
  /// another on the page fits as well.
  /// `context` is { tabUrl, av1, since }: the page's address, whether this Mac plays AV1 (undefined: Komizo did not say),
  /// and when the page last became another by changing its own address. What it asked for before then belongs to the page
  /// it was: that is no longer taken for the video on screen because of its length alone (`old`), nor for the only one
  /// there is (`carried`: not even when asked for again, since the last page's player may take one more piece).
  function popupView(items, playing, context = {}) {
    const groups = groupVideos(items, playing);
    // The text of the page is always as it is now, but Facebook's still holds the tables it was loaded with.
    const before = (at) => (at ?? (isFacebook(context.tabUrl) ? 0 : Infinity)) < context.since;
    for (const g of groups) {
      g.old = g.items.concat(g.sounds).every((i) => before(lastUse(i)));
      g.carried = g.items.every((i) => before(i.first));
    }
    // Facebook names the video each player holds. One whose files were not seen can still be read from its own page.
    for (const element of isFacebook(context.tabUrl) ? playing || [] : []) {
      if (!element.videoId) continue;
      const { group, unsure } = groupOf(element, groups);
      if (group && !unsure) group.videoId ||= element.videoId;
      else groups.push(describeGroup({ items: [{ kind: 'page', url: `https://www.facebook.com/reel/${element.videoId}`, videoId: element.videoId }], sounds: [] }));
    }
    const found = chooseMain(groups, playing, context.tabUrl);
    const pageId = isFacebook(context.tabUrl) ? pageVideoId(context.tabUrl) : null;
    const elements = new Map();
    for (const element of rankPlaying(playing).concat((playing || []).filter((v) => !v.started))) {
      const { group, unsure } = groupOf(element, groups);
      if (group && !unsure && !elements.has(group)) elements.set(group, element);
    }
    if (found && found.element) elements.set(found.group, found.element);
    const entry = (group) => {
      const element = elements.get(group) || {}, old = !!group.old && !elements.has(group) && !(found && found.group === group);
      const copies = copiesOf(group, context);
      const live = group.items.some((i) => i.live) && !copies.length;
      const seconds = group.duration || (found && found.group === group && element.duration);
      return { videoId: group.videoId, old, elsewhere: old || !!(pageId && group.videoId && group.videoId !== pageId), sound: !!group.sound, live, clock: seconds ? clock(seconds) : '', copies, copyFacts: copies.map((c) => describeCopy(c, context.av1)),
        error: copies.length || live ? undefined : group.items.map((i) => i.error).find(Boolean) || 'This video is in a format a Mac cannot play.',
        frame: element.frame, box: element.box, playing: !!element.started && !element.paused, seen: group.seen };
    };

    let main = null;
    const others = [];
    if (found) {
      main = entry(found.group);
      main.unsure = !!found.unsure;
      main.facts = main.live ? 'Live now, so there is no finished video yet.' : main.sound ? 'Sound only' : main.error ? '' : `${found.element ? '' : 'Not playing. '}${main.copyFacts[0]}${main.unsure ? '. One below is about as long.' : ''}`;
      const anywhere = codecFamily((main.copies[0] || {}).codec) === 'AV1' ? main.copies.filter((c) => c.audio && codecFamily(c.codec) !== 'AV1' && playsHere(c)) : [];
      if (anywhere.length) {
        const copyFacts = anywhere.map((c) => describeCopy(c, context.av1)), smaller = side(anywhere[0]) < side(main.copies[0]);
        others.push({ ...main, title: smaller ? 'This video, smaller' : 'This video, for any device', subtitle: smaller ? copyFacts[0].replace('with sound', 'plays on any device') : copyFacts[0], copies: anywhere, copyFacts });
      }
    }
    // With a main video there is nothing to pick between, so a stream that cannot be saved is no row.
    const equal = new Set(main && main.unsure ? found.equal : []);
    const rest = groups.filter((g) => !found || g !== found.group).map((g) => ({ ...entry(g), equal: equal.has(g) })).filter((e) => !main || !e.live);
    rest.sort((a, b) => (b.equal - a.equal) || (!a.copies.length - !b.copies.length) || (a.old - b.old) || (b.playing - a.playing) || (b.seen - a.seen));
    for (const e of rest) {
      const title = e.sound ? 'Sound' : [e.clock, 'video'].filter(Boolean).join(' ').replace(/^v/, 'V');
      const said = e.live ? 'Live, cannot be saved' : e.error ? 'Komizo cannot open this link' : e.sound ? e.clock : describeCopy(e.copies[0], context.av1);
      others.push({ ...e, title, subtitle: e.old && e.copies.length ? `From the page before: ${said.replace(/^S|^N/, (c) => c.toLowerCase())}` : e.playing && e.copies.length && !e.sound ? `Also playing, ${said.replace(/,? ?with sound/i, '')}`.replace(/, $/, '') : said });
    }
    return { main, others };
  }

  /// The title to save a video under: the page's, which names the video its address names. Any other gets only the site's.
  function titleOf(video, pageTitle) {
    return !video.elsewhere ? pageTitle : video.videoId ? 'Facebook' : 'Video';
  }

  /// The name over the main button: the page's title, or "Facebook video" when that only names the site.
  function videoName(title) {
    const name = (title || '').trim();
    return !name ? 'Video' : /\s/.test(name) ? name : `${name} video`;
  }

  // A site Komizo does not save video from, so the popup says so instead of listing pieces that would not play.
  function unsupportedSite(tabUrl) {
    let host;
    try { host = new URL(tabUrl).host.toLowerCase(); } catch { return null; }
    if (['youtube.com', 'youtu.be', 'youtube-nocookie.com'].some((h) => host === h || host.endsWith('.' + h))) return 'Komizo does not save video from YouTube.';
    return null;
  }

  const api = { classifyResponse, rangeTotal, unsupportedSite, bestTitle, normaliseMediaURL, findInPage, findDashSets, pageVideoId, parseMPD, pageReaderItem,
    hlsChildren, isAdHost, tidyMedia, recordMedia, samePage, isPieceOf, groupVideos, popupView, titleOf, videoName, MAIN_TAKES_AV1 };
  root.KomizoMedia = api;
  if (typeof module !== 'undefined') module.exports = api;
})(globalThis);
