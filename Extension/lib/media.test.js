const { test } = require('node:test');
const assert = require('node:assert/strict');
const { classifyResponse } = require('./media.js');

test('HLS playlists by type or extension', () => {
  assert.equal(classifyResponse('https://c.com/v/master.m3u8', 'application/vnd.apple.mpegurl'), 'hls');
  assert.equal(classifyResponse('https://c.com/v/index.m3u8?token=1', 'text/plain'), 'hls');
  assert.equal(classifyResponse('https://c.com/v/playlist', 'application/x-mpegURL; charset=utf-8'), 'hls');
});

test('plain media files by type or extension', () => {
  assert.equal(classifyResponse('https://c.com/v/clip', 'video/mp4'), 'file');
  assert.equal(classifyResponse('https://c.com/a/song.mp3', 'application/octet-stream'), 'file');
  assert.equal(classifyResponse('https://c.com/v/clip.webm', ''), 'file');
  assert.equal(classifyResponse('https://c.com/v/clip.mov', 'binary/octet-stream'), 'file');
});

test('DASH manifests by type or extension', () => {
  assert.equal(classifyResponse('https://c.com/v/manifest.mpd', 'application/dash+xml'), 'mpd');
  assert.equal(classifyResponse('https://vod.example/v2/playlist.mpd?locale=en&pathsig=x', 'application/octet-stream'), 'mpd');
  assert.equal(classifyResponse('https://c.com/v/stream', 'application/dash+xml; charset=utf-8'), 'mpd');
});

test('stream segments, pages and images are ignored', () => {
  assert.equal(classifyResponse('https://c.com/v/seg-1.ts', 'video/mp2t'), null);
  assert.equal(classifyResponse('https://c.com/v/seg-1.m4s', 'video/iso.segment'), null);
  assert.equal(classifyResponse('https://c.com/', 'text/html'), null);
  assert.equal(classifyResponse('https://c.com/p.png', 'image/png'), null);
  assert.equal(classifyResponse('https://c.com/v/clip', undefined), null);
  assert.equal(classifyResponse('https://c.com/v/range', 'video/mp4', { status: 206, range: 'bytes 1000-2000/5000' }), 'file', 'ranged media responses still count');
});

const { normaliseMediaURL, findInPage, findDashSets, pageVideoId, popupView } = require('./media.js');

test('chunk range parameters are stripped so one stream is one item', () => {
  assert.equal(normaliseMediaURL('https://video.xx.fbcdn.net/o1/v/t2/f2/m366/AQN.mp4?efg=abc&bytestart=0&byteend=579646&_nc_cat=1'), 'https://video.xx.fbcdn.net/o1/v/t2/f2/m366/AQN.mp4?efg=abc&_nc_cat=1');
  assert.equal(normaliseMediaURL('https://c.com/v.mp4?range=0-100'), 'https://c.com/v.mp4');
  assert.equal(normaliseMediaURL('https://c.com/v.mp4'), 'https://c.com/v.mp4');
  assert.equal(normaliseMediaURL('nope'), 'nope');
});

test('progressive video urls are found in a page source, unescaped and deduped', () => {
  const html = '<script>{"browser_native_hd_url":"https:\\/\\/video.xx.fbcdn.net\\/v\\/hd.mp4?a=1\\u00261","browser_native_sd_url":"https:\\/\\/video.xx.fbcdn.net\\/v\\/sd.mp4?a=2"}</script>'
    + '<script>{"browser_native_hd_url":"https:\\/\\/video.xx.fbcdn.net\\/v\\/hd.mp4?a=1\\u00261"}</script>'
    + '<video src="https://cdn.example/clip.webm"></video>';
  const found = findInPage(html);
  assert.deepEqual(found, [
    { url: 'https://video.xx.fbcdn.net/v/hd.mp4?a=1&1', kind: 'file' },
    { url: 'https://video.xx.fbcdn.net/v/sd.mp4?a=2', kind: 'file' },
    { url: 'https://cdn.example/clip.webm', kind: 'file' },
  ]);
  assert.deepEqual(findInPage('<p>nothing</p>'), []);
});

test('an address with several parameters is read as written: the page source spells & as &amp;', () => {
  // Facebook's CDN answered 206 to the real address and 403 to the one with &amp; in it.
  assert.deepEqual(findInPage('<video src="https://cdn.example/clip.mp4?a=1&amp;b=2&amp;oh=3"></video>'), [{ url: 'https://cdn.example/clip.mp4?a=1&b=2&oh=3', kind: 'file' }]);
});

test('dash representation sets embedded in a page become joinable video + audio items, one per codec family', () => {
  const efg = (videoId, duration) => Buffer.from(JSON.stringify({ vencode_tag: 'dash', video_id: videoId, duration_s: duration })).toString('base64');
  const rep = (id, mime, codecs, w, h, bw, videoId) => `{"representation_id":"${id}","mime_type":"${mime.replace('/', '\\/')}","codecs":"${codecs}","base_url":"https:\\/\\/video.xx.fbcdn.net\\/v\\/${id}.mp4?efg=${efg(videoId, 90)}\\u00253D&oh=1","bandwidth":${bw},"height":${h},"width":${w},"segments":[{"start":0,"end":1}]}`;
  const set = (videoId, reps) => `{"initial_representation_ids":[],"representations":[${reps.join(',')}]}`;
  const html = '<script>' + JSON.stringify({ x: 1 }) + '"all_video_dash_prefetch_representations":[' + [
    set('111', [rep('a1', 'video/mp4', 'av01.0.08M.08', 1080, 1080, 900000, '111'), rep('a2', 'video/mp4', 'avc1.64001F', 720, 720, 800000, '111'), rep('a3', 'video/mp4', 'avc1.4D401E', 360, 360, 300000, '111'), rep('a4', 'audio/mp4', 'mp4a.40.5', 0, 0, 48000, '111'), rep('a5', 'audio/mp4', 'mp4a.40.2', 0, 0, 128000, '111')]),
    set('222', [rep('b1', 'video/mp4', 'avc1.64001F', 854, 480, 500000, '222'), rep('b2', 'audio/mp4', 'mp4a.40.2', 0, 0, 96000, '222')]),
  ].join(',') + '],"other":1</script>';
  const items = findDashSets(html);
  assert.deepEqual(items.map((i) => ({ ...i, url: i.url.slice(0, 40), audioUrl: i.audioUrl.slice(0, 40) })), [
    { kind: 'dash', videoId: '111', url: 'https://video.xx.fbcdn.net/v/a2.mp4?efg=', audioUrl: 'https://video.xx.fbcdn.net/v/a5.mp4?efg=', duration: 90, width: 720, height: 720, codec: 'avc1.64001F' },
    { kind: 'dash', videoId: '111', url: 'https://video.xx.fbcdn.net/v/a1.mp4?efg=', audioUrl: 'https://video.xx.fbcdn.net/v/a5.mp4?efg=', duration: 90, width: 1080, height: 1080, codec: 'av01.0.08M.08' },
    { kind: 'dash', videoId: '222', url: 'https://video.xx.fbcdn.net/v/b1.mp4?efg=', audioUrl: 'https://video.xx.fbcdn.net/v/b2.mp4?efg=', duration: 90, width: 854, height: 480, codec: 'avc1.64001F' },
  ], 'one item per codec family, the biggest picture, the loudest audio');
  assert.deepEqual(findDashSets('<p>none</p>'), []);
  const vp9Only = '"all_video_dash_prefetch_representations":[' + set('333', [rep('c1', 'video/mp4', 'vp09.00.40.08', 1920, 1920, 900000, '333'), rep('c2', 'audio/mp4', 'mp4a.40.2', 0, 0, 96000, '333')]) + ']';
  assert.deepEqual(popupView(findDashSets(vp9Only), [], { tabUrl: 'https://www.facebook.com/' }).main.copies.map((c) => c.url), ['https://www.facebook.com/reel/333'], 'a codec a Mac cannot join is never grabbed itself');
});

test('video ids beyond the safe integer range survive the efg decoding', () => {
  const efg = Buffer.from('{"vencode_tag":"dash","video_id":26934216426212982,"duration_s":900}').toString('base64');
  const html = '"all_video_dash_prefetch_representations":[{"initial_representation_ids":[],"representations":['
    + `{"representation_id":"v1","mime_type":"video\\/mp4","codecs":"avc1.64001F","base_url":"https:\\/\\/v.example\\/v1.mp4?efg=${efg}","bandwidth":1,"height":720,"width":720},`
    + `{"representation_id":"a1","mime_type":"audio\\/mp4","codecs":"mp4a.40.2","base_url":"https:\\/\\/v.example\\/a1.mp4?efg=${efg}","bandwidth":1,"height":0,"width":0}]}]`;
  const items = findDashSets(html);
  assert.equal(items.length, 1);
  assert.equal(items[0].videoId, '26934216426212982');
  assert.equal(items[0].duration, 900);
});

test('the page video id comes from reel and watch urls', () => {
  assert.equal(pageVideoId('https://www.facebook.com/reel/26934216426212982'), '26934216426212982');
  assert.equal(pageVideoId('https://www.facebook.com/watch/?v=1234567890'), '1234567890');
  assert.equal(pageVideoId('https://www.facebook.com/someone/videos/987654/'), '987654');
  assert.equal(pageVideoId('https://example.com/page'), null);
});

const { parseMPD } = require('./media.js');

test('a DASH manifest becomes joinable items the same way the page table does', () => {
  const xml = `<?xml version="1.0"?><MPD xmlns="urn:mpeg:dash:schema:mpd:2011" mediaPresentationDuration="PT0H15M0.0S" type="static">
  <Period>
    <AdaptationSet segmentAlignment="true" maxWidth="1080" mimeType="video/mp4">
      <Representation id="2297632240762264v" mimeType="video/mp4" codecs="avc1.64001F" width="720" height="720" bandwidth="800000" FBQualityLabel="720p"><BaseURL>https://video.xx.fbcdn.net/v/v720.mp4?x=1&amp;y=2</BaseURL><SegmentBase indexRange="804-2995"><Initialization range="0-803"/></SegmentBase></Representation>
      <Representation id="1693970385122294v" mimeType="video/mp4" codecs="av01.0.08M.08" width="1080" height="1080" bandwidth="900000"><BaseURL>https://video.xx.fbcdn.net/v/v1080.mp4</BaseURL></Representation>
    </AdaptationSet>
    <AdaptationSet segmentAlignment="true" mimeType="audio/mp4">
      <Representation id="1234a" mimeType="audio/mp4" codecs="mp4a.40.2" audioSamplingRate="48000" bandwidth="128000"><BaseURL>https://video.xx.fbcdn.net/v/a128.mp4</BaseURL></Representation>
      <Representation id="1235a" mimeType="audio/mp4" codecs="mp4a.40.5" bandwidth="48000"><BaseURL>https://video.xx.fbcdn.net/v/a48.mp4</BaseURL></Representation>
    </AdaptationSet>
  </Period></MPD>`;
  const items = parseMPD(xml, '26934216426212982');
  assert.deepEqual(items, [
    { kind: 'dash', videoId: '26934216426212982', url: 'https://video.xx.fbcdn.net/v/v720.mp4?x=1&y=2', audioUrl: 'https://video.xx.fbcdn.net/v/a128.mp4', duration: 900, width: 720, height: 720, codec: 'avc1.64001F' },
    { kind: 'dash', videoId: '26934216426212982', url: 'https://video.xx.fbcdn.net/v/v1080.mp4', audioUrl: 'https://video.xx.fbcdn.net/v/a128.mp4', duration: 900, width: 1080, height: 1080, codec: 'av01.0.08M.08' },
  ]);
  assert.deepEqual(parseMPD('<html>login</html>', '1'), []);
});

const { pageReaderItem } = require('./media.js');

test('a Facebook video page gets an item that hands the page itself to Komizo', () => {
  assert.deepEqual(pageReaderItem('https://www.facebook.com/reel/1619008336628300'),
    { kind: 'page', url: 'https://www.facebook.com/reel/1619008336628300', videoId: '1619008336628300' });
  assert.deepEqual(pageReaderItem('https://www.facebook.com/watch/?v=123'), { kind: 'page', url: 'https://www.facebook.com/watch/?v=123', videoId: '123' });
  assert.equal(pageReaderItem('https://www.facebook.com/'), null);
  assert.equal(pageReaderItem('https://example.com/reel/1'), null);
});

const { hlsChildren, isAdHost, tidyMedia, recordMedia } = require('./media.js');

test('a master playlist names its variants and its separate audio; a media playlist names nothing', () => {
  // TED's shape: variants with an audio group, I-frame playlists, an audio rendition and subtitles.
  const master = [
    '#EXTM3U',
    '#EXT-X-STREAM-INF:BANDWIDTH=1104484,RESOLUTION=640x480,AUDIO="audio0",SUBTITLES="subs"',
    'index-f9-v1.m3u8?intro_master_id=9294',
    '#EXT-X-I-FRAME-STREAM-INF:BANDWIDTH=51702,URI="iframes-f9-v1.m3u8?intro_master_id=9294"',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio0",NAME="medium",DEFAULT=YES,URI="index-f8-a1.m3u8?intro_master_id=9294"',
    '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="pt-br",URI="/project_masters/1253/subtitles/pt-br.m3u8"',
  ].join('\n');
  assert.deepEqual(hlsChildren(master, 'https://hls.ted.com/project_masters/1253/manifest.m3u8?intro_master_id=9294'), [
    'https://hls.ted.com/project_masters/1253/index-f9-v1.m3u8?intro_master_id=9294',
    'https://hls.ted.com/project_masters/1253/iframes-f9-v1.m3u8?intro_master_id=9294',
    'https://hls.ted.com/project_masters/1253/index-f8-a1.m3u8?intro_master_id=9294',
    'https://hls.ted.com/project_masters/1253/subtitles/pt-br.m3u8',
  ]);
  assert.deepEqual(hlsChildren('#EXTM3U\n#EXTINF:4,\nseg1.ts\n#EXT-X-ENDLIST', 'https://c.com/v/index.m3u8'), []);
  assert.deepEqual(hlsChildren('<html>', 'https://c.com/'), []);
});

test('ad networks are recognised by host, the site itself is not', () => {
  assert.ok(isAdHost('https://rr3---sn-ojhoai-5i.c.2mdn.net/videoplayback/id/0026/itag/37/source/web_video_ads'));
  assert.ok(isAdHost('https://media.innity.net/202609_58056/video1.mp4'));
  assert.ok(isAdHost('https://pubads.g.doubleclick.net/x.mp4'));
  assert.ok(isAdHost('https://redirector.gvt1.com/videoplayback/id/2bfe/source/dclk_video_ads/x'), 'the advert before a TED talk');
  assert.ok(isAdHost('https://www.viously.com/video/hls/PynrhUHmVJG/index.m3u8?pw=143'), 'the outstream player w3schools embeds');
  assert.ok(!isAdHost('https://pu.tedcdn.com/consus/videos/1253/segment-1.ts'));
  assert.ok(!isAdHost('https://not2mdn.net/v.mp4'));
});

test('the popup lists the stream, not its pieces, its variant playlists or the ads around it', () => {
  const items = [
    { kind: 'hls', url: 'https://hls.ted.com/m/manifest.m3u8', children: ['https://hls.ted.com/m/index-f9-v1.m3u8', 'https://hls.ted.com/m/index-f8-a1.m3u8'] },
    { kind: 'hls', url: 'https://hls.ted.com/m/index-f9-v1.m3u8' },
    { kind: 'hls', url: 'https://hls.ted.com/m/index-f8-a1.m3u8' },
    { kind: 'file', url: 'https://rr3---sn-x.c.2mdn.net/videoplayback/ad.mp4' },
    { kind: 'file', url: 'https://media.innity.net/a/video2.mp4' },
    { kind: 'mpd', url: 'https://dash.akamaized.net/akamai/bbb_30fps/bbb_30fps.mpd' },
    { kind: 'file', url: 'https://dash.akamaized.net/akamai/bbb_30fps/bbb_a64k/bbb_a64k_4.m4a' },
    { kind: 'file', url: 'https://other.example/trailer.mp4' },
  ];
  assert.deepEqual(tidyMedia(items).map((i) => i.url), [
    'https://hls.ted.com/m/manifest.m3u8',
    'https://dash.akamaized.net/akamai/bbb_30fps/bbb_30fps.mpd',
    'https://other.example/trailer.mp4',
  ]);
  // Without a stream, plain files are all the page has, so they all stay (ads still go).
  const plain = [{ kind: 'file', url: 'https://www.w3schools.com/html/mov_bbb.mp4' }, { kind: 'file', url: 'https://x.2mdn.net/ad.mp4' }];
  assert.deepEqual(tidyMedia(plain).map((i) => i.url), ['https://www.w3schools.com/html/mov_bbb.mp4']);
});

test('a flood of segments never pushes the stream out of the list', () => {
  const list = [];
  assert.ok(recordMedia(list, { kind: 'mpd', url: 'https://c.com/v.mpd' }, 5));
  for (let n = 0; n < 40; n++) recordMedia(list, { kind: 'file', url: `https://c.com/seg_${n}.m4v` }, 5);
  assert.equal(list.length, 5);
  assert.equal(list[0].url, 'https://c.com/v.mpd');
  assert.equal(list[4].url, 'https://c.com/seg_39.m4v');
  assert.equal(recordMedia(list, { kind: 'mpd', url: 'https://c.com/v.mpd', seen: 99 }, 5), false, 'a repeat is not recorded twice');
  assert.equal(list.at(-1).url, 'https://c.com/v.mpd', 'but a file fetched again is the newest again');
  assert.equal(list.at(-1).seen, 99);
});

const { rangeTotal, bestTitle } = require('./media.js');

test('a file asked for by a frame and then by the page was asked for by both', () => {
  const list = [], item = (from, seen) => ({ url: 'https://c.example/v.m3u8', kind: 'hls', from: [from], seen });
  assert.equal(recordMedia(list, item('https://ads.example', 1)), true);
  for (const from of ['https://site.example', 'https://ads.example']) assert.equal(recordMedia(list, item(from, 2)), false);
  assert.deepEqual(list, [{ url: 'https://c.example/v.m3u8', kind: 'hls', from: ['https://ads.example', 'https://site.example'], seen: 2 }]);
});

test('a file fetched again keeps the fullest Cookie header the browser sent it', () => {
  const list = [], item = (sent) => ({ url: 'https://c.example/v.mp4', kind: 'file', ...(sent != null && { sent }) });
  for (const sent of [null, '', 'a=1; b=1', '', 'a=1']) recordMedia(list, item(sent));
  assert.equal(list[0].sent, 'a=1; b=1');
});

test('a refused response is not offered, and a track fetched in pieces is a whole file', () => {
  // Dailymotion's player asks a director that answers 403, then fetches the real playlist elsewhere.
  assert.equal(classifyResponse('https://cdndirector.dailymotion.com/cdn/manifest/video/x.m3u8', 'text/html', { status: 403 }), null);
  assert.equal(classifyResponse('https://dmxleo.dailymotion.com/cdn/manifest/video/x.m3u8', 'application/xml', { status: 200 }), 'hls');
  // Bilibili fetches each whole track as .m4s in byte ranges; a template's segments carry no total, or a small one.
  assert.equal(classifyResponse('https://upos.bilivideo.com/x/123-1-30080.m4s?e=1', 'video/mp4', { status: 206, range: 'bytes 0-1023/48211234' }), 'file');
  assert.equal(classifyResponse('https://c.com/v/seg_12.m4s', 'video/mp4', { status: 200 }), null);
  assert.equal(classifyResponse('https://c.com/v/seg_12.m4s', 'video/iso.segment', { status: 206, range: 'bytes 0-999/40000' }), null);
  assert.equal(rangeTotal('bytes 0-1023/48211234'), 48211234);
  assert.equal(rangeTotal('bytes 0-1023/*'), undefined);
});

test('the page title, unless it is only the site name', () => {
  assert.equal(bestTitle('X', 'NASA on X: "Two jets over the Mojave"'), 'NASA on X: "Two jets over the Mojave"');
  assert.equal(bestTitle('Instagram', 'NASA on Instagram: "Saturn"'), 'NASA on Instagram: "Saturn"');
  assert.equal(bestTitle('Natiming sa checkpoint | TikTok', 'Mel Palm on TikTok'), 'Natiming sa checkpoint | TikTok');
  assert.equal(bestTitle('demo - Twitch', 'Twitch'), 'demo - Twitch');
  assert.equal(bestTitle('', 'Only og'), 'Only og');
});

const { unsupportedSite } = require('./media.js');

test('YouTube is named as unsupported, everything else is not', () => {
  for (const url of ['https://www.youtube.com/watch?v=abc', 'https://m.youtube.com/shorts/x', 'https://youtu.be/abc', 'https://music.youtube.com/watch?v=1']) {
    assert.equal(unsupportedSite(url), 'Komizo does not save video from YouTube.', url);
  }
  assert.equal(unsupportedSite('https://notyoutube.com/v'), null);
  assert.equal(unsupportedSite('https://vimeo.com/1'), null);
  assert.equal(unsupportedSite('not a url'), null);
});

test('a bare site title falls back to og:title, then to the page heading', () => {
  // A signed-in Facebook reel: no og:title, the tab says only "Facebook", the first heading names the poster.
  assert.equal(bestTitle('Facebook', null, 'Quiet Wolf'), 'Quiet Wolf - Facebook');
  assert.equal(bestTitle('Facebook', 'A real caption here', 'Quiet Wolf'), 'A real caption here');
  assert.equal(bestTitle('Natiming sa checkpoint | TikTok', null, 'Mel Palm'), 'Natiming sa checkpoint | TikTok', 'a real title is kept');
  assert.equal(bestTitle('(3) Facebook', null, null), 'Facebook', 'an unread count is not part of a name');
  assert.equal(bestTitle('(500) Days of Summer trailer', null, null), '(500) Days of Summer trailer');
  assert.equal(bestTitle('Facebook', null, 'Facebook'), 'Facebook', 'a heading that only repeats the site adds nothing');
});


// MARK: One video, one entry

test('a video of the page before says so, and is not saved under the title of this one', () => {
  const view = popupView([clip('a.mp4', 12, old), clip('b.mp4', 40, fresh)], [wide({ duration: 40 })], moved);
  assert.deepEqual(rows(view), [['0:12 video', 'From the page before: 720p, with sound']]);
  assert.deepEqual([titleOf(view.main, 'About trains'), titleOf(view.others[0], 'About trains')], ['About trains', 'Video']);
  const reels = popupView([...reel('A', 111, 12, old), ...reel('B', 222, 12, old)], [watching({ duration: 12, videoId: '111' })], { tabUrl: REEL_A, ...moved });
  assert.deepEqual([titleOf(reels.main, 'About trains'), titleOf(reels.others[0], 'About trains')], ['About trains', 'Facebook']);
  assert.equal(reels.main.facts, '720p, with sound');
});

test('a stream of the page before does not hide the files of this one', () => {
  const a = { kind: 'hls', url: 'https://c.example/a/a.m3u8', ...old }, piece = { kind: 'file', url: 'https://c.example/a/1.mp4', ...old }, b = { kind: 'file', url: 'https://c.example/b.mp4', ...fresh };
  assert.deepEqual(tidyMedia([a, piece, b], 10), [a, b]);
  assert.deepEqual(tidyMedia([{ ...a, used: 11 }, b], 10).length, 1, 'still being played: that is a piece of it');
});

test('what a player fetches beside a playlist is a piece of that stream', () => {
  const film = { kind: 'hls', url: 'https://c.example/film/master.m3u8?t=/x/', children: ['https://d.example/v/720/list.m3u8'] };
  assert.equal(isPieceOf('https://c.example/film/720/1.ts?t=1', film), true);
  assert.equal(isPieceOf('https://d.example/v/720/1.ts', film), true);
  assert.equal(isPieceOf('https://c.example/other/1.ts', film), false);
  assert.equal(isPieceOf('https://c.example/other/1.ts', { kind: 'hls', url: 'https://c.example/master.m3u8' }), false, 'a whole server is no folder');
  assert.equal(isPieceOf('https://c.example/film/1.ts', { kind: 'file', url: 'https://c.example/film/a.mp4' }), false);
});

test('an anchor or a tracking parameter does not make another page, a video\'s id does', () => {
  const at = 'https://site.example/watch?v=1&utm_source=x&fbclid=2';
  for (const same of ['https://site.example/watch?v=1', at + '#comments']) assert.equal(samePage(at, same), true, same);
  for (const other of ['https://site.example/watch', 'https://site.example/watch?v=2', 'https://site.example/', 'https://site.example/watch?v=1#/video/2']) assert.equal(samePage(at, other), false, other);
  assert.equal(samePage(undefined, at), false);
});

const { titleOf, isPieceOf, samePage } = require('./media.js');
const { videoName, MAIN_TAKES_AV1 } = require('./media.js');

const efg = (asset, tag, extra = {}) => Buffer.from(JSON.stringify({ vencode_tag: tag, xpv_asset_id: asset, ...extra })).toString('base64').replace(/=+$/, '');
const fb = (name, asset, tag, extra) => `https://cdn.example/v/${name}.mp4?efg=${efg(asset, tag, extra)}&oh=1`;

// The page a user sent in: nine rows that are three videos. The address names A, the screen plays B, C is preloaded.
function nineRows() {
  return [
    // Facebook's own table.
    { kind: 'dash', videoId: '111', url: fb('A1080', 911, 'dash_av1_1080p', { video_id: 111 }), audioUrl: fb('Aa', 911, 'dash_audio'), duration: 12, width: 1080, height: 1080, codec: 'av01.0.08M.08' },
    { kind: 'dash', videoId: '222', url: fb('B1080', 922, 'dash_av1_1080p', { video_id: 222 }), audioUrl: fb('Ba', 922, 'dash_audio'), duration: 10, width: 1080, height: 1920, codec: 'av01.0.08M.08' },
    // <video src>, then what the player fetched, newest first.
    { kind: 'file', url: fb('C576', 933, 'xpv_progressive.sve_sd'), duration: 68, video: true, audio: true, width: 576, height: 1024 },
    { kind: 'file', url: fb('C576', 933, 'xpv_progressive.sve_sd'), duration: 68, video: true, audio: true, width: 576, height: 1024, size: 17800000, seen: 5 },
    { kind: 'file', url: fb('Ba', 922, 'dash_audio'), duration: 10.1, video: false, audio: true, seen: 4 },
    { kind: 'file', url: fb('B360', 922, 'dash_h264_360p'), duration: 10.1, video: true, audio: false, width: 360, height: 640, seen: 3 },
    { kind: 'file', url: fb('A720', 911, 'dash_h264_720p'), duration: 12, video: true, audio: false, width: 720, height: 720, seen: 2 },
  ];
}
const watching = (more) => ({ src: 'blob:https://www.example/x', duration: 10, width: 360, height: 640, area: 90000, started: true, paused: false, muted: false, loop: false, ...more });
const REEL_A = 'https://www.facebook.com/reel/111';
const rows = (view) => view.others.map((o) => [o.title, o.subtitle]);

test('nine files are three videos: the one on screen is the main one, whatever the address names', () => {
  const view = popupView(nineRows(), [watching()], { tabUrl: REEL_A, av1: true });
  assert.equal(view.main.videoId, '222');
  assert.equal(view.main.facts, '1080p, with sound');
  assert.equal(view.main.elsewhere, true, 'so the page title, which is A\'s, is not its name');
  assert.equal(view.main.clock, '0:10');
  assert.match(view.main.copies[0].url, /B1080/);
  assert.match(view.main.copies[0].audioUrl, /Ba/);
  assert.deepEqual(rows(view), [
    ['This video, smaller', 'Up to 720p, plays on any device'],
    ['1:08 video', '576p, with sound'],
    ['0:12 video', '1080p, with sound'],
  ]);
  assert.equal(view.others[0].copies[0].url, 'https://www.facebook.com/reel/222', 'Komizo reads that video\'s own page');
});

test('AV1 is taken only when Komizo says this Mac plays it; an app too old to say gets the best other copy', () => {
  assert.equal(MAIN_TAKES_AV1, true);
  for (const av1 of [undefined, false]) {
    const view = popupView(nineRows(), [watching()], { tabUrl: REEL_A, av1 });
    assert.deepEqual(view.main.copies[0], { kind: 'page', url: 'https://www.facebook.com/reel/222', videoId: '222', width: 720, height: 1280, audio: true });
    assert.equal(view.main.facts, 'Up to 720p, with sound');
    assert.match(view.main.copies[1].url, /B360/, 'the player\'s own copy is next, if the page cannot be read');
    assert.equal(view.others[0].copies.length, 1, 'a file known from the page and from the player is tried once');
    assert.deepEqual(rows(view).map((r) => r[0]), ['1:08 video', '0:12 video'], 'no smaller copy to offer');
  }
  const only = [{ kind: 'dash', url: 'https://c.example/v.mp4', audioUrl: 'https://c.example/a.mp4', duration: 9, width: 1920, height: 1080, codec: 'av01' }];
  assert.equal(popupView(only, [], {}).main.facts, 'Not playing. 1080p, with sound, plays on newer Macs only');
});

test('a sound or picture track of a listed video is never a row; a lone sound is kept', () => {
  const items = [
    { kind: 'file', url: 'https://ig/v360.mp4', duration: 43.8, video: true, audio: false, width: 360, height: 640 },
    { kind: 'file', url: 'https://ig/v720.mp4', duration: 43.7, video: true, audio: false, width: 718, height: 1276 },
    { kind: 'file', url: 'https://ig/a.mp4', duration: 43.8, video: false, audio: true },
    { kind: 'file', url: 'https://ig/other-a.mp4', duration: 12, video: false, audio: true },
  ];
  const view = popupView(items, [watching({ duration: 43.7, width: 718, height: 1276 })], {});
  assert.match(view.main.copies[0].url, /v720/);
  assert.match(view.main.copies[0].audioUrl, /\/a\.mp4/);
  assert.equal(view.main.facts, '718p, with sound');
  assert.deepEqual(rows(view), [['Sound', '0:12']]);
  // A podcast page: the sound is all there is, so it is the main item.
  const podcast = popupView([{ kind: 'file', url: 'https://p.example/e.mp3', contentType: 'audio/mpeg', duration: 1800 }], [], {});
  assert.equal(podcast.main.sound, true);
  assert.equal(podcast.main.facts, 'Sound only');
});

test('a page offered only as VP9 never puts a neighbour first', () => {
  const vp9 = (id, asset, duration) => [
    { kind: 'dash', videoId: id, url: fb(`${id}v`, asset, 'dash_r2av1-r1gen2vp9_q90', { video_id: Number(id) }), audioUrl: fb(`${id}a`, asset, 'dash_audio'), duration, width: 1080, height: 1920, codec: 'vp09.00.40.08' },
    { kind: 'file', url: fb(`${id}v`, asset, 'dash_r2av1-r1gen2vp9_q90'), duration, video: true, audio: false, width: 1080, height: 1920, seen: Number(id) },
    { kind: 'file', url: fb(`${id}a`, asset, 'dash_audio'), duration, video: false, audio: true, seen: Number(id) },
  ];
  const items = [...vp9('555', 955, 40), ...vp9('444', 944, 71), ...vp9('333', 933, 25)];
  const view = popupView(items, [watching({ duration: 71.3, width: 1080, height: 1920 })], { tabUrl: 'https://www.facebook.com/reel/444', av1: true });
  assert.equal(view.main.videoId, '444');
  assert.deepEqual(view.main.copies.map((c) => c.url), ['https://www.facebook.com/reel/444'], 'read from the page; VP9 tracks cannot be joined');
  assert.deepEqual(rows(view).map((r) => r[0]), ['0:40 video', '0:25 video']);
});

test('an advert playing over a stopped or covered video is not the video', () => {
  const talk = { kind: 'hls', url: 'https://hls.example/talk.m3u8', duration: 834, video: true, audio: true, width: 1920, height: 1080 };
  const advert = watching({ src: 'https://redirector.gvt1.com/videoplayback/id/2b/source/dclk_video_ads', duration: 30, width: 1920, height: 1080, frame: 'data:advert' });
  const view = popupView([talk], [advert], {});
  assert.equal(view.main.copies[0].url, talk.url);
  assert.equal(view.main.frame, undefined, 'and never wears the advert\'s picture');
  assert.equal(popupView([talk], [advert, watching({ duration: 834, width: 854, height: 480, frame: 'data:talk' })], {}).main.frame, 'data:talk');
});

test('playing beats paused, then a real video beats a looping clip, sound beats muted, big beats small', () => {
  const file = (name, duration) => ({ kind: 'file', url: `https://c.example/${name}.mp4`, duration, video: true, audio: true, width: 1280, height: 720 });
  const items = [file('one', 20), file('two', 50)];
  const on = (more) => watching({ width: 1280, height: 720, ...more });
  const main = (a, b) => popupView(items, [on({ duration: 20, ...a }), on({ duration: 50, ...b })], {}).main.clock;
  assert.equal(main({ paused: true, area: 9e5 }, { area: 1e5 }), '0:50');
  assert.equal(main({ loop: true, area: 9e5 }, { area: 1e5 }), '0:50');
  assert.equal(main({ muted: true, area: 9e5 }, { area: 1e5 }), '0:50');
  assert.equal(main({ area: 1e5 }, { area: 9e5 }), '0:50');
  const both = popupView(items, [on({ duration: 20 }), on({ duration: 50, area: 9e5, frame: 'data:two' })], {});
  assert.deepEqual(rows(both), [['0:20 video', 'Also playing, 720p']]);
});

test('a direct player is matched by its source', () => {
  // Reddit's post plays its packaged MP4 directly; a promoted video streams from the same CDN beside it.
  const items = [
    { kind: 'hls', url: 'https://v.redd.it/ad123/HLSPlaylist.m3u8?f=hd', duration: 39 },
    { kind: 'file', url: 'https://packaged-media.redd.it/post/pb/m2-res_600p.mp4?m=DASHPlaylist.mpd', duration: 39, video: true, audio: true },
  ];
  assert.equal(popupView(items, [watching({ src: items[1].url, duration: 39, width: 480, height: 600 })], {}).main.copies[0].url, items[1].url);
});

test('of two videos of one length, the shape on screen decides, then the address, then the one fetched last', () => {
  const file = (name, asset, seen, width = 720, height = 1280) => ({ kind: 'file', url: fb(name, asset, 'xpv_progressive', { video_id: asset }), duration: 15, video: true, audio: true, width, height, seen });
  const main = (items, tabUrl) => popupView(items, [watching({ duration: 15, width: 720, height: 1280 })], { tabUrl }).main.videoId;
  assert.equal(main([file('x', 1, 9), file('y', 2, 5)]), '1', 'the newer');
  assert.equal(main([file('x', 1, 9), file('y', 2, 5)], 'https://www.facebook.com/reel/2'), '2', 'the address');
  assert.equal(main([file('x', 1, 9), file('y', 2, 5, 1280, 720)], 'https://www.facebook.com/reel/2'), '1', 'the shape on screen');
  // TikTok keeps each video in its own folder under one file name: same length and size, still two videos.
  const tt = (id, seen) => [
    { kind: 'file', url: `https://v16.example/tos/${id}/media-video-hvc1/?a=1`, duration: 15, video: true, audio: false, width: 1080, height: 1920, seen },
    { kind: 'file', url: `https://v16.example/tos/${id}/media-audio-und-mp4a/?a=1`, duration: 15, video: false, audio: true, seen },
  ];
  const view = popupView([...tt('AAA', 1), ...tt('BBB', 2)], [watching({ duration: 15, width: 1080, height: 1920 })], {});
  assert.match(view.main.copies[0].url, /BBB/);
  assert.match(view.main.copies[0].audioUrl, /BBB/, 'with its own sound');
  assert.equal(view.others.length, 1);
});

test('nothing playing: the only video is offered, several are not guessed between', () => {
  const lake = { kind: 'file', url: 'https://c.example/lake.mp4', duration: 834, video: true, audio: true, width: 1920, height: 1080 };
  const one = popupView([lake], [watching({ started: false, src: lake.url, duration: 834 })], {});
  assert.equal(one.main.facts, 'Not playing. 1080p, with sound');
  const several = popupView(nineRows(), [], { av1: true });
  assert.equal(several.main, null);
  assert.equal(several.others.length, 3);
  const named = popupView(nineRows(), [], { tabUrl: REEL_A, av1: true });
  assert.equal(named.main.videoId, '111', 'the address names one');
  // Something Komizo cannot match is playing, and it is not the length of the video the address names.
  assert.equal(popupView(nineRows(), [watching({ duration: 300 })], { tabUrl: REEL_A, av1: true }).main, null);
  assert.equal(popupView(nineRows(), [watching({ duration: 0 })], { tabUrl: REEL_A, av1: true }).main, null, 'nor its shape, when the player gives no length');
  assert.deepEqual(popupView([], [], {}), { main: null, others: [] });
});

test('live and refused videos say so instead of offering a grab', () => {
  const live = popupView([{ kind: 'hls', url: 'https://c.example/live.m3u8', live: true }], [watching({ duration: 0, live: true })], {});
  assert.equal(live.main.live, true);
  assert.deepEqual(live.main.copies, []);
  assert.equal(live.main.facts, 'Live now, so there is no finished video yet.');
  // Twitch fetches a stream's playlist under two addresses; an advert's player may come and go beside it.
  const two = popupView([{ kind: 'hls', url: 'https://c.example/a.m3u8', live: true, seen: 1 }, { kind: 'hls', url: 'https://c.example/b.m3u8', live: true, seen: 2 }], [watching({ duration: 36 })], {});
  assert.equal(two.main.live, true);
  assert.deepEqual(two.others, [], 'a row that can only be refused is no use beside a main video');
  const drm = popupView([{ kind: 'mpd', url: 'https://c.example/v.mpd', error: 'This stream is protected (DRM) and cannot be saved.' }], [watching({ duration: 245 })], {});
  assert.equal(drm.main.error, 'This stream is protected (DRM) and cannot be saved.');
  assert.equal(drm.main.clock, '4:05', 'the length on screen, when Komizo has none');
  const beside = popupView([{ kind: 'mpd', url: 'https://c.example/v.mpd', error: 'Protected' }, { kind: 'file', url: 'https://c.example/trailer.mp4', duration: 9, video: true, audio: true }], [watching({ duration: 245 })], {});
  assert.equal(beside.main.error, 'Protected', 'also beside a file it cannot be');
  // One stream fetched under two links is one video, and the link that opens is the one used.
  const twice = popupView([
    { kind: 'hls', url: 'https://c.example/p.m3u8?t=1', error: 'The server answered 403' },
    { kind: 'hls', url: 'https://c.example/p.m3u8?t=2', duration: 72 },
    { kind: 'hls', url: 'https://ads.example/schedule.m3u8', error: 'Not an HLS playlist.' },
  ], [watching({ duration: 72 })], {});
  assert.equal(twice.main.copies[0].url, 'https://c.example/p.m3u8?t=2');
  assert.deepEqual(rows(twice), [['Video', 'Komizo cannot open this link']]);
  // Two videos behind one address (a ?v= parameter) have different lengths and both stay.
  assert.equal(popupView([{ kind: 'mpd', url: 'https://f.example/m.mpd?v=1', duration: 30 }, { kind: 'mpd', url: 'https://f.example/m.mpd?v=2', duration: 95 }], [], {}).others.length, 2);
});

test('the name over the button: the page title, or whose video it is when that only names the site', () => {
  assert.equal(videoName('A boat on the lake'), 'A boat on the lake');
  assert.equal(videoName('Facebook'), 'Facebook video');
  assert.equal(videoName('X'), 'X video');
  assert.equal(videoName(''), 'Video');
});

// MARK: Telling videos apart

const clip = (name, duration, more) => ({ kind: 'file', url: `https://c.example/${name}`, duration, video: true, audio: true, width: 1280, height: 720, codec: 'avc1', ...more });
const picture = (name, duration, more) => clip(name, duration, { audio: false, ...more });
const track = (name, duration, more) => ({ kind: 'file', url: `https://c.example/${name}`, duration, video: false, audio: true, ...more });
const wide = (more) => watching({ width: 1280, height: 720, ...more });
const saved = (entry) => [entry.copies[0].url, entry.copies[0].audioUrl].filter(Boolean).map((u) => u.replace('https://c.example/', '')).join(' + ');
const everything = (view) => [view.main, ...view.others].filter(Boolean).map(saved).sort();

test('silent clips of nearly one length are separate videos, and the one playing is the one saved', () => {
  const items = [picture('clipA.mp4', 6), picture('clipB.mp4', 6.3, { width: 1920, height: 1080 }), picture('clipC.mp4', 6.6, { width: 1920, height: 1080 })];
  const view = popupView(items, [wide({ src: items[0].url, duration: 6 })], {});
  assert.equal(saved(view.main), 'clipA.mp4');
  assert.equal(view.main.facts, '720p, no sound');
  assert.deepEqual(everything(view), ['clipA.mp4', 'clipB.mp4', 'clipC.mp4']);
  // One length, and even names that could be two sizes: without a sound kept apart, nothing says they are one video.
  assert.equal(popupView([picture('clip1.mp4', 6), picture('clip2.mp4', 6, { width: 1920, height: 1080 })], [], {}).others.length, 2);
});

test('sizes of one picture are one video only when nothing speaks against it', () => {
  const sizes = (more = {}, sounds = [track('v-a.mp4', 30)]) => popupView([picture('v-360.mp4', 30, { width: 640, height: 360 }), picture('v-1080.mp4', 30.04, { width: 1920, height: 1080, ...more }), ...sounds], [wide({ duration: 30, width: 640, height: 360 })], {});
  assert.deepEqual(everything(sizes()), ['v-1080.mp4 + v-a.mp4'], 'two sizes and their one sound');
  assert.equal(sizes().main.facts, '1080p, with sound');
  assert.equal(everything(sizes({ duration: 30.4 })).length, 2, 'the length is only close');
  assert.equal(everything(sizes({ height: 1920, width: 1080 })).length, 2, 'another shape');
  assert.equal(everything(sizes({ width: 640, height: 360 })).length, 2, 'the same size and codec: two files, so two videos');
  assert.equal(everything(sizes({ url: 'https://c.example/other-1080.mp4' })).length, 2, 'another name');
  assert.equal(everything(sizes({ url: 'https://c.example/b/v-1080.mp4' })).length, 2, 'another folder');
  assert.equal(everything(sizes({}, [track('v-a.mp4', 30), track('w-a.mp4', 30.1)])).length, 2, 'two sounds, so perhaps two videos');
});

test('two videos of one length with their sounds in one folder each keep their own sound', () => {
  const items = [picture('a-v.mp4', 30), track('a-a.mp4', 30, { size: 5 }), picture('b-v.mp4', 30, { width: 1920, height: 1080 }), track('b-a.mp4', 30, { size: 9 })];
  assert.deepEqual(everything(popupView(items, [], {})), ['a-v.mp4 + a-a.mp4', 'b-v.mp4 + b-a.mp4']);
  // Names that say nothing: the sound closest in length, then the one fetched along with the picture, then the biggest.
  const hashed = (sounds) => saved(popupView([picture('9f3e.mp4', 30, { seen: 5000 }), ...sounds], [], {}).main);
  assert.equal(hashed([track('k1.mp4', 30.8, { seen: 5000, size: 9 }), track('m1.mp4', 30, { seen: 60000, size: 1 })]), '9f3e.mp4 + m1.mp4');
  assert.equal(hashed([track('k1.mp4', 30, { seen: 60000, size: 9 }), track('m1.mp4', 30, { seen: 5000, size: 1 })]), '9f3e.mp4 + m1.mp4');
  assert.equal(hashed([track('k1.mp4', 30, { seen: 5000, size: 1 }), track('m1.mp4', 30, { seen: 5000, size: 9 })]), '9f3e.mp4 + m1.mp4');
});

test('files behind one path are one video only when they are the same file', () => {
  const two = (a, b) => popupView([clip('get.php?id=1', 15, { size: 700, ...a }), clip('get.php?id=2', 15, { size: 700, ...b })], [wide({ src: 'https://c.example/get.php?id=1', duration: 15 })], {});
  assert.deepEqual(everything(two({}, {})), ['get.php?id=1'], 'one file under two signed links');
  for (const other of [{ duration: 15.3 }, { width: 1920, height: 1080 }, { codec: 'hvc1' }, { size: 701 }, { size: undefined }]) {
    const view = two({}, other);
    assert.equal(saved(view.main), 'get.php?id=1', JSON.stringify(other));
    assert.equal(view.others.length, 1, JSON.stringify(other));
  }
  assert.equal(popupView([clip('get.php?id=1', 15), clip('get.php?id=2', 15)], [], {}).others.length, 2, 'their bytes were never counted');
  // Streams: a link Komizo could not open never ties two different videos together.
  const stream = (v, more) => ({ kind: 'mpd', url: `https://c.example/m.mpd?v=${v}`, ...more });
  const items = [stream(1, { duration: 30 }), stream(3, { error: 'The server answered 403' }), stream(2, { duration: 95 })];
  for (const order of [items, items.slice().reverse()]) assert.equal(everything({ others: popupView(order, [], {}).others.filter((o) => o.copies.length) }).length, 2);
  assert.equal(popupView([stream(1, { duration: 30 }), stream(2, { duration: 30.3 })], [], {}).others.length, 2, 'nearly one length');
});

test('the length on screen picks the video, not the one fetched last', () => {
  const main = (a, b, on, more = {}) => saved(popupView([clip('a.mp4', a, { seen: 1 }), clip('b.mp4', b, { seen: 2, ...more })], [wide({ duration: on })], {}).main);
  assert.equal(main(20, 20.6, 20), 'a.mp4');
  assert.equal(main(20, 20.4, 20), 'a.mp4');
  assert.equal(main(10, 10.9, 10), 'a.mp4');
  assert.equal(main(10.9, 10, 10.9), 'a.mp4');
  assert.equal(main(600, 612, 600), 'a.mp4');
  // A stream says how big it can get, not the size on screen, so a neighbour of exactly that size proves nothing.
  const talk = { kind: 'hls', url: 'https://c.example/talk.m3u8', duration: 20, video: true, audio: true, width: 1920, height: 1080, seen: 1 };
  assert.equal(saved(popupView([talk, clip('b.mp4', 20.9, { seen: 2 })], [wide({ duration: 20 })], {}).main), 'talk.m3u8');
  assert.equal(saved(popupView([{ ...talk, kind: 'file' }, clip('b.mp4', 20.4, { seen: 2 })], [wide({ duration: 20 })], {}).main), 'talk.m3u8');
  // When only the neighbour is known, it is not passed off as the video on screen.
  for (const [on, other] of [[10, 10.9], [600, 612]]) {
    const view = popupView([clip('b.mp4', other)], [wide({ duration: on })], {});
    assert.equal(view.main, null);
    assert.deepEqual(everything(view), ['b.mp4']);
  }
  assert.equal(popupView([clip('b.mp4', 10, { width: 720, height: 1280 }), clip('c.mp4', 50)], [wide({ duration: 10 })], {}).main, null, 'nor one of another shape');
  // Facebook's addresses give whole seconds, cut short.
  const table = { kind: 'dash', videoId: '5', url: 'https://c.example/v.mp4', audioUrl: 'https://c.example/a.mp4', duration: 165, width: 1280, height: 720, codec: 'avc1' };
  assert.equal(saved(popupView([table, clip('c.mp4', 165.6, { seen: 9 })], [wide({ duration: 165.97 })], {}).main), 'v.mp4 + a.mp4');
  assert.equal(popupView([table, clip('v.mp4', 165.97, { videoId: '5' })], [], {}).main.clock, '2:46', 'a length read from the file is better');
  // A stream's pieces add up to a little more or less than its player says; not to 12 seconds more.
  assert.equal(saved(popupView([{ ...talk, duration: 604 }, clip('c.mp4', 50)], [wide({ duration: 600 })], {}).main), 'talk.m3u8');
  assert.equal(popupView([{ ...talk, duration: 612 }], [wide({ duration: 600 })], {}).main, null);
});

test('two videos of one length: the popup says so, and the other one comes first in the list', () => {
  const items = [clip('a.mp4', 15, { seen: 1 }), clip('b.mp4', 15.1, { seen: 2 }), clip('c.mp4', 80, { seen: 3 })];
  const view = popupView(items, [wide({ duration: 15, frame: 'data:image/jpeg,x' })], {});
  assert.equal(view.main.unsure, true);
  assert.equal(view.main.facts, '720p, with sound. One below is about as long.');
  assert.equal(saved(view.main), 'a.mp4', 'the closest, when it has to guess');
  assert.deepEqual(view.others.map(saved), ['b.mp4', 'c.mp4']);
  assert.equal(view.others[0].frame, undefined, 'the picture on screen is not put on a row that may be the other one');
  assert.equal(popupView(items, [wide({ src: items[0].url, duration: 15 })], {}).main.unsure, false, 'the player names its file');
  assert.equal(saved(popupView([{ ...items[0], width: 1920, height: 1080 }, items[1]], [wide({ duration: 15 })], {}).main), 'b.mp4', 'of the two, the one of the size on screen');
  const beside = popupView(items, [wide({ src: items[2].url, duration: 80, area: 9e5 }), wide({ duration: 15, frame: 'data:image/jpeg,x' })], {});
  assert.equal(saved(beside.main), 'c.mp4');
  assert.ok(beside.others.every((o) => !o.frame), 'nor on either row, when a third is the main one');
  const named = [{ ...items[0], videoId: '1' }, { ...items[1], videoId: '2' }];
  assert.equal(popupView(named, [wide({ duration: 15 })], { tabUrl: REEL_A.replace('111', '1') }).main.unsure, false, 'the address names one');
});

test('a VP9 track a Mac cannot play is never offered as a silent video', () => {
  const ig = (name, tag, more) => ({ kind: 'file', url: fb(name, 7, tag), duration: 30, width: 720, height: 1280, ...more });
  const vp9 = ig('v', 'dash_vp9_720p', { video: true, audio: false }), sound = ig('a', 'dash_ln_heaac_vbr3_audio', { video: false, audio: true });
  const on = [watching({ duration: 30, width: 720, height: 1280 })], context = { tabUrl: 'https://www.instagram.com/reel/x/', av1: true };
  const view = popupView([vp9, sound], on, context);
  assert.deepEqual(view.main.copies, []);
  assert.equal(view.main.error, 'This video is in a format a Mac cannot play.');
  assert.deepEqual(view.others, []);
  assert.match(popupView([vp9, sound, ig('h', 'dash_h264_360p', { video: true, audio: false, width: 360, height: 640 })], on, context).main.copies.map((c) => c.url).join(), /^[^,]*\/h\.mp4[^,]*$/, 'the copy that plays, though smaller');
});

test('the only file on a page is not the main video while something else plays', () => {
  const trailer = clip('trailer.mp4', 30);
  const view = popupView([trailer], [wide({ duration: 3600, frame: 'data:image/jpeg,x' })], {});
  assert.equal(view.main, null);
  assert.deepEqual(rows(view), [['0:30 video', '720p, with sound']]);
  assert.equal(popupView([trailer], [wide({ duration: 0, width: 720, height: 1280 })], {}).main, null, 'told by its shape, when the player gives no length');
  assert.equal(saved(popupView([trailer], [wide({ duration: 0 })], {}).main), 'trailer.mp4', 'nothing says it is another');
  // Sound played through a <video> element has no picture to compare.
  assert.equal(popupView([track('talk.m4a', 1800)], [watching({ duration: 1800, width: 0, height: 0 })], {}).main.sound, true);
});

test('a reel known by its address alone shows its picture and does not claim to stand still', () => {
  const items = [{ kind: 'page', url: REEL_A, videoId: '111' }, clip('b.mp4', 40)];
  const { main } = popupView(items, [watching({ videoId: '111', frame: 'data:image/jpeg,x' })], { tabUrl: REEL_A });
  assert.deepEqual([main.facts, main.clock, main.frame], ['Up to 720p, with sound', '0:10', 'data:image/jpeg,x']);
  const still = popupView(items, [watching({ videoId: '111', started: false, paused: true, box: { x: 0 } })], { tabUrl: REEL_A }).main;
  assert.deepEqual([still.facts, still.box], ['Not playing. Up to 720p, with sound', { x: 0 }]);
});

test('Facebook\'s own file goes before reading the page, with the sound of the small one until its own is known', () => {
  const listed = (id, asset, more = '') => `"dash_manifest_url":"https:\\/\\/www.facebook.com\\/dash_mpd_debug.mpd?v=${id}&x=1","browser_native_sd_url":"${fb(`sd${id}`, asset, 'xpv_progressive.sve_sd')}"${more}`;
  const hd = (name, asset) => `,"browser_native_hd_url":"${fb(name, asset, 'xpv_progressive.dash_h264-basic-gen2_720p')}"`;
  const found = findInPage(listed(111, 911, hd('hd111', 911)) + listed(222, 922) + hd('hd222', 922) + hd('stray', 933));
  assert.deepEqual(found.map((i) => [/\/v\/(\w+)/.exec(i.url)[1], i.videoId, i.native]),
    [['hd111', '111', 'hd'], ['hd222', '222', 'hd'], ['stray', undefined, undefined], ['sd111', '111', 'sd'], ['sd222', '222', 'sd']]);
  const main = (items) => popupView([{ kind: 'page', url: REEL_A, videoId: '111' }, ...items], [watching({ videoId: '111' })], { tabUrl: REEL_A }).main;
  const unread = main(found);
  assert.deepEqual(unread.copies.map((c) => c.kind), ['dash', 'page', 'file']);
  assert.match(unread.copies[0].url, /hd111/);
  assert.match(unread.copies[0].audioUrl, /sd111/);
  assert.equal(unread.facts, '720p, with sound');
  const read = main(found.map((i) => (i.native === 'hd' ? { ...i, video: true, audio: true, width: 704, height: 1254, duration: 10 } : i)));
  assert.deepEqual([read.copies[0].kind, read.copies[0].audioUrl, read.facts], ['file', undefined, '704p, with sound']);
});

test('Komizo reading a Facebook page takes what it finds there, so its size is a limit, not a promise', () => {
  const items = [{ kind: 'file', url: fb('v', 5, 'dash_h264_360p', { video_id: 5 }), duration: 9, video: true, audio: false, width: 360, height: 640 },
    { kind: 'file', url: fb('a', 5, 'dash_audio', { video_id: 5 }), duration: 9, video: false, audio: true }];
  const view = popupView(items, [watching({ duration: 9 })], { tabUrl: 'https://www.facebook.com/', av1: true });
  assert.equal(view.main.facts, 'Up to 720p, with sound');
  assert.deepEqual(view.main.copyFacts, ['Up to 720p, with sound', '360p, with sound']);
  // A copy known to be that big goes first.
  for (const codec of ['avc1', undefined]) {
    const known = items.concat({ kind: 'file', url: fb('hd', 5, 'xpv_progressive', { video_id: 5 }), duration: 9, video: true, audio: true, width: 720, height: 1280, codec });
    assert.equal(popupView(known, [watching({ duration: 9 })], { tabUrl: 'https://www.facebook.com/', av1: true }).main.facts, '720p, with sound');
  }
});

test('a sound of its own is kept beside a video that already has one', () => {
  const view = popupView([clip('v.mp4', 300), track('listen.mp3', 300.5, { contentType: 'audio/mpeg' })], [wide({ duration: 300 })], {});
  assert.equal(saved(view.main), 'v.mp4');
  assert.deepEqual(rows(view), [['Sound', '5:01']]);
  // Beside a silent picture it is that picture's sound, unless it is seconds longer.
  assert.deepEqual(everything(popupView([picture('v.mp4', 300), track('v-a.mp4', 300.5)], [], {})), ['v.mp4 + v-a.mp4']);
  assert.deepEqual(everything(popupView([picture('v.mp4', 300), track('listen.mp3', 306)], [], {})), ['listen.mp3', 'v.mp4']);
  assert.equal(popupView([track('t.mp3?range=0-9', 40), track('t.mp3', 40)], [], {}).others.length, 0, 'one sound known twice is one row, here the main item');
});

test('the second copy is called smaller only when it is', () => {
  const av1 = (height) => ({ kind: 'dash', videoId: '1', url: 'https://c.example/v.mp4', audioUrl: 'https://c.example/a.mp4', duration: 9, width: height * 16 / 9, height, codec: 'av01' });
  const second = (height) => rows(popupView([av1(height)], [wide({ duration: 9 })], { tabUrl: 'https://www.facebook.com/reel/1', av1: true }));
  assert.deepEqual(second(1080), [['This video, smaller', 'Up to 720p, plays on any device']]);
  assert.deepEqual(second(720), [['This video, for any device', 'Up to 720p, with sound']]);
});

test('the popup\'s pictures come from the browser itself, never from the network', () => {
  const lake = clip('lake.mp4', 834);
  const view = popupView([lake, clip('two.mp4', 20)], [wide({ started: false, src: lake.url, duration: 834, poster: 'https://posters.example/1.jpg', box: { x: 0, y: 0, width: 1, height: 1 } })], {});
  assert.doesNotMatch(JSON.stringify(view), /posters/);
  const read = (name) => require('node:fs').readFileSync(require('node:path').join(__dirname, '..', name), 'utf8');
  assert.match(read('popup.html'), /<meta http-equiv="Content-Security-Policy" content="img-src 'self' data:">/);
  for (const name of ['popup.js', 'background.js', 'content.js']) assert.doesNotMatch(read(name), /ogImage|pagePicture|poster: v\.poster/, name);
});

test('of a video\'s copies: never WebM first, then the biggest, then the codec more players know', () => {
  const copy = (name, more) => clip(`${name}?efg=${efg(3, '')}`, 20, more);
  const first = (...copies) => saved(popupView(copies, [], { av1: true }).main).split('?')[0];
  assert.equal(first(copy('big.webm', { width: 1920, height: 1080, codec: undefined }), copy('small.mp4')), 'small.mp4');
  assert.equal(first(copy('big', { width: 1920, height: 1080, codec: undefined, contentType: 'video/webm' }), copy('small.mp4')), 'small.mp4');
  assert.equal(first(copy('small.mp4'), copy('big.mp4', { width: 1920, height: 1080 })), 'big.mp4');
  const mixed = popupView([copy('silent.mp4', { audio: false, width: 1920, height: 1080 }), copy('sound.mp4')], [], {}).main;
  assert.deepEqual(mixed.copyFacts, ['720p, with sound'], 'a refused grab never falls back to a silent copy');
  // One file that carries both ids ties the page's table (video id) to the player's files (asset id).
  const table = { kind: 'dash', videoId: '8', url: 'https://c.example/t.mp4', audioUrl: 'https://c.example/ta.mp4', duration: 20, width: 1280, height: 720, codec: 'avc1' };
  assert.equal(popupView([table, copy('player.mp4'), clip(`both.mp4?efg=${efg(3, '', { video_id: 8 })}`, 20)], [], {}).main.copies.length, 3);
  for (const order of [['av01', 'avc1'], ['avc1', 'av01']]) assert.equal(first(...order.map((codec) => copy(`${codec}.mp4`, { codec }))), 'avc1.mp4');
});

test('an advert is never matched to a video of its length', () => {
  const advert = wide({ src: 'https://redirector.gvt1.com/videoplayback/id/2b', duration: 30, area: 9e5 });
  assert.equal(saved(popupView([clip('teaser.mp4', 30), clip('talk.mp4', 834)], [advert, wide({ duration: 834, paused: true })], {}).main), 'talk.mp4');
});

test('the address does not name what plays when the length differs, and unread streams are not guessed between', () => {
  // The square video the address names, and a square one of another length on screen.
  assert.equal(popupView(nineRows(), [watching({ duration: 300, width: 720, height: 720 })], { tabUrl: REEL_A, av1: true }).main, null);
  const unread = ['x', 'y'].map((n) => ({ kind: 'hls', url: `https://${n}.example/v.m3u8`, error: `Refused ${n}` }));
  assert.equal(popupView(unread, [watching({ duration: 70 })], {}).main, null);
});

test('the other videos: what plays first, then the newest, what cannot be opened last', () => {
  const items = [{ kind: 'hls', url: 'https://x.example/v.m3u8', error: 'Refused', seen: 9 }, clip('old.mp4', 20, { seen: 1 }), clip('new.mp4', 40, { seen: 5 }), clip('playing.mp4', 60, { seen: 0 }), clip('main.mp4', 80)];
  const view = popupView(items, [wide({ duration: 80 }), wide({ duration: 60, area: 1 })], {});
  assert.deepEqual(view.others.map((o) => (o.copies[0] || { url: 'none' }).url.split('/').pop()), ['playing.mp4', 'new.mp4', 'old.mp4', 'none']);
});

test('counts in front of a Facebook title are not part of the name', () => {
  const name = 'Happy Thanksgiving from the station! | NASA';
  assert.equal(bestTitle('Facebook', `378K views · 6.3K reactions | ${name}`), name);
  assert.equal(bestTitle(`1.2M views · 40 comments | ${name}`), name);
  assert.equal(bestTitle('100 views of a lake | Park'), '100 views of a lake | Park');
});

// MARK: Every page seen so far, in one table

// What the popup must say of each page. A change to the matching rules is a change to all of these at once.
// main: what the main button saves (picture + sound), or null; unsure: whether another fits as well; others: the rows.
const stream = (name, duration, more) => ({ kind: 'hls', url: `https://c.example/${name}`, duration, video: true, audio: true, width: 1920, height: 1080, codec: 'avc1', ...more });
const at = (url, item) => ({ ...item, url });
const BILI = 'https://upos.example/upgcxcode/31/21/62131/62131_da3-1-';
const bili = (duration, width, height, more) => [at(`${BILI}30216.m4s`, track('', duration + 0.3)), at(`${BILI}100022.m4s`, picture('', duration, { width, height, codec: 'av01', ...more }))];
const biliSize = (id, width, height, host = 'upos') => at(`${BILI}${id}.m4s`.replace('upos', host), picture('', 213.6, { width, height, size: width }));
const biliSound = (id, host = 'upos') => at(`${BILI}${id}.m4s`.replace('upos', host), track('', 213.6, { size: 9 }));
const on1080 = wide({ duration: 213.6, width: 1920, height: 1080 });
const tiktok = (id, duration, seen, more) => [
  at(`https://v16.example/tos/${id}/media-video-hvc1/?a=1`, picture('', duration, { width: 720, height: 1280, codec: 'hvc1', seen, ...more })),
  at(`https://v16.example/tos/${id}/media-audio-und-mp4a/?a=1`, track('', duration, { seen }))];
const old = { first: 1, seen: 1 }, fresh = { first: 11, seen: 11 }, moved = { since: 10 };
const reel = (name, id, duration, more) => [
  { kind: 'file', url: fb(`${name}v`, id + 800, 'dash_h264_720p', { video_id: id }), duration, video: true, audio: false, width: 720, height: 1280, ...more },
  { kind: 'file', url: fb(`${name}a`, id + 800, 'dash_audio', { video_id: id }), duration, video: false, audio: true, ...more }];
const PAGES = [
  // The page that started it: nine rows for three videos.
  { page: 'nine rows', items: nineRows(), on: [watching()], context: { tabUrl: REEL_A, av1: true }, main: 'B1080 + Ba', others: ['page 222', 'C576', 'A1080 + Aa'] },
  { page: 'nine rows, nothing playing, no address', items: nineRows(), on: [], context: { av1: true }, main: null, others: ['C576', 'B1080 + Ba', 'A1080 + Aa'] },
  { page: 'nine rows, nothing playing, the address names one', items: nineRows(), on: [], context: { tabUrl: REEL_A, av1: true }, main: 'A1080 + Aa', others: ['page 111', 'C576', 'B1080 + Ba'] },

  // Facebook says which video each player holds, also when nothing was seen of its files.
  { page: 'a reel opened from the feed, known by its address alone', items: [{ kind: 'page', url: REEL_A, videoId: '111' }, clip('b.mp4', 40)], on: [watching({ videoId: '111' })], context: { tabUrl: REEL_A }, main: 'page 111', others: ['b'] },
  { page: 'the next reel, while the address still names the last', items: [{ kind: 'page', url: REEL_A, videoId: '111' }], on: [watching({ videoId: '333' })], context: { tabUrl: REEL_A }, main: 'page 333', others: ['page 111'] },
  { page: 'a video in the feed as long as one that was seen', items: [clip('b.mp4', 10, { videoId: '444', width: 720, height: 1280 })], on: [watching({ videoId: '333' })], context: { tabUrl: 'https://www.facebook.com/' }, main: 'page 333', others: ['b'] },
  { page: 'a video in the feed whose files name no video', items: [clip('a.mp4', 10, { width: 720, height: 1280 })], on: [watching({ videoId: '333' })], context: { tabUrl: 'https://www.facebook.com/' }, main: 'a' },
  { page: 'an id on another site is that site\'s own', items: [clip('b.mp4', 40)], on: [watching({ videoId: '333' })], context: { tabUrl: 'https://video.example/' }, main: null, others: ['b'] },

  // Neighbours of nearly one length: what is on screen, what was fetched after it.
  ...[[20, 20.6], [20, 20.4], [10, 10.9], [600, 612], [10.9, 10], [20.6, 20]].map(([a, b]) => (
    { page: `${a} s on screen, ${b} s fetched later`, items: [clip('a.mp4', a, { seen: 1 }), clip('b.mp4', b, { seen: 2 })], on: [wide({ duration: a })], main: 'a', others: ['b'] })),
  { page: '20 s on screen, 20.2 s fetched later: too close to be sure', items: [clip('a.mp4', 20, { seen: 1 }), clip('b.mp4', 20.2, { seen: 2 })], on: [wide({ duration: 20 })], main: 'a', unsure: true, others: ['b'] },
  { page: '20 s on screen, 19.4 s fetched later: a rounded-up length never beats an exact one', items: [clip('a.mp4', 20, { width: 1920, height: 1080, seen: 1 }), clip('b.mp4', 19.4, { seen: 2 })], on: [wide({ duration: 20 })], main: 'a', unsure: true, others: ['b'] },
  ...[[10, 10.9], [600, 612], [20.6, 20]].map(([on, b]) => (
    { page: `${on} s on screen, only a ${b} s file known`, items: [clip('b.mp4', b)], on: [wide({ duration: on })], main: null, others: ['b'] })),
  { page: 'a file the player opens itself has its exact length', items: [clip('b.mp4', 19.4)], on: [wide({ src: 'https://c.example/unseen.mp4', duration: 20 })], main: null, others: ['b'] },

  // Bilibili's player rounds its length up to a whole second; the three videos the re-check opened.
  ...[[313.366, 314, 640, 360], [199.333, 200, 512, 288], [2055.335, 2056, 480, 360]].map(([file, on, width, height]) => (
    { page: `Bilibili, ${file} s played as ${on} s`, items: bili(file, width, height), on: [watching({ duration: on, width, height })], context: { av1: true }, main: '62131_da3-1-100022 + 62131_da3-1-30216' })),
  { page: 'Bilibili with a neighbour a little longer: the rounded one, closest', items: [...bili(313.366, 640, 360, { seen: 1 }), clip('b.mp4', 314.3, { width: 640, height: 360, seen: 2 })], on: [watching({ duration: 314, width: 640, height: 360 })], context: { av1: true }, main: '62131_da3-1-100022 + 62131_da3-1-30216', unsure: true, others: ['b'] },
  { page: 'Bilibili, two sizes and one sound', items: [biliSize(30080, 1920, 1080), biliSize(30064, 1280, 720), biliSound(30280)], on: [on1080], main: '62131_da3-1-30080 + 62131_da3-1-30280' },
  { page: 'Bilibili, two sizes and two sounds', items: [biliSize(30080, 1920, 1080), biliSize(30064, 1280, 720), biliSound(30280), biliSound(30232)], on: [on1080], main: '62131_da3-1-30080 + 62131_da3-1-30280' },
  { page: 'Bilibili, two sizes on two servers', items: [biliSize(30080, 1920, 1080), biliSize(30064, 1280, 720, 'mirror'), biliSound(30280)], on: [on1080], main: '62131_da3-1-30080 + 62131_da3-1-30280' },
  { page: 'Bilibili, one size on two servers', items: [biliSize(30080, 1920, 1080), biliSize(30080, 1920, 1080, 'mirror'), biliSound(30280), biliSound(30280, 'mirror')], on: [on1080], main: '62131_da3-1-30080 + 62131_da3-1-30280' },

  // A stream's stated shape is its biggest version's, or just 16:9.
  { page: 'Mux\'s test stream at its smallest size', items: [stream('x36xhzz.m3u8', 634.634)], on: [watching({ duration: 634.634, width: 320, height: 184 })], main: 'x36xhzz' },
  { page: 'the same beside a neighbour of nearly its length and just its shape', items: [stream('x36xhzz.m3u8', 634.634, { seen: 1 }), clip('b.mp4', 635, { width: 320, height: 184, seen: 2 })], on: [watching({ duration: 634.634, width: 320, height: 184 })], main: 'x36xhzz', others: ['b'] },
  { page: 'a wide film whose playlist says 16:9', items: [stream('film.m3u8', 600)], on: [wide({ duration: 600, width: 1920, height: 800 })], main: 'film' },
  { page: 'an upright video whose playlist says 16:9', items: [stream('reel.m3u8', 40)], on: [watching({ duration: 40 })], main: 'reel' },
  { page: 'two streams of nearly one length: the upright one is on screen', items: [stream('reel.m3u8', 40.4, { width: 1080, height: 1920, seen: 1 }), stream('talk.m3u8', 40, { seen: 2 })], on: [watching({ duration: 40 })], main: 'reel', others: ['talk'] },
  { page: 'two streams of one length: the shape decides, not surely', items: [stream('wide.m3u8', 40, { width: 1920, height: 800, seen: 1 }), stream('talk.m3u8', 40, { seen: 2 })], on: [wide({ duration: 40, width: 960, height: 400 })], main: 'wide', unsure: true, others: ['talk'] },
  { page: 'a stream far from the length on screen', items: [stream('talk.m3u8', 612)], on: [wide({ duration: 600 })], main: null, others: ['talk'] },

  // TED's talk, with an advert playing over it.
  { page: 'TED under its advert', items: [stream('talk.m3u8', 834)], on: [wide({ src: 'https://redirector.gvt1.com/videoplayback/id/2b', duration: 30, area: 9e5 })], main: 'talk' },
  { page: 'TED under its advert, the talk stopped below it', items: [stream('talk.m3u8', 834), clip('teaser.mp4', 30)], on: [wide({ src: 'https://redirector.gvt1.com/videoplayback/id/2b', duration: 30, area: 9e5 }), wide({ duration: 834, paused: true })], main: 'talk', others: ['teaser'] },

  { page: 'TikTok, a feed', items: [at('https://v16.example/obj/ocLONLL/', clip('', 25.333, { width: 1080, height: 1920, seen: 1 })), ...tiktok('AAA', 101, 2), ...tiktok('BBB', 50, 3)], on: [watching({ duration: 25.333332, width: 1080, height: 1920 })], main: 'ocLONLL', others: ['BBB/media-video-hvc1 + BBB/media-audio-und-mp4a', 'AAA/media-video-hvc1 + AAA/media-audio-und-mp4a'] },
  { page: 'TikTok, two videos of one length and size', items: [...tiktok('AAA', 15, 1), ...tiktok('BBB', 15, 2)], on: [watching({ duration: 15, width: 720, height: 1280 })], main: 'BBB/media-video-hvc1 + BBB/media-audio-und-mp4a', unsure: true, others: ['AAA/media-video-hvc1 + AAA/media-audio-und-mp4a'] },

  { page: 'a lone trailer while an hour-long video plays', items: [clip('trailer.mp4', 30)], on: [wide({ duration: 3600 })], main: null, others: ['trailer'] },
  { page: 'a lone trailer, nothing playing', items: [clip('trailer.mp4', 30)], on: [], main: 'trailer' },
  { page: 'a tie', items: [clip('a.mp4', 15, { seen: 1 }), clip('b.mp4', 15, { seen: 2 })], on: [wide({ duration: 15 })], main: 'b', unsure: true, others: ['a'] },
  { page: 'nothing playing, two videos', items: [clip('a.mp4', 15, { seen: 1 }), clip('b.mp4', 40, { seen: 2 })], on: [], main: null, others: ['b', 'a'] },
  { page: 'another shape', items: [clip('b.mp4', 10, { width: 720, height: 1280 })], on: [wide({ duration: 10 })], main: null, others: ['b'] },

  // Sounds kept apart.
  { page: 'two videos with their own sounds', items: [picture('a-v.mp4', 30, { seen: 1 }), track('a-a.mp4', 30, { seen: 1 }), picture('b-v.mp4', 30.2, { seen: 2 }), track('b-a.mp4', 30.2, { seen: 2 })], on: [wide({ duration: 30 })], main: 'a-v + a-a', unsure: true, others: ['b-v + b-a'] },
  { page: 'four numbered files: two videos and their two sounds', items: [picture('v101.mp4', 15, { seen: 1000 }), picture('v102.mp4', 15, { width: 1920, height: 1080, seen: 9000 }), track('v201.mp4', 15, { seen: 1000 }), track('v202.mp4', 15, { seen: 9000 })], on: [wide({ duration: 15 })], main: 'v101 + v201', unsure: true, others: ['v102 + v202'] },
  { page: 'a video with its own sound beside a narration', items: [clip('v.mp4', 300), track('listen.mp3', 300.5)], on: [wide({ duration: 300 })], main: 'v', others: ['listen'] },
  { page: 'sizes in folders named after them', items: [at('https://c.example/1080/v.mp4', picture('', 30, { width: 1920, height: 1080 })), at('https://c.example/360/v.mp4', picture('', 30, { width: 640, height: 360 })), track('sound.mp4', 30)], on: [wide({ duration: 30, width: 640, height: 360 })], main: '1080/v + sound' },

  { page: 'two servers, and names that hold no id', items: [picture('v-360.mp4', 30, { width: 640, height: 360 }), at('https://d.example/v-1080.mp4', picture('', 30, { width: 1920, height: 1080 })), track('v-a.mp4', 30)], on: [wide({ duration: 30, width: 640, height: 360 })], main: 'v-360 + v-a', unsure: true, others: ['v-1080 + v-a'] },

  // Silent clips.
  { page: 'silent clips of nearly one length', items: [picture('clipA.mp4', 6), picture('clipB.mp4', 6.3, { width: 1920, height: 1080 })], on: [wide({ src: 'https://c.example/clipA.mp4', duration: 6 })], main: 'clipA', others: ['clipB'] },
  { page: 'numbered silent clips beside music, one playing by its own address', items: [picture('clip1.mp4', 15), picture('clip2.mp4', 15, { width: 1920, height: 1080 }), track('clip-music.mp3', 15.8)], on: [wide({ src: 'https://c.example/clip1.mp4', duration: 15 })], main: 'clip1 + clip-music', others: ['clip2 + clip-music'] },
  { page: 'the next video\'s picture is here, its sound not yet', items: [picture('101.mp4', 15), track('201.mp4', 15), picture('102.mp4', 15.1, { width: 1920, height: 1080 })], on: [wide({ duration: 15 })], main: '101 + 201', unsure: true, others: ['102 + 201'] },
  { page: 'the same, with the sound named after its picture', items: [picture('a101.mp4', 15), track('a101-sound.mp4', 15), picture('a102.mp4', 15.1, { width: 1920, height: 1080 })], on: [wide({ duration: 15 })], main: 'a101 + a101-sound', unsure: true, others: ['a102 + a101-sound'] },

  // A page that changed its address without a load (`since`): what was fetched before is of the page it was. `first` and `seen` say when.
  { page: 'the next page has no video', items: [clip('a.mp4', 12, old)], on: [], context: moved, main: null, others: ['a'] },
  { page: 'the next page\'s own video has not started', items: [clip('a.mp4', 12, old), clip('b.mp4', 40, fresh)], on: [wide({ duration: 40, started: false })], context: moved, main: 'b', others: ['a'] },
  { page: 'it plays, nothing was seen of it, and it is as long as the last page\'s', items: [clip('a.mp4', 12, old)], on: [wide({ duration: 12.2 })], context: moved, main: null, others: ['a'] },
  { page: 'the same with streams', items: [stream('a.m3u8', 600, old)], on: [wide({ duration: 608 })], context: moved, main: null, others: ['a'] },
  { page: 'the same when Komizo could not read the last page\'s stream', items: [stream('a.m3u8', undefined, { ...old, error: 'no' })], on: [wide({ duration: 608 })], context: moved, main: null, others: [undefined] },
  { page: 'the last page\'s video is as long as the one on screen, which was seen', items: [clip('a.mp4', 12, old), clip('b.mp4', 12, fresh)], on: [wide({ duration: 12 })], context: moved, main: 'b', others: ['a'] },
  { page: 'back on the first page, whose video plays again', items: [clip('a.mp4', 12, { first: 1, seen: 11 }), clip('b.mp4', 40, old)], on: [wide({ duration: 12 })], context: moved, main: 'a', others: ['b'] },
  { page: 'the last page\'s player took one more piece, the next page has no video', items: [clip('a.mp4', 12, { first: 1, seen: 11 })], on: [], context: moved, main: null, others: ['a'] },
  { page: 'a player that goes on through the change, told by the pieces it fetches', items: [stream('a.m3u8', 600, { ...old, used: 11 })], on: [wide({ duration: 600 })], context: moved, main: 'a' },
  { page: 'a player that goes on with the file it names', items: [clip('a.mp4', 12, old)], on: [wide({ src: 'https://c.example/a.mp4', duration: 12 })], context: moved, main: 'a' },
  { page: 'the page itself names its only video', items: [clip('a.mp4', 12, old), { kind: 'file', url: 'https://c.example/b.mp4' }], on: [], context: moved, main: 'b', others: ['a'] },

  // Facebook: a video of the feed is fetched before its own page opens.
  { page: 'Facebook, from the feed to a reel, its files fetched before', items: [{ kind: 'page', url: REEL_A, videoId: '111' }, ...reel('A', 111, 12, old), ...reel('B', 222, 12, old)], on: [watching({ duration: 12, videoId: '111' })], context: { tabUrl: REEL_A, ...moved }, main: 'Av + Aa', others: ['Bv + Ba'] },
  { page: 'the same where the player names no video', items: [{ kind: 'page', url: REEL_A, videoId: '111' }, ...reel('A', 111, 12, old), ...reel('B', 222, 12, old)], on: [watching({ duration: 12 })], context: { tabUrl: REEL_A, ...moved }, main: 'Av + Aa', others: ['Bv + Ba'] },
  { page: 'Facebook, a reel to the next, whose files were not seen', items: [{ kind: 'page', url: REEL_A, videoId: '111' }, ...reel('B', 222, 12, old)], on: [watching({ duration: 12, videoId: '111' })], context: { tabUrl: REEL_A, ...moved }, main: 'page 111', others: ['Bv + Ba'] },
  { page: 'Facebook, a reel to the next, the last one\'s file names no video', items: [{ kind: 'page', url: REEL_A, videoId: '111' }, clip('b.mp4', 12, { width: 720, height: 1280, ...old })], on: [watching({ duration: 12, videoId: '111' })], context: { tabUrl: REEL_A, ...moved }, main: 'page 111', others: ['b'] },
  { page: 'Facebook, a reel back to the feed, nothing playing', items: reel('B', 222, 12, old), on: [], context: { tabUrl: 'https://www.facebook.com/', ...moved }, main: null, others: ['Bv + Ba'] },
  { page: 'the same with the reel named in the page\'s text', items: nineRows().slice(1, 2), on: [], context: { tabUrl: 'https://www.facebook.com/', av1: true, ...moved }, main: null, others: ['B1080 + Ba'] },
  { page: 'Facebook, a reel back to the feed, another video playing', items: reel('B', 222, 12, old), on: [watching({ duration: 12, videoId: '333' })], context: { tabUrl: 'https://www.facebook.com/', ...moved }, main: 'page 333', others: ['Bv + Ba'] },
];
const short = (url) => (/facebook\.com\/reel\/(\d+)/.exec(url) ? `page ${RegExp.$1}` : url.split('?')[0].replace(/\/$/, '').replace(/^https:\/\/(?:c\.example|cdn\.example\/v|v16\.example\/(?:tos|obj))\//, '').replace(/^https:.*\//, '').replace(/\.\w+$/, ''));
const saves = (entry) => (entry && !entry.copies.length ? undefined : entry ? [entry.copies[0].url, entry.copies[0].audioUrl].filter(Boolean).map(short).join(' + ') : null);
for (const { page, items, on, context = {}, main, unsure = false, others = [] } of PAGES) {
  test(`page: ${page}`, () => {
    const view = popupView(items, on, context);
    assert.deepEqual({ main: saves(view.main), unsure: !!(view.main && view.main.unsure), others: view.others.map(saves) }, { main, unsure, others });
  });
}
