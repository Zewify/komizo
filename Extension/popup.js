const api = globalThis.browser ?? globalThis.chrome;
const $ = (id) => document.getElementById(id);
const PLAY = 'M8 5v14l11-7z', NOTE = 'M12 3v10.6A4 4 0 1 0 14 17V7h4V3z';

async function currentTab() {
  const [tab] = await api.tabs.query({ active: true, currentWindow: true });
  return tab;
}

function showConnection(capture) {
  $('state').textContent = capture ? 'connected' : 'paused';
}

async function render() {
  const tab = await currentTab();
  if (tab && tab.incognito) {
    $('wait').hidden = true;
    $('private').hidden = false;
    return;
  }
  // Taken before Komizo reads the page's files, so that a page scrolling meanwhile is not what the crop shows.
  shot = tab ? takeShot(tab) : null;
  shot?.catch(() => {});   // no picture of a page the browser keeps to itself
  const state = await api.runtime.sendMessage({ type: 'status', tabId: tab && tab.id, tabUrl: tab && tab.url, tabTitle: tab && tab.title });
  for (const id of ['wait', 'connect', 'down', 'ready']) $(id).hidden = true;
  const dot = $('dot');
  dot.className = 'dot';
  if (!state || !state.connected) {
    $('state').textContent = 'not running';
    $('down').hidden = false;
    $('portHint').textContent = `Looking on port ${state && state.port ? state.port : 48512}.`;
    return;
  }
  if (!state.paired) {
    $('state').textContent = 'not connected';
    dot.classList.add('warn');
    $('connect').hidden = false;
    return;
  }
  showConnection(state.capture);
  dot.classList.add('on');
  $('ready').hidden = false;
  $('capture').checked = !!state.capture;
  if (state.media) showVideos(state, tab);
}

/// The video being watched with its one button, and the others behind a closed line. Without a main video, or with one
/// that may be another, the line is open, because the person has to look.
function showVideos({ main, others = [], pageTitle, unsupported }, tab) {
  const titleOf = (video) => KomizoMedia.titleOf(video, pageTitle || tab.title);
  const send = (video) => api.runtime.sendMessage({ type: 'grab', copies: video.copies, tabId: tab.id, referrer: tab.url, pageTitle: titleOf(video) });

  $('hint').hidden = !!main;
  $('hint').textContent = unsupported || (others.length ? 'Play the video you want, then open Komizo again. Or pick one here.' : 'Nothing yet. Play a video and look again.');

  $('main').hidden = !main;
  if (main) showMain(main, KomizoMedia.videoName(titleOf(main)), () => send(main));

  $('others').hidden = !others.length;
  $('others').open = !main || main.unsure;
  $('othersTitle').textContent = main ? 'Other videos' : 'Videos on this page';
  $('list').replaceChildren(...others.map((video) => row(video, () => send(video))));
}

function showMain(main, name, send) {
  const stage = $('stage'), length = $('length'), facts = $('facts'), button = $('grab');
  stage.replaceChildren(mark(main.sound ? NOTE : PLAY, 44), length);
  length.hidden = !main.live && !main.clock;
  length.textContent = main.live ? 'LIVE' : main.clock;
  length.classList.toggle('live', main.live);
  showPicture(stage, main, name);
  $('name').textContent = name;
  $('name').title = name;
  facts.textContent = main.error || main.facts;
  facts.classList.toggle('error', !!main.error);
  button.disabled = main.live || !!main.error;
  button.textContent = main.live ? 'Live streams cannot be saved' : main.error ? 'Not saved' : main.sound ? 'Grab this sound' : 'Grab this video';
  button.onclick = async () => {
    button.disabled = true;
    button.textContent = 'Sending to Komizo…';
    const result = await send();
    if (result && result.ok) {
      button.textContent = result.cancelled ? 'Cancelled' : 'Sent to Komizo';
      // Komizo refused the best copy and took a later one: say what it is.
      if (result.copy) facts.textContent = main.copyFacts[result.copy];
      return;
    }
    button.textContent = 'Not saved';
    facts.textContent = (result && result.error) || 'Komizo did not answer';
    facts.classList.add('error');
  };
}

function row(video, send) {
  const li = document.createElement('li');
  const thumb = element('span', 'thumb'), text = element('span', 'text');
  thumb.append(mark(video.sound ? NOTE : PLAY, 18));
  showPicture(thumb, video, '');
  const subtitle = element('span', 'subtitle', video.subtitle);
  if (video.error) subtitle.title = video.error;
  text.append(element('span', 'title', video.title), subtitle);
  const button = element('button', '', video.live ? 'Live' : 'Grab');
  button.setAttribute('aria-label', `Grab ${video.title}`);
  button.disabled = !video.copies.length;
  button.addEventListener('click', async () => {
    button.disabled = true;
    const result = await send();
    button.removeAttribute('aria-label');
    button.textContent = !result || !result.ok ? 'Not saved' : result.cancelled ? 'Cancelled' : 'Sent';
    if (result && result.ok) {
      if (result.copy) subtitle.textContent = video.copyFacts[result.copy];   // as in showMain
      return;
    }
    // Why it was refused goes under the title, where there is room to read it.
    subtitle.textContent = (result && result.error) || 'Komizo did not answer';
    subtitle.classList.add('error');
  });
  li.append(thumb, text, button);
  return li;
}

function element(tag, className, text) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text) el.textContent = text;
  return el;
}

function mark(path, size) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  for (const [key, value] of Object.entries({ viewBox: '0 0 24 24', width: size, height: size, fill: '#fff', opacity: 0.6, 'aria-hidden': true })) svg.setAttribute(key, value);
  svg.append(document.createElementNS(svg.namespaceURI, 'path'));
  svg.firstChild.setAttribute('d', path);
  return svg;
}

/// Puts a picture over the play mark: a frame of the video, else the video as it shows in the tab. With neither, the mark
/// stays. The page's own poster is not loaded: the popup asks the network for nothing.
async function showPicture(box, video, alt) {
  for (const source of [() => video.frame, () => visiblePart(video.box)]) {
    try {
      const src = await source();
      if (!src) continue;
      const img = new Image();
      img.src = src;
      await img.decode();
      img.alt = alt && `Picture of ${alt}`;
      img.classList.toggle('wide', img.naturalWidth / img.naturalHeight > 1.6);
      box.querySelector('svg').replaceWith(img);
      return;
    } catch { /* the next one */ }
  }
}

/// The tab as it shows, taken once per look: Chrome allows two of these a second.
let shot = null;
async function takeShot(tab) {
  const img = new Image();
  img.src = await api.tabs.captureVisibleTab(tab.windowId, { format: 'jpeg', quality: 80 });
  await img.decode();
  return img;
}

/// The video as it shows in the tab, for players that let nobody read their frames and videos that have not started.
async function visiblePart(box) {
  if (!box || !shot) return null;
  const page = await shot;
  const left = Math.max(0, box.x), top = Math.max(0, box.y);
  const width = Math.min(1, box.x + box.width) - left, height = Math.min(1, box.y + box.height) - top;
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(width * page.naturalWidth);
  canvas.height = Math.round(height * page.naturalHeight);
  canvas.getContext('2d').drawImage(page, left * page.naturalWidth, top * page.naturalHeight, canvas.width, canvas.height, 0, 0, canvas.width, canvas.height);
  return canvas.toDataURL('image/jpeg', 0.8);
}

$('pairButton').addEventListener('click', async () => {
  $('pairButton').disabled = true;
  $('pairButton').textContent = 'Waiting for Komizo…';
  const result = await api.runtime.sendMessage({ type: 'pair' });
  if (!result || !result.ok) {
    $('pairError').hidden = false;
    $('pairError').textContent = (result && result.error) || 'Could not connect';
    $('pairButton').disabled = false;
    $('pairButton').textContent = 'Connect to Komizo';
  }
  await render();
});
$('capture').addEventListener('change', async (event) => {
  await api.runtime.sendMessage({ type: 'setCapture', value: event.target.checked });
  showConnection(event.target.checked);
});
$('options').addEventListener('click', (event) => { event.preventDefault(); api.runtime.openOptionsPage(); });
$('disconnect').addEventListener('click', async (event) => { event.preventDefault(); await api.runtime.sendMessage({ type: 'disconnect' }); await render(); });
render();
