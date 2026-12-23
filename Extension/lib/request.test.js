const { test } = require('node:test');
const assert = require('node:assert/strict');
const { browserCookies, buildDownloadBody, clickedCookies, cookieHeader, isHTTP } = require('./request.js');

test('cookie header joins name=value pairs', () => {
  assert.equal(cookieHeader([{ name: 'a', value: '1' }, { name: 'b', value: 'x y' }]), 'a=1; b=x y');
  assert.equal(cookieHeader([]), '');
  assert.equal(cookieHeader(undefined), '');
});

test('body carries only what is set', () => {
  const body = buildDownloadBody({ url: 'https://x.com/a.zip', filename: 'a.zip', referrer: 'https://x.com/', userAgent: 'UA', pageTitle: 'T', kind: 'hls' });
  assert.deepEqual(body, { url: 'https://x.com/a.zip', filename: 'a.zip', referrer: 'https://x.com/', userAgent: 'UA', pageTitle: 'T', kind: 'hls' });
  assert.deepEqual(buildDownloadBody({ url: 'https://x.com/a.zip', cookies: [], filename: '' }), { url: 'https://x.com/a.zip' });
  assert.deepEqual(buildDownloadBody({ url: 'https://x.com/v.mp4', kind: 'dash', audioUrl: 'https://x.com/a.mp4', videoId: '26934216426212982' }), { url: 'https://x.com/v.mp4', kind: 'dash', audioUrl: 'https://x.com/a.mp4', videoId: '26934216426212982' });
});

test('only http and https urls are sent', () => {
  assert.equal(isHTTP('https://x.com/a'), true);
  assert.equal(isHTTP('http://x.com/a'), true);
  assert.equal(isHTTP('file:///etc/passwd'), false);
  assert.equal(isHTTP('blob:https://x.com/abc'), false);
  assert.equal(isHTTP('nope'), false);
});

const cookie = (name, domain, more = {}) => ({ name, value: '1', domain, hostOnly: !domain.startsWith('.'), path: '/', secure: false, ...more });
const names = (cookies) => cookies.map((c) => c.name).join();

test('the cookies the browser was seen to send, and no others', () => {
  const cookies = [cookie('strict', 'v.example'), cookie('plain', 'v.example'), cookie('none', 'v.example')];
  const url = 'https://v.example/a.mp4', page = 'https://v.example/';
  assert.equal(names(browserCookies(cookies, { url, page: 'https://other.example/', sent: 'none=1' })), 'none');
  assert.equal(names(browserCookies(cookies, { url, page, sent: '' })), '', 'none sent, though the page is its own');
  assert.equal(names(browserCookies(cookies, { url, page: 'https://www.example/', sent: 'strict=1; plain=1; none=1' })), 'strict,plain,none', 'a sister host no cookie vouches for');
  const twice = [cookie('id', 'v.example', { value: 'a' }), cookie('id', '.example', { value: 'b' })];
  assert.deepEqual(browserCookies(twice, { url, sent: 'id=b' }).map((c) => c.value), ['b'], 'of two with one name, the one that was sent');
});

test('a cookie whose value is another by now: today\'s within its own site, else the one that was sent, for that host alone', () => {
  const cookies = [cookie('id', '.v.example', { value: 'now' })], url = 'https://www.v.example/a.mp4', page = 'https://www.v.example/';
  const got = (more) => browserCookies(cookies, { url, page, sent: 'id=then', ...more }).map((c) => `${c.value} ${c.domain} ${c.hostOnly}`).join();
  const sent = 'then www.v.example true';
  assert.equal(got({ from: [page] }), 'now .v.example false');
  assert.equal(got({ from: [null] }), 'now .v.example false', 'the page asked, unnamed');
  assert.equal(got({ page: 'https://other.example/' }), sent, 'embedded in another site');
  for (const from of ['https://third.example', '', 'null']) assert.equal(got({ from: [page, from] }), sent, `asked for by "${from}" as well`);
  assert.equal(got({ from: [page], sent: 'id=now; id=then' }), `now .v.example false,${sent}`, 'two of one name');
});

test('a link the user clicked gets what the browser gives a click', () => {
  const cookies = [cookie('strict', '.v.example', { sameSite: 'strict' }), cookie('lax', 'www.v.example', { sameSite: 'lax' }), cookie('plain', 'www.v.example', { sameSite: 'unspecified' })];
  const url = 'https://www.v.example/a.zip', got = (page) => names(clickedCookies(cookies, { url, page }));
  assert.equal(got('https://www.v.example/files'), 'strict,lax,plain');
  assert.equal(got('https://v.example/files'), 'strict,lax,plain', 'a sister host');
  for (const page of ['https://other.example/', 'about:srcdoc', undefined]) assert.equal(got(page), 'lax,plain', String(page));
});

test('without the header seen: all within one site, else none', () => {
  const sent = (cookies, url, page, from) => names(browserCookies(cookies, { url, page, from }));
  const camera = [cookie('strict', '192.168.1.1', { sameSite: 'strict' }), cookie('plain', '192.168.1.1', { sameSite: 'unspecified' }), cookie('none', '192.168.1.1', { sameSite: 'no_restriction' })];
  const porch = 'http://192.168.1.1/porch.m3u8', all = 'strict,plain,none';
  assert.equal(sent(camera, porch, 'http://other.example/'), '', 'Safari calls an unmarked cookie no_restriction, so the mark says nothing');
  assert.equal(sent(camera, porch, 'http://192.168.1.1/cameras'), all, 'its own page');
  assert.equal(sent(camera, porch, 'https://192.168.1.1/cameras'), '', 'another scheme is another site');
  assert.equal(sent(camera, porch, undefined), '');
  // Another site, an unnamed origin, a frame.
  for (const from of ['https://third.example', 'null', '']) assert.equal(sent(camera, porch, 'http://192.168.1.1/', [from]), '', from);
  assert.equal(sent(camera, porch, 'http://192.168.1.1/', ['http://third.example', 'http://192.168.1.1']), all, 'the page asked as well');
  assert.equal(sent(camera, porch, 'http://192.168.1.1/', [null]), all, 'the page asked, unnamed');
  assert.equal(sent(camera, porch, 'http://other.example/', ['http://192.168.1.1']), '', 'its own frame inside another site');
  // Sister hosts are one site only when a cookie says so.
  const shared = [cookie('login', '.site.example'), cookie('own', 'cdn.site.example')];
  assert.equal(sent(shared, 'https://cdn.site.example/v.m3u8', 'https://www.site.example/watch'), 'login,own');
  assert.equal(sent(shared, 'https://cdn.site.example/v.m3u8', 'https://site.example/watch'), 'login,own');
  assert.equal(sent(shared, 'https://cdn.site.example/v.m3u8', 'https://another.example/watch'), '');
  assert.equal(sent([cookie('own', 'one.github.io')], 'https://one.github.io/v.m3u8', 'https://two.github.io/'), '');
  assert.equal(sent([cookie('own', 'github.io')], 'https://github.io/v.m3u8', 'https://two.github.io/'), '', 'a cookie of one host alone proves nothing');
});

test('cookies travel with their scope, once each, and only over https from an https address', () => {
  const login = cookie('login', '.site.example', { path: '/v' }), own = cookie('own', 'www.site.example'), sound = cookie('sound', 'cdn.site.example');
  const { jar } = buildDownloadBody({ url: 'https://www.site.example/v/a', cookies: [login, own], kind: 'dash', audioUrl: 'http://cdn.site.example/v/b', audioCookies: [login, sound] });
  assert.deepEqual(jar, [
    { name: 'login', value: '1', domain: 'site.example', hostOnly: false, path: '/v', secure: true },
    { name: 'own', value: '1', domain: 'www.site.example', hostOnly: true, path: '/', secure: true },
    { name: 'sound', value: '1', domain: 'cdn.site.example', hostOnly: true, path: '/', secure: false },
  ]);
  const { hostOnly, ...unsaid } = own;
  assert.equal(buildDownloadBody({ url: 'https://www.site.example/', cookies: [unsaid] }).jar[0].hostOnly, true, 'a browser that does not say');
});

test('a Komizo that reads no jar gets the cookies every address of the item shares', () => {
  const login = cookie('login', '.site.example'), own = cookie('own', 'www.site.example'), url = 'https://www.site.example/a';
  const old = (more) => buildDownloadBody({ url, cookies: [login, own], ...more }).cookies;
  assert.equal(old({}), 'login=1; own=1');
  assert.equal(old({ kind: 'file' }), 'login=1; own=1');
  assert.equal(old({ kind: 'dash', audioUrl: 'https://www.site.example/b', audioCookies: [login, own] }), 'login=1; own=1');
  assert.equal(old({ kind: 'dash', audioUrl: 'https://cdn.site.example/b', audioCookies: [login] }), 'login=1');
  assert.equal(old({ kind: 'dash', audioUrl: 'https://other.example/b', audioCookies: [] }), undefined);
  for (const kind of ['hls', 'mpd']) assert.equal(old({ kind }), undefined, kind);
});
