// Catches clicks on links to files while Komizo is connected, so Safari gets downloads too. A plain left click only;
// modifier clicks and the browser's own download flow are left alone.
(function () {
  const api = globalThis.browser ?? globalThis.chrome;
  let connected = false;
  let capture = true;

  api.storage.local.get({ connected: false, capture: true, token: null }).then((s) => {
    connected = !!(s.connected && s.token);
    capture = s.capture !== false;
  });
  api.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    api.storage.local.get({ connected: false, capture: true, token: null }).then((s) => {
      connected = !!(s.connected && s.token);
      capture = s.capture !== false;
    });
  });

  // A new document, or one the browser kept and shows again, not a page that only changed its address: the background then
  // forgets what the tab fetched before. Put into an open page later (`pageItems`), this is no load.
  const loaded = (since) => api.runtime.sendMessage({ type: 'loaded', since }).catch(() => {});
  // It begins with the page's answer: until then the page before is still there, and fetching.
  const answered = () => Date.now() - performance.now() + (performance.getEntriesByType('navigation')[0]?.responseStart || 0);
  if (document.readyState === 'loading') loaded(answered());
  window.addEventListener('pageshow', (event) => { if (event.persisted) loaded(Date.now()); });

  const address = location.href;
  const handedOver = new Map();   // the links Komizo was asked to take, which this page takes back when it does not

  // The popup asks for the page's own video sources, and its own name for itself.
  api.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message?.type === 'waiting') sendResponse(handedOver.has(message.url));
    if (message?.type === 'clickAgain') {
      sendResponse(handedOver.has(message.url));
      handedOver.get(message.url)?.click();
    }
    if (!message || message.type !== 'scan') return false;
    const media = globalThis.KomizoMedia;
    let found = [];
    if (media && media.findDashSets) {
      const html = document.documentElement.outerHTML;
      // Joinable DASH pairs first, then plain progressive files.
      found = media.findDashSets(html).concat(media.findInPage(html));
    }
    // Written for the page as it was loaded; one that changed its address seldom changes it.
    const og = media?.samePage(address, location.href) && document.querySelector('meta[property="og:title"]');
    const heading = [...document.querySelectorAll('h1, h2')].map((h) => h.textContent.trim()).find((t) => t && t.length <= 120);
    sendResponse({ items: found, ogTitle: og ? og.content : null, heading: heading || null });
    return false;
  });

  document.addEventListener('click', (event) => {
    if (!connected || !capture || api.extension?.inIncognitoContext) return;
    // A click by a script is the browser's to handle: it knows which cookies such a request may have.
    if (!event.isTrusted || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const anchor = event.target && event.target.closest && event.target.closest('a[href]');
    if (!anchor) return;
    const href = anchor.href;
    if (!KomizoLinks.isFileLink(href, anchor.hasAttribute('download'))) return;
    event.preventDefault();
    event.stopPropagation();
    // The click it takes to give the link back, without the page's own scripts. In this frame, because the browser blocks a
    // new window nobody clicked for just now.
    const again = Object.assign(document.createElement('a'), { href, target: '_self', rel: anchor.rel, referrerPolicy: anchor.referrerPolicy });
    if (anchor.hasAttribute('download')) again.download = anchor.download;
    handedOver.set(href, again);
    // Refused or cancelled, the background gives it back; only one that is not there cannot, and then the click is still fresh.
    const here = () => { again.target = anchor.target || document.querySelector('base[target]')?.target || ''; again.click(); };
    const ask = async () => api.runtime.sendMessage({ type: 'download', url: href, referrer: location.href, pageTitle: document.title });   // throws at once when the extension was reloaded
    ask().then((result) => { if (!result?.ok) here(); }, here);
  }, true);
})();
