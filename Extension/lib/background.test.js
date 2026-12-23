// background.js and content.js in a stand-in browser: which cookies leave with what a page, a link or the user starts.
const { test, before, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const vm = require('node:vm');

const SITE = 'http://www.site.example', CDN = 'http://cdn.site.example', OTHER = 'http://other.example';
const cookie = (name, domain, sameSite = 'lax') => ({ name, value: '1', domain, hostOnly: !domain.startsWith('.'), path: '/', secure: false, sameSite });
const event = () => { const listeners = []; return { listeners, addListener: (f) => listeners.push(f), removeListener: (f) => listeners.splice(listeners.indexOf(f), 1) }; };
const later = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));
let answers = [], jar = [], posts = [], fetches = [], kept = [], page = SITE + '/', incognito = false, scanned = [], nextRequest = 0;
let playing = [], lengths = {}, waiting = async () => true;

const chrome = {
  storage: { local: { get: async (d) => ({ ...d, token: 't', connected: true, media: true }), set: async () => {} }, onChanged: event() },
  action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {} },
  runtime: { sendMessage: async () => null, onMessage: event(), onInstalled: event(), onStartup: event() },
  tabs: { get: async (id) => ({ id, url: page, incognito }), onRemoved: event(), onUpdated: event(), sendMessage: async (tab, message, options) => (message.type === 'waiting' ? waiting(message, options) : { items: scanned }) },
  scripting: { executeScript: async ({ func }) => [{ result: func?.name === 'frameVideos' ? playing : null }] },
  webRequest: { onSendHeaders: event(), onHeadersReceived: event(), OnSendHeadersOptions: { EXTRA_HEADERS: 'extraHeaders' } },
  contextMenus: { removeAll: (done) => done(), create: () => {}, onClicked: event() },
  downloads: { onCreated: event(), cancel: async (id) => { kept = kept.filter((k) => k !== id); }, erase: async () => {} },
  cookies: { getAll: async ({ url }) => { const { hostname } = new URL(url); return jar.filter((c) => c.domain === hostname || (!c.hostOnly && hostname.endsWith(c.domain))); } },
};

before(async () => {
  globalThis.chrome = chrome;
  globalThis.fetch = async (url, options = {}) => {
    const path = url.startsWith('http://127.0.0.1:48512') ? new URL(url).pathname : null;
    if (path === '/status') return Response.json({ features: { media: true, av1: true } });
    if (path) { posts.push({ path, ...JSON.parse(options.body) }); return path === '/inspect' ? Response.json(posts.at(-1).items.filter((i) => lengths[i.url]).map((i) => ({ url: i.url, video: true, audio: true, width: 1280, height: 720, ...lengths[i.url] }))) : answers.shift() || Response.json({ id: '1' }); }
    fetches.push(`${url} ${options.credentials}`);
    return new Response('#EXTM3U');
  };
  await import('../background.js');
  await later();
});
beforeEach(() => {
  jar = [cookie('strict', 'www.site.example', 'strict'), cookie('lax', 'www.site.example'), cookie('cdn', 'cdn.site.example')];
  posts = []; fetches = []; kept = []; page = SITE + '/'; incognito = false; scanned = [];
  answers = []; playing = []; lengths = {}; waiting = async () => true;
  load();
});

/// A new page in the tab, as its content script reports it.
const load = (since = Date.now() + 1) => chrome.runtime.onMessage.listeners[0]({ type: 'loaded', since }, { frameId: 0, tab: { id: 1 }, url: page }, () => {});

/// The page changes its own address, as Chrome tells it: before anything the page asks for after that.
async function move(url) {
  await later(2);
  page = url;
  for (const f of chrome.tabs.onUpdated.listeners) f(1, { status: 'loading', url }, { url });
}

/// One request of the browser's: `sent` is the Cookie header it carried, `more` says who asked when not the page itself.
function browse(url, sent, contentType = 'video/mp4', more = {}) {
  ask(url, sent, contentType, more)();
}
/// The request alone; what it returns is its answer coming in.
function ask(url, sent = '', contentType = 'video/mp4', more = {}) {
  const details = { requestId: String(++nextRequest), url, tabId: 1, frameId: 0, initiator: new URL(page).origin, ...more };
  for (const f of chrome.webRequest.onSendHeaders.listeners) f({ ...details, requestHeaders: sent ? [{ name: 'Cookie', value: sent }] : [] });
  return () => { for (const f of chrome.webRequest.onHeadersReceived.listeners) f({ ...details, statusCode: 200, responseHeaders: [{ name: 'Content-Type', value: contentType }] }); };
}
const send = (message) => new Promise((resolve) => chrome.runtime.onMessage.listeners[0]({ tabId: 1, ...message }, {}, resolve));
const grab = (copy) => send({ type: 'grab', copies: [copy], referrer: page });
const names = (body) => (body.jar || []).map((c) => c.name).join();

test('a video on a sister host goes with the cookies the browser sent it', async () => {
  browse(CDN + '/v.mp4', 'cdn=1');
  await grab({ kind: 'file', url: CDN + '/v.mp4' });
  assert.equal(names(posts.at(-1)), 'cdn');
  assert.equal(posts.at(-1).cookies, 'cdn=1', 'for a Komizo that reads no jar');
});

test('a grab sends no more than the browser did, even though the user pressed the button', async () => {
  page = OTHER + '/';
  browse(SITE + '/v.mp4', '');
  await grab({ kind: 'file', url: SITE + '/v.mp4' });
  await grab({ kind: 'dash', url: SITE + '/picture.mp4', audioUrl: OTHER + '/sound.mp4' });   // only named in the page's text
  await grab({ kind: 'page', url: SITE + '/reel/1' });
  assert.deepEqual(posts.map((p) => [names(p), p.cookies]), [['', undefined], ['', undefined], ['', undefined]]);
});

test('each track of a video brings its own cookies', async () => {
  browse(SITE + '/v.mp4', 'strict=1; lax=1');
  browse(CDN + '/a.mp4', 'cdn=1', 'audio/mp4');
  await grab({ kind: 'dash', url: SITE + '/v.mp4', audioUrl: CDN + '/a.mp4' });
  assert.deepEqual(posts.at(-1).jar.map((c) => `${c.name}@${c.domain}`), ['strict@www.site.example', 'lax@www.site.example', 'cdn@cdn.site.example']);
  assert.equal(posts.at(-1).cookies, undefined);
});

test('a playlist is read with the cookies the browser sent, by the extension and by Komizo', async () => {
  page = OTHER + '/';
  browse(SITE + '/a.m3u8', '');
  page = SITE + '/';
  browse(SITE + '/b.m3u8', 'strict=1; lax=1');
  await later(1600);
  assert.deepEqual(fetches, [SITE + '/a.m3u8 omit', SITE + '/b.m3u8 include']);
  const items = posts.find((p) => p.path === '/inspect').items;
  assert.deepEqual(items.map((i) => [i.url, names(i), i.cookies]), [[SITE + '/a.m3u8', '', undefined], [SITE + '/b.m3u8', 'strict,lax', undefined]]);
});

test('a download of the browser goes over with the cookies it had', async () => {
  const start = async (id, url, referrer) => { kept.push(id); for (const f of chrome.downloads.onCreated.listeners) await f({ id, url, referrer }); };
  browse(SITE + '/a.zip', 'lax=1', 'application/zip');
  await start(1, SITE + '/a.zip', OTHER + '/');
  assert.equal(names(posts.at(-1)), 'lax');
  await start(2, SITE + '/unseen.zip', SITE + '/files');
  assert.equal(posts.length, 1, 'which cookies it had was not seen: it stays with the browser');
  await start(3, OTHER + '/unseen.zip', SITE + '/files');
  assert.equal(posts.length, 2, 'not seen, but there are no cookies to miss');
  assert.deepEqual(kept, [2]);
  jar[1].value = 'now';
  browse(SITE + '/b.zip', 'lax=1', 'application/zip');
  await start(4, SITE + '/b.zip', SITE + '/files');
  assert.equal(posts.at(-1).cookies, 'lax=now', 'renewed meanwhile, on its own site');
  browse(SITE + '/c.zip', 'lax=1', 'application/zip', { frameId: 7 });
  await start(5, SITE + '/c.zip', SITE + '/files');
  assert.equal(posts.at(-1).cookies, 'lax=1', 'from a frame: as it was sent');
});

test('the copies of one video go over as one grab, until Komizo takes one or the user cancels', async () => {
  const no = () => Response.json({ error: 'gone' }, { status: 400 });
  const copies = ['a', 'b', 'c'].map((n) => ({ kind: 'file', url: `${OTHER}/${n}.mp4` }));
  answers = [no()];
  assert.deepEqual(await send({ type: 'grab', copies, referrer: page }), { ok: true, copy: 1, cancelled: false });
  assert.deepEqual(posts.map((p) => [p.url.at(-5), p.more, p.browserKeeps]), [['a', true, undefined], ['b', true, undefined]]);
  assert.ok(posts[0].grab && posts[0].grab === posts[1].grab);
  const first = posts[0].grab;
  answers = [no(), no(), no()];
  assert.deepEqual(await send({ type: 'grab', copies, referrer: page }).then((r) => [r.ok, r.error]), [false, 'gone']);
  assert.equal(posts.at(-1).more, undefined, 'the last one');
  assert.notEqual(posts.at(-1).grab, first);
  posts = [];
  answers = [Response.json({ cancelled: true }, { status: 201 })];
  assert.equal((await send({ type: 'grab', copies, referrer: page })).cancelled, true);
  assert.equal(posts.length, 1);
});

test('a caught download Komizo refuses stays with the browser, one the user cancelled does not come back', async () => {
  const start = async (id) => { kept.push(id); for (const f of chrome.downloads.onCreated.listeners) await f({ id, url: OTHER + '/a.zip' }); };
  answers = [Response.json({ error: 'gone' }, { status: 400 }), Response.json({ cancelled: true }, { status: 201 })];
  await start(1);
  assert.equal(posts[0].browserKeeps, true, 'so Komizo can say so');
  await start(2);
  assert.deepEqual(kept, [1]);
});

test('a page that changes its own address keeps what it fetched, a new page does not', async () => {
  const seen = async () => { const { main, others } = await send({ type: 'status', tabUrl: page }); return [main, ...others].find(Boolean)?.copies[0].url; };
  browse(OTHER + '/v.mp4', '');
  for (const f of chrome.tabs.onUpdated.listeners) f(1, { status: 'loading', url: SITE + '/reel/1' }, { url: SITE + '/reel/1' });
  assert.equal(await seen(), OTHER + '/v.mp4');
  load(Date.now() - 5000);
  assert.equal(await seen(), OTHER + '/v.mp4', 'fetched by the new page before its script reported');
  load();
  assert.equal(await seen(), undefined);
  browse(OTHER + '/v.mp4', '');
  await later();
  for (const f of chrome.tabs.onUpdated.listeners) f(1, { status: 'loading' }, { url: 'chrome://newtab/' });
  assert.equal(await seen(), undefined);
});

test('a playlist embedded in another site gets the value the browser sent', async () => {
  jar = [cookie('id', 'www.site.example', 'strict')];
  page = OTHER + '/';
  browse(SITE + '/a.m3u8', 'id=visitor');
  await later(1600);
  assert.deepEqual(fetches, [SITE + '/a.m3u8 omit']);
  assert.deepEqual(posts.find((p) => p.path === '/inspect').items[0].jar.map((c) => c.value), ['visitor']);
  await grab({ kind: 'hls', url: SITE + '/a.m3u8' });
  assert.deepEqual(posts.at(-1).jar.map((c) => c.value), ['visitor']);
});

test('in a private window Komizo does nothing', async () => {
  incognito = true;
  browse(SITE + '/private.m3u8', 'id=visitor');
  await later(1600);
  for (const f of chrome.contextMenus.onClicked.listeners) await f({ linkUrl: SITE + '/a.zip', pageUrl: page }, { incognito });
  kept.push(1);
  for (const f of chrome.downloads.onCreated.listeners) await f({ id: 1, url: OTHER + '/a.zip', incognito });
  assert.deepEqual([fetches, posts, kept], [[], [], [1]]);
});

test('a link picked in the context menu goes over as a click in its own frame would', async () => {
  const pick = async (info) => { for (const f of chrome.contextMenus.onClicked.listeners) await f({ pageUrl: page, ...info }, {}); return posts.at(-1); };
  assert.equal(names(await pick({ linkUrl: SITE + '/a.zip' })), 'strict,lax');
  assert.equal(names(await pick({ linkUrl: SITE + '/a.zip', frameUrl: OTHER + '/' })), 'lax');
  const itself = await pick({ frameUrl: OTHER + '/' });
  assert.deepEqual([itself.url, names(itself)], [page, 'strict,lax']);
});

test('what the popup shows can be grabbed after the browser put the background to sleep', async () => {
  browse(CDN + '/v.mp4', 'cdn=1');
  browse(SITE + '/trailer.mp4', '', 'video/mp4', { frameId: 3, initiator: OTHER });
  scanned = [{ kind: 'dash', videoId: '5', url: CDN + '/v.mp4', audioUrl: SITE + '/trailer.mp4', codec: 'avc1', width: 1280, height: 720 }];
  const { main, others } = await send({ type: 'status', tabUrl: page });
  const copies = [main, ...others].filter(Boolean).flatMap((v) => v.copies);
  load();   // forgets the tab, as sleep does
  const pick = async (test) => { await send({ type: 'grab', copies: [copies.find(test)], referrer: page }); return names(posts.at(-1)); };
  assert.equal(await pick((c) => c.kind === 'dash'), 'cdn');
  assert.equal(await pick((c) => c.kind === 'file' && c.url === SITE + '/trailer.mp4'), '', 'and with no more than was sent');
});

test('an address in the page\'s text goes over as the browser reads it', async () => {
  scanned = [{ kind: 'file', url: SITE + '\\@other.example/v.mp4' }, { kind: 'file', url: 'http://' }];
  await send({ type: 'status', tabUrl: page });
  assert.deepEqual(posts.find((p) => p.path === '/inspect').items.map((i) => i.url), [SITE + '/@other.example/v.mp4']);
});

test('a link the user clicked goes over as the browser\'s own click would, one a script clicked does not go', async () => {
  const sent = [], clicks = [], extension = {};
  const context = vm.createContext({
    chrome: { ...chrome, extension, runtime: { onMessage: event(), sendMessage: async (m) => { sent.push(m); return { ok: true }; } } },
    document: { addEventListener: (_, f) => clicks.push(f), title: 'T', readyState: 'complete' }, location: { href: OTHER + '/' }, window: { location: {}, addEventListener() {} }, URL,
  });
  for (const file of ['lib/links.js', 'content.js']) vm.runInContext(readFileSync(`${__dirname}/../${file}`, 'utf8'), context);
  await later();
  const anchor = { href: SITE + '/a.zip', hasAttribute: () => false, closest: () => anchor };
  const click = (isTrusted) => clicks[0]({ isTrusted, button: 0, target: anchor, preventDefault() {}, stopPropagation() {} });
  click(false);
  assert.equal(sent.length, 0);
  click(true);
  assert.equal(sent.length, 1);
  await send(sent[0]);
  assert.equal(names(posts.at(-1)), 'lax', 'from another site');
  await send({ ...sent[0], referrer: SITE + '/files' });
  assert.equal(names(posts.at(-1)), 'strict,lax', 'from its own');
  extension.inIncognitoContext = true;
  click(true);
  assert.equal(sent.length, 1, 'a private window');
});

// MARK: A page that changes its own address

const look = () => send({ type: 'status', tabUrl: page, tabTitle: 'Title of ' + page.slice(SITE.length) });
const main = (view) => view.main && view.main.copies[0]?.url;
const screen = (duration, more) => ({ src: 'blob:http://www.site.example/1', duration, width: 1280, height: 720, area: 9e5, loop: false, paused: false, muted: false, started: true, ...more });
const A = OTHER + '/a.mp4', B = OTHER + '/b.mp4';
const { titleOf } = require('./media.js');

test('a site going from one video to another without a load: the last one is not offered as the one on screen', async () => {
  lengths = { [A]: { duration: 12 }, [B]: { duration: 12 } };
  page = SITE + '/watch/a'; load(); await later(2);
  browse(A); playing = [screen(12)];
  assert.equal(main(await look()), A);

  await move(SITE + '/watch/b');
  playing = [];
  let view = await look();
  assert.equal(view.main, null, 'nothing plays yet');
  assert.match(view.others[0].subtitle, /^From the page before: /);
  assert.equal(titleOf(view.others[0], view.pageTitle), 'Video', 'not the title of this page');

  playing = [screen(12)];
  assert.equal((await look()).main, null, 'something as long plays, of which nothing was seen');
  browse(B);
  view = await look();
  assert.equal(main(view), B);
  assert.equal(titleOf(view.main, view.pageTitle), 'Title of /watch/b');

  await move(SITE + '/watch/a');
  browse(A);
  assert.equal(main(await look()), A, 'and back');
});

test('an anchor does not make another page', async () => {
  lengths = { [A]: { duration: 12 } };
  page = SITE + '/watch/a'; load(); await later(2);
  browse(A); playing = [screen(12)];
  await move(SITE + '/watch/a#comments');
  assert.equal(main(await look()), A);
});

test('what was asked for by the last page and answered after it left is the last page\'s', async () => {
  lengths = { [A]: { duration: 12 } };
  page = SITE + '/watch/a'; load(); await later(2);
  const answer = ask(A);
  await move(SITE + '/watch/b');
  answer(); playing = [screen(12)];
  assert.equal((await look()).main, null);
});

test('a player that goes on through the change keeps its stream, a stream that stopped does not hide the next file', async () => {
  const film = OTHER + '/film/list.m3u8', next = OTHER + '/next.mp4';
  lengths = { [film]: { duration: 600 }, [next]: { duration: 600 } };
  page = SITE + '/watch/a'; load(); await later(2);
  browse(film, '', 'application/vnd.apple.mpegurl'); playing = [screen(600)];
  await move(SITE + '/theatre');
  browse(OTHER + '/film/2.ts', '', 'video/mp2t');
  assert.equal(main(await look()), film);
  await move(SITE + '/watch/b');
  assert.equal((await look()).main, null);
  browse(next);
  assert.equal(main(await look()), next);
});

test('Facebook, feed to reel to the next reel and back to the feed', async () => {
  const FEED = 'https://www.facebook.com/', reel = (id) => `${FEED}reel/${id}`;
  const file = (id) => `https://video.xx.fbcdn.net/v/${id}.mp4?efg=${btoa(JSON.stringify({ vencode_tag: 'dash_h264_720p', xpv_asset_id: 9 + id, video_id: id })).replace(/=+$/, '')}`;
  const player = (id) => screen(12, { videoId: String(id), width: 720, height: 1280 });
  for (const id of [111, 222]) lengths[file(id)] = { duration: 12, width: 720, height: 1280 };
  page = FEED; load(); await later(2);
  browse(file(111));

  await move(reel(111)); playing = [player(111)];
  let view = await look();
  assert.deepEqual([main(view), view.main.facts, view.main.elsewhere], [file(111), '720p, with sound', false], 'fetched in the feed, and still playing');

  await move(reel(222)); playing = [player(222)];
  view = await look();
  assert.deepEqual([main(view), view.main.videoId], [reel(222), '222'], 'its files not seen: read from its own page');
  assert.equal(titleOf(view.others[0], 'Title of 222'), 'Facebook');
  browse(file(222));
  assert.equal(main(await look()), file(222));

  await move(FEED); playing = [];
  view = await look();
  assert.equal(view.main, null);
  assert.ok(view.others.length >= 2 && view.others.every((v) => /^From the page before: /.test(v.subtitle)));
});

/// content.js in a page of its own: what it sent, a click in it, and a question put to it.
async function contentPage(more = {}, reply = async () => ({ ok: true })) {
  const sent = [], clicks = [], onMessage = event(), window = { location: {}, addEventListener() {} };
  const context = vm.createContext({
    chrome: { ...chrome, extension: {}, runtime: { onMessage, sendMessage: (m) => { sent.push(m); return reply(m); } } }, window, URL, location: { href: page },
    document: { addEventListener: (_, f) => clicks.push(f), title: 'T', readyState: 'complete', documentElement: { outerHTML: '' }, querySelector: () => null, querySelectorAll: () => [] }, ...more,
  });
  for (const file of ['lib/links.js', 'lib/media.js', 'content.js']) vm.runInContext(readFileSync(`${__dirname}/../${file}`, 'utf8'), context);
  await later();
  const click = (href) => { const anchor = { href, hasAttribute: () => false, closest: () => anchor }; clicks[0]({ isTrusted: true, button: 0, target: anchor, preventDefault() {}, stopPropagation() {} }); };
  const put = (message) => { let answer; for (const f of onMessage.listeners) f(message, {}, (a) => { answer = a; }); return answer; };
  return { sent, click, put, context, window };
}

test('a page that is slow to come: what the old one still fetched meanwhile is not the new one\'s', async () => {
  lengths = { [A]: { duration: 12 } };
  const performance = { timeOrigin: Date.now(), now: () => Date.now() - performance.timeOrigin, getEntriesByType: () => [{ responseStart: 40 }] };
  await later(10);
  browse(A);
  await later(50);
  const { sent } = await contentPage({ performance, document: { readyState: 'loading', addEventListener() {} } });
  assert.equal(sent[0].type, 'loaded');
  load(sent[0].since);
  playing = [screen(12)];
  assert.equal((await look()).main, null);
});

test('a video opened by its own address, whose answer is the page, is on the list', async () => {
  const answer = ask(A, '', 'video/mp4', { type: 'main_frame' });
  await later(5);
  const started = Date.now();
  await later(2);
  answer();
  page = A; load(started);
  assert.equal(main(await look()), A);
});

test('a page\'s own name for itself counts only until it changes its address', async () => {
  const og = { content: 'The first video' };
  page = SITE + '/watch/a';
  const { put, context } = await contentPage();
  context.document.querySelector = () => og;
  assert.equal(put({ type: 'scan' }).ogTitle, 'The first video');
  context.location.href = SITE + '/watch/b';
  assert.equal(put({ type: 'scan' }).ogTitle, null);
});

// MARK: A clicked link Komizo refuses

test('a clicked link that is refused: the page takes it back, and when the page is gone Komizo is told so', async () => {
  const no = () => Response.json({ error: 'gone' }, { status: 400 }), url = OTHER + '/a.zip';
  const about = { type: 'download', url, referrer: page, pageTitle: 'T' }, sender = { frameId: 3, tab: { id: 1, url: page, title: 'T' } };
  const click = () => new Promise((resolve) => chrome.runtime.onMessage.listeners[0](about, sender, resolve));
  let asked;
  waiting = async (message, options) => { asked = [message.url, options.frameId]; return true; };
  answers = [no()];
  await click();
  assert.deepEqual(asked, [url, 3]);
  assert.deepEqual(posts.map((p) => [p.path, p.browserKeeps]), [['/downloads', undefined]], 'the browser has not got it yet');
  for (const gone of [async () => { throw new Error('No tab with id: 1'); }, async () => undefined]) {
    posts = []; waiting = gone; answers = [no()];
    assert.equal((await click()).ok, false);
    assert.deepEqual(posts.map((p) => [p.path, p.url]), [['/downloads', url], ['/lost', url]]);
    assert.deepEqual(names(posts[1]), names(posts[0]), 'with all it takes to try again');
  }
  posts = [];
  await click();
  assert.equal(posts.length, 1, 'taken');
});

test('what the user picked on a page without a title is told from what a page starts', async () => {
  await new Promise((resolve) => chrome.runtime.onMessage.listeners[0]({ type: 'download', url: OTHER + '/a.zip', pageTitle: '' }, { frameId: 0, tab: { id: 1, url: page, title: '' } }, resolve));
  for (const f of chrome.contextMenus.onClicked.listeners) await f({ linkUrl: OTHER + '/a.zip', pageUrl: page }, { title: '' });
  for (const f of chrome.downloads.onCreated.listeners) await f({ id: 1, url: OTHER + '/a.zip' });
  assert.deepEqual(posts.map((p) => !!p.pageTitle), [true, true, false]);
});

test('a page answers for the links it handed over, a later page in its place does not', async () => {
  const { put, click } = await contentPage();
  click(SITE + '/a.zip');
  assert.equal(put({ type: 'waiting', url: SITE + '/a.zip' }), true);
  assert.ok(!put({ type: 'waiting', url: SITE + '/b.zip' }));
  assert.ok(!(await contentPage()).put({ type: 'waiting', url: SITE + '/a.zip' }));
});
