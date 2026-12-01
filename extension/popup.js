'use strict';

const $ = (id) => document.getElementById(id);
const KIND = { hls: 'HLS', dash: 'DASH' };
let tab = null;

function sizeText(n) {
  if (!n) return '';
  const u = ['B', 'KB', 'MB', 'GB'];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) (n /= 1024), i++;
  return `${n.toFixed(i ? 1 : 0)} ${u[i]}`;
}

function shortName(url) {
  try {
    const u = new URL(url);
    return decodeURIComponent(u.pathname.split('/').filter(Boolean).pop() || u.hostname);
  } catch {
    return url;
  }
}

function kindLabel(item) {
  if (KIND[item.kind]) return KIND[item.kind];
  const ext = /\.([a-z0-9]{2,4})(\?|$)/i.exec(new URL(item.url).pathname);
  return (ext ? ext[1] : (item.mime || 'file').split('/')[1] || 'file').toUpperCase().slice(0, 4);
}

async function send(item, btn) {
  btn.disabled = true;
  const r = await chrome.runtime.sendMessage({ type: 'sendMedia', tabId: tab.id, item });
  if (r.ok) window.close();
  else {
    $('status').textContent = r.error;
    btn.disabled = false;
  }
}

async function refresh() {
  $('status').textContent = 'Checking…';
  $('retry').hidden = true;
  let connected = false;
  let version = '';
  try {
    ({ connected, version } = await chrome.runtime.sendMessage({ type: 'status' }));
  } catch {}
  $('dot').classList.toggle('on', connected);
  $('status').textContent = connected ? `Connected to Rea DM ${version}` : 'Rea DM is not running';
  $('retry').hidden = connected;
  $('open').hidden = connected;
  $('all').disabled = !connected;
  $('page').disabled = !connected || !/^https?:/.test(tab?.url || '');

  let r = { ok: false, items: [] };
  try {
    r = await chrome.runtime.sendMessage({ type: 'mediaList', tabId: tab.id });
  } catch {}
  const items = (r.ok ? r.items : []).slice().reverse();
  $('page').textContent = r.videoSite ? 'Download this video' : 'Download the video on this page';
  $('media').replaceChildren(
    ...items.map((item) => {
      const li = document.createElement('li');
      const kind = document.createElement('span');
      kind.className = 'kind';
      kind.textContent = kindLabel(item);
      const name = document.createElement('div');
      name.className = 'name';
      name.title = item.url;
      name.textContent = shortName(item.url);
      const size = document.createElement('div');
      size.className = 'size';
      size.textContent = [sizeText(item.size), item.kind === 'file' ? '' : 'stream'].filter(Boolean).join(' · ');
      const info = document.createElement('div');
      info.style.minWidth = '0';
      info.append(name, size);
      const btn = document.createElement('button');
      btn.textContent = 'Download';
      btn.disabled = !connected;
      btn.addEventListener('click', () => send(item, btn));
      li.append(kind, info, btn);
      return li;
    })
  );
  $('none').hidden = items.length > 0 || r.videoSite;
}

(async () => {
  [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const p = await chrome.storage.local.get({ enabled: true, port: 47831 });
  $('enabled').checked = p.enabled;
  $('port').value = p.port;
  $('enabled').addEventListener('change', (e) => chrome.storage.local.set({ enabled: e.target.checked }));
  $('port').addEventListener('change', async (e) => {
    await chrome.storage.local.set({ port: +e.target.value || 47831 });
    refresh();
  });
  $('all').addEventListener('click', async () => {
    const r = await chrome.runtime.sendMessage({ type: 'allLinks' });
    if (r.ok) window.close();
    else $('status').textContent = r.error;
  });
  $('page').addEventListener('click', (e) => send(null, e.target));
  $('retry').addEventListener('click', refresh);
  $('open').addEventListener('click', () => chrome.tabs.create({ url: 'rea-dm://open' }));
  refresh();
})();
