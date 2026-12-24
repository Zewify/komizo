// The Komizo extension's background: talks to the Komizo app on 127.0.0.1, catches downloads, serves the popup.
// It runs as a module service worker in Chrome and Safari alike; the shared lib files attach themselves to globalThis.
import './lib/links.js';
import './lib/media.js';
import './lib/request.js';
const api = globalThis.browser ?? globalThis.chrome;
const DEFAULTS = { port: 48512, token: null, capture: true, connected: false, media: false };
const STATUS_ALARM = 'komizo-status';

async function settings() {
  const stored = await api.storage.local.get(DEFAULTS);
  return { ...DEFAULTS, ...stored };
}

function baseURL(port) { return `http://127.0.0.1:${port}`; }

function browserName() {
  const ua = navigator.userAgent;
  if (/Edg\//.test(ua)) return 'Microsoft Edge';
  if (/OPR\//.test(ua)) return 'Opera';
  if (/Vivaldi/.test(ua)) return 'Vivaldi';
  if (/Brave/.test(ua) || navigator.brave) return 'Brave';
  if (/Arc\//.test(ua)) return 'Arc';
  if (/Firefox\//.test(ua)) return 'Firefox';
  if (/Chrome\//.test(ua)) return 'Google Chrome';
  if (/Safari\//.test(ua)) return 'Safari';
  return 'Browser';
}

function clientKind() {
  if (typeof browser !== 'undefined' && /Safari\//.test(navigator.userAgent) && !/Chrome\//.test(navigator.userAgent)) return 'safari';
  if (/Firefox\//.test(navigator.userAgent)) return 'firefox';
  return 'chrome';
}

// MARK: Status

async function fetchStatus(port) {
  try {
    const response = await fetch(`${baseURL(port)}/status`, { cache: 'no-store' });
    if (!response.ok) return null;
    return await response.json();
  } catch {
    return null;
  }
}

async function refreshStatus() {
  const s = await settings();
  const status = await fetchStatus(s.port);
  const connected = !!status;
  const media = !!(status && status.features && status.features.media);
  if (connected !== s.connected || media !== s.media) {
    await api.storage.local.set({ connected, media });
  }
  await setBadge(connected ? (s.token ? '' : '!') : 'off', connected ? '#1098F4' : '#8E8E93');
  if (media) installMediaSniffer();
  // Whether this Mac plays AV1; undefined from a Komizo too old to say.
  const av1 = status && status.features ? status.features.av1 : undefined;
  return { status, connected, paired: !!s.token, media, av1 };
}

async function setBadge(text, color) {
  try {
    await api.action.setBadgeText({ text });
    if (text) await api.action.setBadgeBackgroundColor({ color });
  } catch { /* some browsers lack badges */ }
}

// MARK: Talking to the app

async function post(path, body, signal) {
  const s = await settings();
  const headers = { 'Content-Type': 'application/json' };
  if (s.token) headers.Authorization = `Bearer ${s.token}`;
  try {
    const response = await fetch(`${baseURL(s.port)}${path}`, { method: 'POST', headers, body: JSON.stringify(body), signal });
    let json = null;
    try { json = await response.json(); } catch { /* empty body */ }
    return { ok: response.ok, status: response.status, json };
  } catch (error) {
    return { ok: false, status: 0, json: { error: String(error) } };
  }
}

async function pair() {
  const result = await post('/pair', { client: clientKind(), name: browserName() });
  if (result.ok && result.json && result.json.token) {
    await api.storage.local.set({ token: result.json.token });
    await refreshStatus();

    return { ok: true };
  }
  return { ok: false, error: (result.json && result.json.error) || `Komizo answered ${result.status || 'nothing'}` };
}

/// Sends a URL to the app, with the cookies of a click on it unless `cookies` says which: that is for an address the user
/// picked on the page `referrer`, and only for one. Returns {ok, error}; `cancelled` when the user cancelled it in Komizo.
/// Komizo opens its window with the request and answers when it knows whether it can take it.
async function handOver(url, { filename, referrer, pageTitle, kind, audioUrl, audioCookies, videoId, cookies, grab, more, browserKeeps, lost, id } = {}) {
  if (!KomizoRequest.isHTTP(url)) return { ok: false, error: 'Not an http link' };
  const s = await settings();
  if (!s.token) return { ok: false, error: 'Not connected to Komizo' };
  cookies ??= KomizoRequest.clickedCookies(await siteCookies(url), { url, page: referrer });
  const body = KomizoRequest.buildDownloadBody({ url, filename, referrer, cookies, userAgent: navigator.userAgent, pageTitle, kind, audioUrl, audioCookies, videoId, grab, more, browserKeeps, id });
  const result = await post(lost ? '/lost' : kind ? '/media' : '/downloads', body);
  if (result.ok) return { ok: true, id: result.json && result.json.id, cancelled: !!(result.json && result.json.cancelled) };
  if (result.status === 401) await api.storage.local.set({ token: null });
  return { ok: false, status: result.status, error: (result.json && result.json.error) || `Komizo answered ${result.status || 'nothing'}` };
}

/// A link the user clicked. Its page is answered at once: whatever comes of it, it is given back from here.
async function takeLink({ url, referrer, pageTitle }, { tab, frameId }) {
  if (!KomizoRequest.isHTTP(url)) return { ok: false };
  const about = { referrer: referrer || tab?.url, pageTitle: pageTitle || tab?.title || url };   // the app tells by the title that a person picked it
  const held = { id: crypto.randomUUID(), url, about, tabId: tab?.id, frameId };
  await hold(held);
  handOver(url, { ...about, id: held.id }).then((result) => settle(held, result));
  return { ok: true };
}

/// Sends a video's copies in turn, best first and under one id, so they share a window, until Komizo takes one. Returns {ok, copy} with the one it took, or the
/// reason the best one was refused. Runs here, not in the popup, so closing the popup does not stop it.
/// The user picked a video, but the page chose its addresses, so they get the cookies the browser gave them and no more.
async function grab({ copies, tabId, referrer, pageTitle }) {
  const id = crypto.randomUUID();
  let refused = null;
  for (const [copy, item] of (copies || []).entries()) {
    // Komizo reads a page by itself, signed in to nothing.
    const [asked, audioAsked] = [item.url, item.audioUrl].map((url, i) => askedFor(tabId, url) ?? item.asked?.[i]);
    const cookies = item.kind === 'page' ? [] : await cookiesFor(item.url, asked, referrer);
    const audioCookies = item.audioUrl ? await cookiesFor(item.audioUrl, audioAsked, referrer) : [];
    const result = await handOver(item.url, { referrer, pageTitle, kind: item.kind, audioUrl: item.audioUrl, audioCookies, videoId: item.videoId, cookies, grab: id, more: copy < copies.length - 1 });
    if (result.ok) return { ok: true, copy, cancelled: result.cancelled };
    refused ??= result;
    if (result.status !== 400) break;   // Komizo is gone or no longer connected: another copy would fare the same
  }
  return refused || { ok: false, error: 'There is nothing to save' };
}

// MARK: Until the user has decided

/// What was caught is the browser's until the user presses Start in Komizo: its own download waits, paused, and a clicked
/// link is opened again. Kept in the storage, because this worker may sleep, and the browser quit, before that.
const HELD = 'held-', TAKES = 30_000, GIVEN_BACK_FOR = 5 * 60_000, TOLD_WITHIN = 24 * 3600_000;
const settling = new Set(), dropped = new Set();
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function hold(held) {
  settling.add(held.id);
  if (!dropped.has(held.id)) await api.storage.local.set({ [HELD + held.id]: held });
}

async function drop({ id }) {
  dropped.add(id);
  await api.storage.local.remove(HELD + id);
}

async function allHeld() {
  return Object.entries(await api.storage.local.get(null)).flatMap(([key, held]) => (key.startsWith(HELD) && !dropped.has(held.id) ? [held] : []));
}

/// Waits for the user's decision and does as they say. `answer` is Komizo's to the hand-over, when this worker still has it.
async function settle(held, answer = { ok: true }) {
  settling.add(held.id);
  const decision = !answer.ok ? (answer.status === 400 ? 'refused' : 'released') : answer.cancelled ? 'released' : await decided(held.id);
  if (decision === 'taken' && held.download !== undefined) {
    try { await api.downloads.cancel(held.download); } catch { /* already done */ }
    try { await api.downloads.erase({ id: held.download, state: 'interrupted' }); } catch { /* fine */ }
  }
  if (decision === 'taken' || await giveBack({ ...held, refused: decision === 'refused' })) await drop(held);
  settling.delete(held.id);
}

/// Everything that waits for a decision, and the one question about all of it: the browser opens six connections to
/// Komizo at most, and a question is held.
const undecided = new Map();
let asking = null;

/// 'taken' when the user pressed Start, 'released' when not, 'refused' when Komizo cannot download it.
function decided(id) {
  return new Promise((resolve) => {
    undecided.set(id, resolve);
    if (asking) asking.abort(); else ask();
  });
}

async function ask() {
  for (let misses = 0; undecided.size;) {
    asking = new AbortController();
    const { signal } = asking, ids = [...undecided.keys()];
    // Answered as soon as one of them is decided, or after 20 seconds: the browser ends a worker that waits for 30.
    const { ok, status, json } = await post('/decision', { ids }, signal);
    if (signal.aborted) continue;   // another one has joined them
    const decisions = ok && json?.decisions;
    let all;
    if (decisions) misses = 0;
    else if (status === 404) all = 'taken';   // Komizo 0.5.1 does not say, and its Cancel means nobody downloads it
    else if (++misses === 3) all = 'released';   // it has quit
    else await pause(500);
    for (const id of ids) {
      const decision = all ?? (decisions && decisions[id]);
      if (!decision || decision === 'waiting') continue;
      undecided.get(id)(decision);
      undecided.delete(id);
    }
  }
  asking = null;
}

/// The browser downloads it as if Komizo were not there. True when that is over; what is kept for later says until when.
async function giveBack(held) {
  if (held.download !== undefined) {
    try { await api.downloads.resume(held.download); } catch { /* it has finished, or the user has removed it */ }
    return true;
  }
  // With `until` it was looked for before, and only Komizo has not heard of it.
  if (!held.until && await openAgain(held)) return true;
  const told = (await handOver(held.url, { ...held.about, lost: true })).ok;
  if (dropped.has(held.id) || (told && !held.given)) return true;
  // Told: the user may still allow the browser its download. Not told: Komizo hears of it when it runs again.
  await hold({ ...held, told, until: told ? Date.now() + GIVEN_BACK_FOR : held.until ?? Date.now() + TOLD_WITHIN });
  return false;
}

/// The last link opened again in each frame.
const turns = new Map();

/// Has its page click a link again, and says whether the browser has it now. Never opened from here: the browser takes a tab
/// of ours for the user's own doing and sends the site's `SameSite=Strict` cookies, to an address a page chose.
async function openAgain(held) {
  const { url, tabId, frameId } = held, frame = `${tabId} ${frameId}`, before = turns.get(frame);
  let next;
  // One after the other: a page that opens a second file before the site has answered for the first drops the first.
  turns.set(frame, new Promise((resolve) => { next = resolve; }));
  await before;
  const requests = follow(url);
  try {
    if (!held.given) {
      held.given = Date.now();
      await hold(held);   // before the browser starts it, so that it is not caught again
      const clicked = await api.tabs.sendMessage(tabId, { type: 'clickAgain', url }, { frameId }).catch(() => false);
      if (!clicked) { delete held.given; return false; }   // its page is gone, or has made way for another
    }
    return await browserHas(held, requests, next);
  } finally {
    requests.stop();
    next();
  }
}

/// An address to compare by: the browser turns http into https by itself, and does not always tell of the `#`.
const plain = (url) => url?.split('#')[0].replace(/^http:/, 'https:');

/// The browser's own requests for a link: the address they have come to, and whether the site has answered.
function follow(url) {
  const requests = new Map(), start = plain(url);
  const events = [['onBeforeRequest', 'asked'], ['onResponseStarted', 'answered'], ['onErrorOccurred', 'failed']].flatMap(([name, state]) => {
    const event = api.webRequest?.[name];
    return event ? [[event, (d) => { if (plain(d.url) === start || requests.has(d.requestId)) requests.set(d.requestId, { url: d.url, tabId: d.tabId, state }); }]] : [];
  });
  for (const [event, note] of events) event.addListener(note, { urls: ['<all_urls>'], types: ['main_frame', 'sub_frame', 'other'] });
  return { in: (tabId) => [...requests.values()].findLast((r) => r.tabId === tabId), stop() { for (const [event, note] of events) event.removeListener(note); } };
}

/// Whether the browser downloads a link opened again (`onCreated` drops it then) or shows it itself, as it does a PDF.
/// The time runs from the site's answer, so a slow site is no loss. After it Chrome may still ask the user whether the
/// page may download several files. `answered` lets the next link go.
async function browserHas({ id, url, tabId, frameId }, requests, answered) {
  for (let waited = 0; waited < TAKES;) {
    await pause(200);
    const shows = (await api.tabs.get(tabId).catch(() => null))?.url;   // asked every time, which also keeps this worker awake
    const request = requests.in(tabId);
    if (dropped.has(id)) return true;
    if (request?.state === 'failed') return false;
    if (request?.state === 'asked') continue;   // or it waits in the browser, which loads six files of a site at a time
    if (request) answered();
    if (frameId === 0 && plain(shows) === plain(request?.url ?? url)) return true;
    if (frameId !== 0 && request && !(await api.tabs.sendMessage(tabId, { type: 'waiting', url }, { frameId }).catch(() => false))) return true;
    waited += 200;
  }
  return !api.downloads;   // Safari does not say
}

/// The link the browser started this for, when it was given back: Komizo has nothing to do with it any more, unless it
/// refused it (`refused`) and is told that the browser has it.
async function givenBack(url) {
  const held = (await allHeld()).filter((h) => h.given && plain(h.url) === plain(url)).sort((a, b) => b.given - a.given)[0];
  if (held) await drop(held);
  return held;
}

/// Goes on with what a worker before this one left waiting.
async function settleHeld() {
  for (const held of await allHeld()) {
    if (settling.has(held.id)) continue;
    if (Date.now() > held.until) drop(held);
    else if (!held.told) settle(held);
  }
}

// MARK: Which cookies go along

async function siteCookies(url) {
  try { return await api.cookies.getAll({ url }); } catch { return []; /* no cookie permission */ }
}

/// The site that made a request: null when the browser does not say, '' for a frame, which may stand inside another site.
const askerOf = (details) => (details.frameId === 0 ? details.initiator ?? details.originUrl ?? null : '');

/// The Cookie header the browser sent with each request, newest last. Chrome shows it; without its word for that
/// (`extraHeaders`) a missing header says nothing, so then nothing is kept and `browserCookies` goes by the site.
/// Installed at once, not when the app answers, so the request that wakes this worker is seen too.
const REQUESTS = { urls: ['<all_urls>'], types: ['xmlhttprequest', 'media', 'other', 'main_frame', 'sub_frame'] };
const sentCookies = new Map();
if (api.webRequest?.onSendHeaders && api.webRequest.OnSendHeadersOptions?.EXTRA_HEADERS) {
  api.webRequest.onSendHeaders.addListener((details) => {
    const { requestId, url, method } = details;
    const header = (details.requestHeaders || []).find((h) => h.name.toLowerCase() === 'cookie');
    sentCookies.delete(requestId);   // a redirect keeps the id
    sentCookies.set(requestId, { url, method, from: askerOf(details), sent: header ? header.value : '', at: Date.now() });
    if (sentCookies.size > 500) sentCookies.delete(sentCookies.keys().next().value);
  }, REQUESTS, ['requestHeaders', 'extraHeaders']);
}

/// Who asked for an address in a tab, and with which cookies; nothing when no request for it was seen.
function askedFor(tabId, url) {
  const known = url && (mediaByTab.get(tabId) || []).find((i) => i.url === KomizoMedia.normaliseMediaURL(url));
  return known ? { from: known.from, sent: known.sent } : undefined;
}

/// The cookies the browser itself sends for an address a page chose.
async function cookiesFor(url, asked, page) {
  return KomizoRequest.browserCookies(await siteCookies(url), { ...asked, url, page });
}

// MARK: Catching the browser's own downloads (Chromium only; Safari has no downloads API)

if (api.downloads && api.downloads.onCreated) {
  api.downloads.onCreated.addListener(async (item) => {
    if (item.byExtensionId || item.incognito) return;
    const back = await givenBack(item.url);
    if (back && !back.refused) return;
    const s = await settings();
    if (!s.capture || !s.token || !s.connected) return;
    const url = item.finalUrl || item.url;
    if (!KomizoRequest.isHTTP(url)) return;   // blob: and data: are in the browser alone
    if (!(await fetchStatus(s.port))) { await api.storage.local.set({ connected: false }); return; }
    const filename = item.filename ? item.filename.split(/[\\/]/).pop() : undefined;
    // Nothing says whether the user or a script started it, so it goes over with the cookies the browser sent. When that
    // was not seen and the site has some, the browser keeps its download: without them it may be another file.
    const all = await siteCookies(url);
    const seen = [...sentCookies.values()].findLast((r) => r.url === url.split('#')[0]);
    if (!seen && all.length) return;
    if (seen && seen.method !== 'GET') return;   // what a form sent cannot be asked for by address
    const cookies = seen ? KomizoRequest.browserCookies(all, { url, page: seen.from || item.referrer, from: [seen.from], sent: seen.sent }) : [];
    const held = { id: crypto.randomUUID(), download: item.id };
    await hold(held);
    try { await api.downloads.pause(item.id); } catch { /* it has finished */ }
    const [now] = await api.downloads.search({ id: item.id });
    if (now?.state === 'complete') return drop(held);   // a small file: the browser has it already
    await settle(held, await handOver(url, { filename, referrer: item.referrer || undefined, cookies, browserKeeps: true, id: held.id }));
  });
}

// MARK: Context menus

async function installMenus() {
  if (!api.contextMenus) return;
  await new Promise((resolve) => api.contextMenus.removeAll(resolve));
  api.contextMenus.create({ id: 'komizo-link', title: 'Download Link with Komizo', contexts: ['link'] });
  api.contextMenus.create({ id: 'komizo-media', title: 'Download with Komizo', contexts: ['image', 'video', 'audio'] });
  api.contextMenus.create({ id: 'komizo-page', title: 'Download This Page’s URL with Komizo', contexts: ['page'] });
}

if (api.contextMenus) {
  api.contextMenus.onClicked.addListener(async (info, tab) => {
    if (tab && tab.incognito) return;
    const link = info.linkUrl || info.srcUrl;
    // A frame's link was put there by the frame, not by the page around it.
    const result = await handOver(link || info.pageUrl, { referrer: (link && info.frameUrl) || info.pageUrl, pageTitle: tab?.title || info.pageUrl });
    if (!result.ok) await notify('Komizo could not take that download', result.error);
  });
}

async function notify(title, message) {
  try {
    if (api.notifications) {
      await api.notifications.create({ type: 'basic', iconUrl: 'icons/icon-128.png', title, message });
    }
  } catch { /* no notifications permission */ }
}

// MARK: Media sniffing (direct edition only; installed when the app reports it)

const mediaByTab = new Map();
/// The address of the page in each tab, and when that page last became another by changing it: what the tab asked for
/// before then belongs to the page it was.
const addresses = new Map(), movedAt = new Map();
const listed = (tabId) => KomizoMedia.tidyMedia(mediaByTab.get(tabId) || [], movedAt.get(tabId));
let snifferInstalled = false;

function installMediaSniffer() {
  if (snifferInstalled || !api.webRequest || !api.webRequest.onHeadersReceived) return;
  snifferInstalled = true;
  api.webRequest.onHeadersReceived.addListener((details) => {
    if (details.tabId < 0) return;
    const headerValue = (name) => { const h = (details.responseHeaders || []).find((x) => x.name.toLowerCase() === name); return h && h.value; };
    const contentType = headerValue('content-type');
    const range = headerValue('content-range');
    const kind = KomizoMedia.classifyResponse(details.url, contentType, { status: details.statusCode, range });
    const list = mediaByTab.get(details.tabId) || [];
    // It belongs to the page that asked for it, which may be gone by the time it is answered. A video opened by its own
    // address is asked for by the page before, and is the page.
    const at = (details.type !== 'main_frame' && sentCookies.get(details.requestId)?.at) || Date.now();
    for (const item of list) if (KomizoMedia.isPieceOf(details.url, item)) item.used = at;
    if (!kind) return;
    const url = KomizoMedia.normaliseMediaURL(details.url);
    // The size is the file's when the response was the whole file, or when a ranged one says the total.
    const length = headerValue('content-length');
    const size = KomizoMedia.rangeTotal(range) || (url === details.url && !range && length ? Number(length) : undefined);
    const item = { url, kind, contentType: contentType && contentType.split(';')[0], size, first: at, seen: at, from: [askerOf(details)], sent: sentCookies.get(details.requestId)?.sent };
    if (!KomizoMedia.recordMedia(list, item)) return;
    mediaByTab.set(details.tabId, list);
    api.tabs.get(details.tabId).then((tab) => {
      if (tab.incognito) return mediaByTab.delete(details.tabId);   // a private window is left alone
      if (kind === 'hls') readPlaylist(details.tabId, details.frameId, item);
      scheduleInspection(details.tabId);
      showCount(details.tabId);
    }, () => { /* the tab went away */ });
  }, REQUESTS, ['responseHeaders']);

  api.tabs.onRemoved.addListener((tabId) => { for (const known of [mediaByTab, addresses, movedAt]) known.delete(tabId); });
  // A page load starts the tab's list afresh: the content script reports it (`loaded`), because the browser calls it
  // 'loading' as well when a page only changes its own address, which Facebook does on opening a video from the feed,
  // whose files are by then on the list. A page no content script runs in is told by its address.
  api.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
    if (changeInfo.status === 'loading' && tab.url && !KomizoRequest.isHTTP(tab.url)) forgetMedia(tabId, Date.now());
    if (!changeInfo.url) return;
    // Chrome says so before anything the page asks for next. For a page load `loaded` takes it back.
    if (!KomizoMedia.samePage(addresses.get(tabId), changeInfo.url)) movedAt.set(tabId, Date.now());
    addresses.set(tabId, changeInfo.url);
  });
}

/// Drops what a tab fetched before `since`.
function forgetMedia(tabId, since) {
  mediaByTab.set(tabId, (mediaByTab.get(tabId) || []).filter((i) => i.seen >= since));
  showCount(tabId);
}

/// Every <video> on screen in a frame, shadow roots included (Reddit's player lives in one), with a small picture of
/// it. Run in each frame by the scripting API (Dailymotion's player is in an iframe), so it must not reach for
/// anything outside itself.
function frameVideos(key) {
  const all = [];
  (function walk(root) {
    for (const el of root.querySelectorAll('*')) {
      if (el.tagName === 'VIDEO') all.push(el);
      if (el.shadowRoot) walk(el.shadowRoot);
    }
  })(document);
  const picture = (v) => {
    try {
      const scale = Math.min(1, 480 / Math.max(v.videoWidth, v.videoHeight));
      const canvas = document.createElement('canvas');
      canvas.width = Math.round(v.videoWidth * scale); canvas.height = Math.round(v.videoHeight * scale);
      canvas.getContext('2d').drawImage(v, 0, 0, canvas.width, canvas.height);
      return canvas.toDataURL('image/jpeg', 0.7);
    } catch { return undefined; }   // a video from another site may be shown but not read
  };
  const started = (v) => (!v.paused || v.currentTime > 0) && v.readyState > 0;
  const videos = all.map((v) => ({ v, box: v.getBoundingClientRect() }))
    .filter(({ box }) => box.width * box.height > 0 && box.bottom > 0 && box.top < innerHeight && box.right > 0 && box.left < innerWidth)
    .map(({ v, box }) => ({ src: v.currentSrc || v.src || '', duration: Number.isFinite(v.duration) ? v.duration : 0, live: v.duration === Infinity,
      videoId: v.closest('[data-video-id]')?.dataset.videoId,
      width: v.videoWidth, height: v.videoHeight, area: box.width * box.height, loop: v.loop, paused: v.paused, muted: v.muted || v.volume === 0,
      started: started(v),
      // Before it starts, the page shows its poster, which the popup crops from the tab; the first frame is often black.
      frame: v.readyState > 1 && v.videoWidth && (started(v) || !v.poster) ? picture(v) : undefined,
      // Where it is in the window, for a crop of the visible tab; a frame inside the page cannot say, nor a page zoomed by pinching.
      box: window === top && !(window.visualViewport?.scale > 1) ? { x: box.x / innerWidth, y: box.y / innerHeight, width: box.width / innerWidth, height: box.height / innerHeight } : undefined }));
  (globalThis.browser ?? globalThis.chrome).runtime.sendMessage({ type: 'frameVideos', key, videos }).catch(() => {});
  return videos;
}

async function videosInTab(tabId) {
  // The browser answers for all frames together, and one still loading (an advert's, often) can hold that up for
  // many seconds. So each frame also reports by itself, and the others get a moment after the page's own.
  const key = crypto.randomUUID(), reported = [];
  let listen;
  const enough = new Promise((resolve) => {
    listen = (message, sender) => {
      if (!message || message.type !== 'frameVideos' || message.key !== key) return;
      reported.push(...message.videos);
      if (sender.frameId === 0) setTimeout(resolve, 400);
    };
  });
  api.runtime.onMessage.addListener(listen);
  try {
    const every = api.scripting.executeScript({ target: { tabId, allFrames: true }, func: frameVideos, args: [key], injectImmediately: true });
    const results = await Promise.race([every, enough]);
    return results ? results.flatMap((r) => r.result || []) : reported;
  } catch {
    return [];   // a page the extension may not script
  } finally {
    api.runtime.onMessage.removeListener(listen);
  }
}

/// The number on the icon: videos seen, not files.
function showCount(tabId) {
  const shown = KomizoMedia.groupVideos(withInspection(listed(tabId))).length;
  api.action.setBadgeText({ text: shown ? String(shown) : '', tabId });
}

/// A master playlist names the variant and audio playlists the player fetches next; reading it once lets the popup
/// list the master alone. This fetch brings all of a site's cookies or none, so it brings them only when the browser sent
/// them all; a redirect is then not followed, and the address it leads to is an item of its own.
async function readPlaylist(tabId, frameId, item) {
  try {
    const { url: page } = await api.tabs.get(tabId);
    const cookies = await siteCookies(item.url);
    const sent = KomizoRequest.browserCookies(cookies, { ...item, page });
    const all = sent.length === cookies.length && cookies.every((c) => sent.includes(c));
    const response = await fetch(item.url, all ? { credentials: 'include', redirect: 'error' } : { credentials: 'omit' });
    let text = response.ok ? await response.text() : null;
    if (text === null && !all) {
      // It wants one of the cookies its site lets other sites send: asked from the same frame, the browser picks those.
      const ask = (url) => fetch(url, { credentials: 'include' }).then((r) => (r.ok ? r.text() : null), () => null);
      [{ result: text }] = await api.scripting.executeScript({ target: { tabId, frameIds: [frameId] }, func: ask, args: [item.url] });
    }
    if (!text) return;
    item.children = KomizoMedia.hlsChildren(text, item.url);
    if (item.children.length) showCount(tabId);
  } catch { /* the popup lists every playlist instead */ }
}

// MARK: What each item is

/// What Komizo read from each item's first bytes or playlist (length, tracks, picture size), by URL.
const inspected = new Map();
/// Inspections in flight, by URL, so the popup waits for an answer already on its way instead of missing it.
const inspecting = new Map();
const inspectTimers = new Map();

/// Inspects a tab's new items shortly after they appear, so the popup usually has the answers when it opens.
function scheduleInspection(tabId) {
  clearTimeout(inspectTimers.get(tabId));
  inspectTimers.set(tabId, setTimeout(async () => {
    inspectTimers.delete(tabId);
    try {
      const tab = await api.tabs.get(tabId);
      await inspectItems(listed(tabId), tabId, tab.url);
      showCount(tabId);
    } catch { /* the tab went away */ }
  }, 1500));
}

/// Asks the app about the items it has not seen yet; the app reads them with the cookies the browser would send and the
/// page as referrer.
/// With `again`, also those it could not open last time: a refusal may have been a passing one.
const INSPECT_LIMIT = 16;   // what the app reads of one request
async function inspectItems(items, tabId, referrer, again = false) {
  const wanted = items.filter((i) => ['file', 'hls', 'mpd'].includes(i.kind));
  const unread = (url) => !inspected.has(url) || (again && inspected.get(url).error);
  const fresh = [...new Map(wanted.filter((i) => unread(i.url) && !inspecting.has(i.url)).map((i) => [i.url, i])).values()];
  for (let at = 0; at < fresh.length; at += INSPECT_LIMIT) {
    const batch = fresh.slice(at, at + INSPECT_LIMIT);
    const asking = askApp(batch, tabId, referrer);
    for (const item of batch) inspecting.set(item.url, asking);
  }
  await Promise.all([...new Set(wanted.map((i) => inspecting.get(i.url)).filter(Boolean))]);
}

async function askApp(fresh, tabId, referrer) {
  // Who asked is looked up for all of them at once, before a page load can empty the tab's list.
  const asked = await Promise.all(fresh.map(async ({ url, kind }) => (
    { url, kind, ...KomizoRequest.cookieFields({ url, kind, cookies: await cookiesFor(url, askedFor(tabId, url), referrer) }) })));
  const result = await post('/inspect', { items: asked, referrer, userAgent: navigator.userAgent });
  for (const item of fresh) inspecting.delete(item.url);
  // Only an answer counts. A refused request (not yet connected: 401), no app at all, or an app that ran out of time
  // leaves the items unasked, so the next popup asks again.
  if (!result.ok || !Array.isArray(result.json)) return;
  for (const info of result.json) inspected.set(info.url, info);
}

/// The items with what is known about them: length, picture size, which tracks, whether live.
function withInspection(items) {
  return items.map((item) => {
    const info = inspected.get(item.url);
    if (!info) return item;
    const known = {};
    for (const key of ['duration', 'video', 'audio', 'width', 'height', 'codec', 'live', 'error']) if (info[key] != null && item[key] == null) known[key] = info[key];
    return { ...item, ...known };
  });
}

/// What the page's own source says about its video: muxed progressive files the sniffer never sees as one request,
/// Facebook's signed-in and signed-out pages both embed their DASH representation table, so no extra fetch is needed.
async function pageItems(tabId, tabUrl) {
  const scan = async () => {
    const scanned = await api.tabs.sendMessage(tabId, { type: 'scan' }, { frameId: 0 });
    if (!scanned || !Array.isArray(scanned.items)) return { items: [] };
    // Text out of a page: from here on every address is spelled the way the browser reads it, for Komizo to read alike.
    const plain = (url) => url && new URL(url).href;
    const items = scanned.items.flatMap((i) => { try { return [{ ...i, url: plain(i.url), audioUrl: plain(i.audioUrl) }]; } catch { return []; } });
    return { ...scanned, items };
  };
  try {
    return await scan();
  } catch {
    // A tab opened before the extension was installed or reloaded has no content script yet; put one in and ask again.
    try {
      await api.scripting.executeScript({ target: { tabId, frameIds: [0] }, files: ['lib/links.js', 'lib/media.js', 'content.js'] });
      return await scan();
    } catch {
      return { items: [] };
    }
  }
}

// MARK: Messages from the popup and content scripts

api.runtime.onMessage.addListener((message, sender, sendResponse) => {
  (async () => {
    switch (message && message.type) {
      case 'status': {
        const state = await refreshStatus();
        const s = await settings();
        const { tabId, tabUrl = '' } = message;
        const reply = { ...state, capture: s.capture, port: s.port, unsupported: KomizoMedia.unsupportedSite(tabUrl) };
        if (!state.media || tabId == null || reply.unsupported) return { ...reply, main: null, others: [], pageTitle: message.tabTitle };
        const [scanned, videos] = await Promise.all([pageItems(tabId), videosInTab(tabId)]);
        // Newest first: what the player fetched last is most likely what is on screen now.
        const items = scanned.items.filter((i) => !KomizoMedia.isAdHost(i.url)).concat(listed(tabId).reverse());
        const asked = new Map((mediaByTab.get(tabId) || []).map((i) => [i.url, askedFor(tabId, i.url)]));
        // Anything still unread is read now; the app answers within a few seconds with what it has.
        await inspectItems(items, tabId, tabUrl, true);
        const reader = KomizoMedia.pageReaderItem(tabUrl);
        const view = KomizoMedia.popupView((reader ? [reader] : []).concat(withInspection(items)), videos, { tabUrl, av1: state.av1, since: movedAt.get(tabId) });
        // Kept with each copy, because this worker may sleep, and forget, before the user picks one.
        for (const copy of [view.main, ...view.others].flatMap((video) => (video ? video.copies : []))) {
          copy.asked = [copy.url, copy.audioUrl].map((url) => url && asked.get(KomizoMedia.normaliseMediaURL(url)));
        }
        return { ...reply, ...view, pageTitle: KomizoMedia.bestTitle(message.tabTitle, scanned.ogTitle, scanned.heading) };
      }
      case 'pair': return pair();
      case 'download': return takeLink(message, sender);
      case 'grab': return grab(message);
      case 'setCapture': await api.storage.local.set({ capture: !!message.value }); return { ok: true };
      case 'setPort': await api.storage.local.set({ port: Number(message.value) || 48512 }); return refreshStatus();

      case 'disconnect': await api.storage.local.set({ token: null }); return refreshStatus();

      case 'loaded': {
        if (!sender.tab || sender.frameId !== 0) return null;
        addresses.set(sender.tab.id, sender.url);
        movedAt.delete(sender.tab.id);
        forgetMedia(sender.tab.id, message.since);
        return null;
      }
      case 'frameVideos': return null;   // for videosInTab
      default: return { ok: false, error: 'Unknown message' };
    }
  })().then(sendResponse, (error) => sendResponse({ ok: false, error: String(error) }));
  return true;
});

// MARK: Lifecycle

api.runtime.onInstalled.addListener(() => { installMenus(); refreshStatus(); });
api.runtime.onStartup && api.runtime.onStartup.addListener(() => { installMenus(); refreshStatus(); });
if (api.alarms) {
  api.alarms.create(STATUS_ALARM, { periodInMinutes: 0.5 });
  api.alarms.onAlarm.addListener((alarm) => { if (alarm.name === STATUS_ALARM) { refreshStatus(); settleHeld(); } });
}
refreshStatus();
settleHeld();
globalThis.komizo = { fetchStatus, pair, handOver, refreshStatus, settings };
