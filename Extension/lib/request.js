// Building what the extension sends to the app.
(function (root) {
  function cookieHeader(cookies) {
    return (cookies || []).map((c) => `${c.name}=${c.value}`).join('; ');
  }

  /// Whether two addresses are of one site. A browser takes no cookie for a whole suffix (co.uk, github.io), so one of
  /// `url`'s cookies that both hosts share proves it; without one, only the same host counts.
  function sameSite(url, other, cookies) {
    let a, b;
    try { a = new URL(url); b = new URL(other); } catch { return false; }
    const within = (domain) => b.hostname === domain || b.hostname.endsWith(`.${domain}`);
    return a.protocol === b.protocol && (a.hostname === b.hostname || cookies.some((c) => !c.hostOnly && within(c.domain.replace(/^\./, ''))));
  }

  /// Of `url`'s cookies, those the browser itself sends when the page asks for it. `sent` is the Cookie header it was seen
  /// to send, which no rule here can know better: a cookie counts by its name and value together. When the site's own page
  /// alone asked, one whose value is another by now was renewed and is taken as it is now; any other goes as it was sent,
  /// to this host alone, because it may be a different cookie of the same name.
  /// Without the header (Safari, an address only named in the page's text): all of them within one site, else none,
  /// because other sites' cookies may be blocked, and Safari does not tell a cookie marked for other sites from an
  /// unmarked one. `from` lists who asked, the page itself where it holds nothing; a frame is not the page.
  function browserCookies(cookies, { url, page, from, sent }) {
    const own = (asker) => sameSite(url, asker ?? page, cookies), askers = from || [null];
    if (sent == null) return own(page) && askers.some(own) ? cookies : [];
    const renewed = own(page) && askers.every(own), pairs = sent.split('; ').filter(Boolean);
    const pair = (c) => `${c.name}=${c.value}`;
    return pairs.flatMap((p) => {
      const same = cookies.filter((c) => pair(c) === p), [name, ...value] = p.split('=');
      if (same.length) return same;
      const named = cookies.filter((c) => c.name === name && !pairs.includes(pair(c)));
      return renewed && named.length === 1 ? named : [{ name, value: value.join('='), domain: new URL(url).hostname, hostOnly: true, path: '/' }];
    });
  }

  /// Of `url`'s cookies, those a click on a link to it brings along: from another site's page not the `SameSite=Strict` ones.
  function clickedCookies(cookies, { url, page }) {
    return sameSite(url, page, cookies) ? cookies : cookies.filter((c) => c.sameSite !== 'strict');
  }

  const same = (a, b) => a.name === b.name && a.domain === b.domain && a.path === b.path;

  /// The cookies as Komizo wants them: `jar`, each with its scope, so it can tell for every request which ones go along.
  /// `cookies` is for a Komizo that does not read `jar`: whole files get it, a video with a sound track only what both its
  /// addresses get, and a stream none.
  function cookieFields({ url, kind = 'file', cookies = [], audioUrl, audioCookies = [] }) {
    const scoped = (list, address) => list.map((c) => ({ name: c.name, value: c.value, domain: c.domain.replace(/^\./, ''), hostOnly: c.hostOnly !== false,
      path: c.path || '/', secure: !!c.secure || /^https:/i.test(address) }));
    const jar = scoped(cookies, url).concat(scoped(audioCookies.filter((a) => !cookies.some((c) => same(a, c))), audioUrl));
    const anywhere = kind === 'file' ? cookies : kind === 'dash' ? cookies.filter((c) => audioCookies.some((a) => same(a, c))) : [];
    return { ...(jar.length && { jar }), ...(anywhere.length && { cookies: cookieHeader(anywhere) }) };
  }

  function buildDownloadBody({ url, filename, referrer, cookies, userAgent, pageTitle, kind, audioUrl, audioCookies, videoId, grab, more, browserKeeps, id }) {
    const body = { url, ...cookieFields({ url, kind, cookies, audioUrl, audioCookies }) };
    if (audioUrl) body.audioUrl = audioUrl;
    if (videoId) body.videoId = String(videoId);
    if (filename) body.filename = filename;
    if (referrer) body.referrer = referrer;
    if (userAgent) body.userAgent = userAgent;
    if (pageTitle) body.pageTitle = pageTitle;
    if (kind) body.kind = kind;
    if (grab) body.grab = grab;
    if (more) body.more = true;
    if (browserKeeps) body.browserKeeps = true;
    if (id) body.id = id;
    return body;
  }

  function isHTTP(url) {
    try { const u = new URL(url); return u.protocol === 'http:' || u.protocol === 'https:'; } catch { return false; }
  }

  const api = { cookieHeader, browserCookies, clickedCookies, cookieFields, buildDownloadBody, isHTTP };
  root.KomizoRequest = api;
  if (typeof module !== 'undefined') module.exports = api;
})(globalThis);
