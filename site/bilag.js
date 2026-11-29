// Bilag fra telefonen. Billeder lægges først i en kø i telefonen (IndexedDB) og sendes derfra,
// så intet går tabt uden net. Først når serveren svarer, at bilaget er gemt og læst, vises ✅.
const $ = (s) => document.querySelector(s);
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const SAFE = ['gemt', 'kladde', 'numina_kladde', 'bogfoert'];
const MAX_SIDE = 2000;   // pixels på den lange led; rigeligt til at læse en kvittering
const PAGE_WIDTH = 1400; // bredde pr. side, når flere sider sættes sammen
const MAX_HEIGHT = 7800; // Claude læser billeder op til 8000 px

let server = [];          // bilag fra serveren
let queue = [];           // bilag i telefonens kø
let pages = [];           // sider til bilaget, der er ved at blive taget (flere sider)
let sending = false;

function toast(msg) {
  const el = $('#toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toast.t);
  toast.t = setTimeout(() => el.classList.remove('show'), 4000);
}

// ---------- Kø i IndexedDB ----------
const dbp = new Promise((resolve, reject) => {
  const r = indexedDB.open('yourguide-bilag', 1);
  r.onupgradeneeded = () => r.result.createObjectStore('queue', { keyPath: 'id' });
  r.onsuccess = () => resolve(r.result);
  r.onerror = () => reject(r.error);
});
async function store(mode, fn) {
  const db = await dbp;
  return new Promise((resolve, reject) => {
    const tx = db.transaction('queue', mode);
    const req = fn(tx.objectStore('queue'));
    tx.oncomplete = () => resolve(req?.result);
    tx.onerror = () => reject(tx.error);
  });
}
const qAll = () => store('readonly', (s) => s.getAll());
const qPut = (item) => store('readwrite', (s) => s.put(item));
const qDel = (id) => store('readwrite', (s) => s.delete(id));

// ---------- Billeder ----------
async function bitmap(file) {
  try { return await createImageBitmap(file, { imageOrientation: 'from-image' }); } catch { /* ældre browsere */ }
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    return img;
  } finally { URL.revokeObjectURL(url); }
}
const canvasBlob = (c) => new Promise((resolve) => c.toBlob(resolve, 'image/jpeg', 0.85));

async function compress(file) {
  const img = await bitmap(file);
  const scale = Math.min(1, MAX_SIDE / Math.max(img.width, img.height));
  const c = document.createElement('canvas');
  c.width = Math.round(img.width * scale);
  c.height = Math.round(img.height * scale);
  c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
  return canvasBlob(c);
}

// Flere sider sættes under hinanden til ét billede, så det bliver ét bilag i Numina.
async function stitch(files) {
  const imgs = await Promise.all(files.map(bitmap));
  const width = Math.min(PAGE_WIDTH, Math.max(...imgs.map((i) => i.width)));
  let heights = imgs.map((i) => Math.round(i.height * (width / i.width)));
  const total = heights.reduce((a, h) => a + h, 0);
  const shrink = Math.min(1, MAX_HEIGHT / total);
  heights = heights.map((h) => Math.round(h * shrink));
  const c = document.createElement('canvas');
  c.width = Math.round(width * shrink);
  c.height = heights.reduce((a, h) => a + h, 0);
  const g = c.getContext('2d');
  g.fillStyle = '#fff';
  g.fillRect(0, 0, c.width, c.height);
  let y = 0;
  imgs.forEach((img, i) => { g.drawImage(img, 0, y, c.width, heights[i]); y += heights[i]; });
  return canvasBlob(c);
}

const paidChoice = () => document.querySelector('input[name=paid]:checked').value;

async function enqueue(blob, mime) {
  const item = { id: crypto.randomUUID(), blob, mime, paid: paidChoice(), createdAt: new Date().toISOString(), state: 'venter', error: null };
  await qPut(item);
  queue = await qAll();
  render();
  send();
}

async function addFiles(files) {
  for (const f of files) {
    try {
      if (f.type === 'application/pdf') {
        if (f.size > 10 * 1024 * 1024) { toast(`${f.name} er større end 10 MB`); continue; }
        await enqueue(f, 'application/pdf');
      } else {
        await enqueue(await compress(f), 'image/jpeg');
      }
    } catch {
      toast('Billedet kunne ikke åbnes. Prøv igen.');
    }
  }
}

// ---------- Afsendelse ----------
async function send() {
  if (sending) return;
  sending = true;
  try {
    for (const item of (await qAll()).filter((q) => q.state !== 'fejl')) {
      let res;
      try {
        res = await fetch('/api/bilag', {
          method: 'POST',
          headers: { 'Content-Type': item.mime, 'X-Bilag-Id': item.id, 'X-Paid': item.paid },
          body: item.blob,
        });
      } catch {
        break; // intet net: prøv igen senere
      }
      if (res.status === 401) { location.replace('/#bilagside'); return; }
      const json = await res.json().catch(() => ({}));
      if (res.ok) {
        await qDel(item.id);
        if (json.duplicate) toast('Bilaget var allerede gemt');
        upsert(json);
      } else if (res.status >= 500 || res.status === 429) {
        await qPut({ ...item, error: json.error || `Fejl ${res.status}` });
        break;
      } else {
        await qPut({ ...item, state: 'fejl', error: json.error || `Fejl ${res.status}` });
      }
    }
  } finally {
    sending = false;
    queue = await qAll();
    render();
  }
}

function upsert(b) {
  server = [b, ...server.filter((x) => x.id !== b.id)];
}

async function load() {
  const res = await fetch('/api/bilag', { cache: 'no-store' }).catch(() => null);
  if (res?.status === 401) { location.replace('/#bilagside'); return; }
  if (res?.ok) server = (await res.json()).bilag;
  queue = await qAll();
  render();
}

// ---------- Visning ----------
const fmtAmount = (n, cur) => `${new Intl.NumberFormat('da-DK', { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(n)} ${cur === 'DKK' ? 'kr.' : cur}`;
const fmtDate = (iso) => (iso ? new Date(`${iso}T12:00:00`).toLocaleDateString('da-DK', { day: 'numeric', month: 'short', year: 'numeric' }) : '');
const when = (iso) => new Date(iso).toLocaleString('da-DK', { dateStyle: 'short', timeStyle: 'short' });

function statusLine(b) {
  if (b.status === 'bogfoert') return `Bogført${b.data.attachmentNumber ? ` som bilag ${b.data.attachmentNumber}` : ''}`;
  if (b.status === 'kladde') return `Kræver svar i appen: ${b.data.reason ?? ''}`;
  if (b.status === 'numina_kladde') return 'Afstemmes med banken i Numina';
  if (b.status === 'gemt') return b.data.waiting ? 'Venter på bankposten, bogføres derefter' : 'Bogføres snart';
  return '';
}

function serverRow(b) {
  const r = b.data.read ?? {};
  if (SAFE.includes(b.status)) {
    return `<li class="bilag ok"><span class="mark">✅</span><div>
      <div class="title">${esc(r.supplier)} · ${esc(fmtAmount(r.total, r.currency))}</div>
      <div class="meta">${esc(fmtDate(r.date))} · ${esc(r.description)}${b.paid === 'privat' ? ' · udlæg' : ''}</div>
      <div class="meta">Papiret må smides ud. ${esc(statusLine(b))}</div></div></li>`;
  }
  if (b.status === 'ulaeselig') {
    return `<li class="bilag bad"><span class="mark">❌</span><div>
      <div class="title">${esc(b.data.problem ?? 'Kunne ikke læses')}</div>
      <div class="meta">${esc(when(b.created_at))} · <strong>Gem papiret</strong> og tag et nyt billede.</div></div></li>`;
  }
  if (b.status === 'modtaget') {
    return `<li class="bilag wait"><span class="mark">🔎</span><div>
      <div class="title">Modtaget, tjekkes</div>
      <div class="meta">${esc(when(b.created_at))} · Gem papiret, til der står ✅.${b.data.error ? ` (${esc(b.data.error)})` : ''}</div></div></li>`;
  }
  return '';
}

function queueRow(q) {
  if (q.state === 'fejl') {
    return `<li class="bilag bad"><span class="mark">❌</span><div>
      <div class="title">Ikke sendt: ${esc(q.error)}</div>
      <div class="meta">${esc(when(q.createdAt))} · Gem papiret.</div>
      <div class="actions"><button class="small" data-retry="${esc(q.id)}">Prøv igen</button><button class="small danger" data-drop="${esc(q.id)}">Fjern</button></div></div></li>`;
  }
  return `<li class="bilag wait"><span class="mark">⏳</span><div>
    <div class="title">${navigator.onLine ? 'Sender…' : 'Venter på net'}</div>
    <div class="meta">${esc(when(q.createdAt))} · Gem papiret, til der står ✅.${q.error ? ` (${esc(q.error)})` : ''}</div></div></li>`;
}

function render() {
  const visible = server.filter((b) => b.status !== 'kasseret').slice(0, 40);
  const rows = [...queue.map(queueRow), ...visible.map(serverRow)].join('');
  $('#list').innerHTML = rows || '<li class="empty">Ingen bilag endnu.</li>';
  const p = $('#pending');
  p.hidden = !pages.length;
  p.innerHTML = pages.length ? `<div class="card"><strong>${pages.length} ${pages.length === 1 ? 'side' : 'sider'} taget.</strong>
    <p class="hint">Tag næste side med kameraknappen, eller send bilaget.</p>
    <div class="actions"><button class="primary" id="send-pages">Send bilaget</button><button id="drop-pages">Annullér</button></div></div>` : '';
}

// ---------- Hændelser ----------
async function onFiles(input) {
  const files = [...input.files];
  input.value = '';
  if (!files.length) return;
  if ($('#multi').checked && files.every((f) => f.type.startsWith('image/'))) {
    pages.push(...files);
    render();
    return;
  }
  await addFiles(files);
}
$('#camera').addEventListener('change', (e) => onFiles(e.target));
$('#files').addEventListener('change', (e) => onFiles(e.target));

document.addEventListener('click', async (e) => {
  const t = e.target;
  if (t.id === 'send-pages') {
    const list = pages;
    pages = [];
    render();
    try { await enqueue(await stitch(list), 'image/jpeg'); } catch { toast('Siderne kunne ikke sættes sammen. Prøv igen.'); }
    $('#multi').checked = false;
  } else if (t.id === 'drop-pages') {
    pages = [];
    render();
  } else if (t.dataset.retry) {
    const item = (await qAll()).find((q) => q.id === t.dataset.retry);
    if (item) await qPut({ ...item, state: 'venter', error: null });
    send();
  } else if (t.dataset.drop) {
    if (!confirm('Fjern bilaget fra køen? Det er ikke gemt i regnskabet.')) return;
    await qDel(t.dataset.drop);
    queue = await qAll();
    render();
  }
});

// Valget af betaling huskes på telefonen.
try {
  const saved = localStorage.getItem('yg_paid');
  if (saved) document.querySelector(`input[name=paid][value=${saved}]`).checked = true;
} catch { /* privat tilstand */ }
document.querySelectorAll('input[name=paid]').forEach((r) => r.addEventListener('change', () => {
  try { localStorage.setItem('yg_paid', paidChoice()); } catch { /* ignorér */ }
}));

window.addEventListener('online', () => { render(); send(); });
window.addEventListener('offline', render);
document.addEventListener('visibilitychange', () => { if (!document.hidden) { load(); send(); } });
// Bilag, der tjekkes, opdateres af sig selv; køen prøves igen hvert halve minut.
setInterval(() => {
  if (document.hidden) return;
  if (queue.length) send();
  if (server.some((b) => b.status === 'modtaget')) load();
}, 30000);

if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
if (navigator.storage?.persist) navigator.storage.persist().catch(() => {});
load().then(send);
