const $ = (sel, el = document) => el.querySelector(sel);
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const kr = (n) => new Intl.NumberFormat('da-DK', { style: 'currency', currency: 'DKK', maximumFractionDigits: 0 }).format(n || 0);

const STATUS = {
  forespoergsel: 'Forespørgsel',
  bekraeftet: 'Bekræftet',
  gennemfoert: 'Gennemført',
  faktureret: 'Faktureret',
  betalt: 'Betalt',
  aflyst: 'Aflyst',
};
const EARNED = ['gennemfoert', 'faktureret', 'betalt'];

let S = null;            // tilstand fra serveren
let view = 'overblik';
let filter = { q: '', status: 'aktive' };
let ecoOptions = null;

const main = $('#main');
const dialog = $('#dialog');

// Dato i lokal tid (ikke UTC), så "i dag" passer omkring midnat.
function today() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
function fmtDate(iso, locale = 'da-DK') {
  return new Date(`${iso}T12:00:00`).toLocaleDateString(locale, { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' });
}
const timeSpan = (t) => (t.start ? `${t.start}${t.end ? `–${t.end}` : ''}` : '');
const customer = (id) => S.customers.find((c) => c.id === id);
const byDate = (a, b) => (a.date + a.start).localeCompare(b.date + b.start);

function toast(msg) {
  const el = $('#toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => el.classList.remove('show'), 3500);
}

async function api(method, path, body) {
  const res = await fetch(`/api/${path}`, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  if (res.status === 401 && path !== 'login') {
    S = null;
    render();
    throw new Error('Log ind igen');
  }
  if (!res.ok) throw new Error(json.error || `Fejl ${res.status}`);
  return json;
}

async function reload() {
  S = await api('GET', 'state');
  render();
}

// Kører en handling og viser fejl som besked i stedet for at fejle stille.
async function run(fn, okMsg) {
  try {
    await fn();
    if (okMsg) toast(okMsg);
  } catch (err) {
    toast(err.message);
  }
}

// ---------- Visninger ----------

function render() {
  const loggedIn = Boolean(S);
  $('#nav').hidden = !loggedIn;
  $('#new-tour').hidden = !loggedIn;
  if (!loggedIn) return renderLogin();
  $('#brand').textContent = S.settings.businessName;
  document.title = S.settings.businessName;
  for (const b of document.querySelectorAll('#nav button')) b.classList.toggle('active', b.dataset.view === view);
  ({ overblik: renderOverview, ture: renderTours, faktura: renderInvoicing, kunder: renderCustomers, indstillinger: renderSettings })[view]();
}

function renderLogin() {
  main.innerHTML = `
    <form class="card login" data-form="login">
      <h2>Log ind</h2>
      <label>Adgangskode <input type="password" name="password" autocomplete="current-password" required autofocus></label>
      <div class="actions"><button class="primary">Log ind</button></div>
    </form>`;
}

function tourRow(t, { action = '' } = {}) {
  const c = customer(t.customerId);
  return `
    <li class="row clickable" data-action="edit-tour" data-id="${esc(t.id)}">
      <div>
        <div class="title">${esc(t.title)}</div>
        <div class="meta">${esc(fmtDate(t.date))}${t.start ? ` · ${esc(timeSpan(t))}` : ''} · ${esc(c?.name ?? 'Ukendt kunde')}${t.pax ? ` · ${esc(t.pax)} pers.` : ''}</div>
        ${t.meetingPoint ? `<div class="meta">${esc(t.meetingPoint)}</div>` : ''}
      </div>
      <div class="right">
        <span class="amount">${esc(kr(t.price))}</span>
        <span class="badge s-${esc(t.status)}">${esc(STATUS[t.status])}</span>
        ${action}
      </div>
    </li>`;
}

function quickAction(t) {
  if (t.status === 'forespoergsel') return `<button class="small" data-action="set-status" data-id="${esc(t.id)}" data-status="bekraeftet">Bekræft</button>`;
  if (t.status === 'bekraeftet' && t.date < today()) return `<button class="small" data-action="set-status" data-id="${esc(t.id)}" data-status="gennemfoert">Gennemført</button>`;
  return '';
}

function renderOverview() {
  const now = today();
  const year = now.slice(0, 4);
  const sum = (list) => list.reduce((a, t) => a + t.price, 0);
  const earned = S.tours.filter((t) => t.date.startsWith(year) && EARNED.includes(t.status));
  const booked = S.tours.filter((t) => t.status === 'bekraeftet' && t.date >= now);
  const ready = invoiceable();
  const outstanding = S.tours.filter((t) => t.status === 'faktureret');
  const upcoming = S.tours.filter((t) => t.date >= now && ['forespoergsel', 'bekraeftet'].includes(t.status)).sort(byDate).slice(0, 8);
  const stat = (label, list, one, many) => `<div class="stat"><div class="label">${label}</div><div class="value">${esc(kr(sum(list)))}</div><div class="sub">${list.length} ${list.length === 1 ? one : many}</div></div>`;

  main.innerHTML = `
    <div class="stats">
      ${stat(`Omsætning ${esc(year)}`, earned, 'tur gennemført', 'ture gennemført')}
      ${stat('Booket fremad', booked, 'bekræftet tur', 'bekræftede ture')}
      ${stat('Klar til faktura', ready, 'tur', 'ture')}
      ${stat('Udestående', outstanding, 'faktureret tur', 'fakturerede ture')}
    </div>
    <h2>Kommende ture</h2>
    <div class="card">
      ${upcoming.length ? `<ul class="list">${upcoming.map((t) => tourRow(t, { action: quickAction(t) })).join('')}</ul>`
        : '<div class="empty">Ingen kommende ture. Tryk på “+ Ny tur” for at oprette den første.</div>'}
    </div>`;
}

function renderTours() {
  const q = filter.q.toLowerCase();
  const list = S.tours.filter((t) => {
    if (filter.status === 'aktive' && ['aflyst', 'betalt'].includes(t.status)) return false;
    if (filter.status !== 'aktive' && filter.status !== 'alle' && t.status !== filter.status) return false;
    if (!q) return true;
    const c = customer(t.customerId);
    return [t.title, t.meetingPoint, t.reference, t.notes, c?.name].some((v) => (v ?? '').toLowerCase().includes(q));
  });
  const now = today();
  const upcoming = list.filter((t) => t.date >= now).sort(byDate);
  const past = list.filter((t) => t.date < now).sort(byDate).reverse();
  const section = (title, tours) => (tours.length ? `<h2>${title}</h2><div class="card"><ul class="list">${tours.map((t) => tourRow(t, { action: quickAction(t) })).join('')}</ul></div>` : '');

  main.innerHTML = `
    <div class="filters">
      <input type="search" id="q" placeholder="Søg i ture og kunder" value="${esc(filter.q)}" aria-label="Søg">
      <select id="status-filter" aria-label="Status">
        <option value="aktive">Aktive</option>
        <option value="alle">Alle</option>
        ${Object.entries(STATUS).map(([k, v]) => `<option value="${k}">${v}</option>`).join('')}
      </select>
    </div>
    ${section('Kommende', upcoming)}${section('Tidligere', past)}
    ${list.length ? '' : '<div class="empty">Ingen ture matcher.</div>'}`;
  $('#status-filter').value = filter.status;
}

// Ture der kan faktureres: gennemførte, samt bekræftede hvor datoen er passeret.
function invoiceable() {
  const now = today();
  return S.tours.filter((t) => t.status === 'gennemfoert' || (t.status === 'bekraeftet' && t.date < now));
}

function renderInvoicing() {
  const groups = new Map();
  for (const t of invoiceable().sort(byDate)) {
    if (!groups.has(t.customerId)) groups.set(t.customerId, []);
    groups.get(t.customerId).push(t);
  }
  const outstanding = S.tours.filter((t) => t.status === 'faktureret').sort(byDate);

  const groupHtml = [...groups].map(([cid, tours]) => {
    const c = customer(cid);
    const canDraft = S.economicConfigured && c?.economicCustomerNumber;
    return `
      <form class="card" data-form="invoice">
        <strong>${esc(c?.name ?? 'Ukendt kunde')}</strong>
        <ul class="list">
          ${tours.map((t) => `
            <li class="row">
              <label class="check" style="margin:0">
                <input type="checkbox" name="tour" value="${esc(t.id)}" checked>
                <span><span class="title" style="color:var(--ink);font-size:1rem">${esc(t.title)}</span><br>
                <span class="meta">${esc(fmtDate(t.date))}${t.reference ? ` · Ref. ${esc(t.reference)}` : ''}</span></span>
              </label>
              <span class="amount">${esc(kr(t.price))}</span>
            </li>`).join('')}
        </ul>
        ${S.economicConfigured && !canDraft ? '<div class="warn">Kunden mangler e-conomic kundenummer (sættes under Kunder).</div>' : ''}
        <div class="actions">
          ${canDraft ? '<button class="primary" name="mode" value="draft">Opret fakturakladde i e-conomic</button>' : ''}
          <button name="mode" value="manual">Markér som faktureret</button>
        </div>
      </form>`;
  }).join('');

  main.innerHTML = `
    <h2>Klar til faktura</h2>
    ${groupHtml || '<div class="empty">Ingen ture venter på faktura.</div>'}
    ${S.economicConfigured ? '' : '<p class="hint">e-conomic er ikke tilsluttet endnu, så ture kan kun markeres som faktureret manuelt.</p>'}
    <h2>Faktureret, afventer betaling</h2>
    <div class="card">
      ${outstanding.length ? `<ul class="list">${outstanding.map((t) => tourRow(t, {
        action: `<button class="small" data-action="set-status" data-id="${esc(t.id)}" data-status="betalt">Betalt</button>`,
      })).join('')}</ul>` : '<div class="empty">Intet udestående.</div>'}
    </div>`;
}

function renderCustomers() {
  const list = [...S.customers].sort((a, b) => a.name.localeCompare(b.name, 'da'));
  main.innerHTML = `
    <div class="actions"><button data-action="new-customer">+ Ny kunde</button>
      ${S.economicConfigured ? '<button data-action="import-customers">Hent kunder fra e-conomic</button>' : ''}</div>
    <div class="card">
      ${list.length ? `<ul class="list">${list.map((c) => {
        const n = S.tours.filter((t) => t.customerId === c.id).length;
        return `<li class="row clickable" data-action="edit-customer" data-id="${esc(c.id)}">
          <div><div class="title">${esc(c.name)}</div>
          <div class="meta">${esc([c.contact, c.email, c.city, c.country].filter(Boolean).join(' · '))}</div></div>
          <div class="right"><span class="meta">${n} ${n === 1 ? 'tur' : 'ture'}</span></div></li>`;
      }).join('')}</ul>` : '<div class="empty">Ingen kunder endnu.</div>'}
    </div>`;
}

function renderSettings() {
  const s = S.settings;
  const icsUrl = `${location.origin}/cal/${S.icsToken}.ics`;
  const opt = (items, selected) => `<option value="">Vælg…</option>${items.map((i) => `<option value="${esc(i.number)}" ${String(i.number) === String(selected ?? '') ? 'selected' : ''}>${esc(i.number)} – ${esc(i.name)}</option>`).join('')}`;
  const eco = !S.economicConfigured
    ? '<p class="hint">e-conomic er ikke tilsluttet. Sæt de to tokens som miljøvariabler på serveren (se README), så kan fakturakladder oprettes herfra.</p>'
    : !ecoOptions ? '<p class="hint">Henter valgmuligheder fra e-conomic…</p>'
    : `<p class="hint">Bruges når der oprettes fakturakladder. Kundens egne betalingsbetingelser og momszone i e-conomic har forrang.</p>
       <label>Vare (fakturalinjens vare) <select name="productNumber">${opt(ecoOptions.products, s.economic.productNumber)}</select></label>
       <label>Fakturalayout <select name="layoutNumber">${opt(ecoOptions.layouts, s.economic.layoutNumber)}</select></label>
       <div class="grid2">
         <label>Betalingsbetingelse (reserve) <select name="paymentTermsNumber">${opt(ecoOptions.paymentTerms, s.economic.paymentTermsNumber)}</select></label>
         <label>Momszone (reserve) <select name="vatZoneNumber">${opt(ecoOptions.vatZones, s.economic.vatZoneNumber)}</select></label>
       </div>`;

  main.innerHTML = `
    <form data-form="settings">
      <h2>Virksomhed</h2>
      <div class="card">
        <label>Navn <input name="businessName" value="${esc(s.businessName)}" required></label>
        <label>Afsender på bekræftelser <input name="senderName" value="${esc(s.senderName)}" placeholder="Fornavn Efternavn"></label>
        <div class="grid2">
          <label>Telefon <input name="phone" value="${esc(s.phone)}"></label>
          <label>E-mail <input name="email" type="email" value="${esc(s.email)}"></label>
        </div>
      </div>
      <h2>e-conomic</h2>
      <div class="card">${eco}</div>
      <div class="actions"><button class="primary">Gem opsætning</button></div>
    </form>
    <h2>Kalender</h2>
    <div class="card">
      <p class="hint">Abonnér på denne adresse i Outlook, Google eller Apple Kalender, så vises alle ture automatisk. Adressen er hemmelig: alle med linket kan se turene.</p>
      <div class="urlbox"><input readonly value="${esc(icsUrl)}" id="ics-url" aria-label="Kalenderadresse"><button data-action="copy-ics">Kopiér</button></div>
      <div class="actions"><button class="small danger" data-action="rotate-ics">Lav ny adresse</button></div>
    </div>
    <div class="actions"><button data-action="logout">Log ud</button></div>`;

  if (S.economicConfigured && !ecoOptions) {
    run(async () => {
      ecoOptions = await api('GET', 'economic/options');
      if (view === 'indstillinger') renderSettings();
    });
  }
}

// ---------- Dialoger ----------

function openDialog(html) {
  dialog.innerHTML = html;
  if (!dialog.open) dialog.showModal();
}

function tourDialog(t) {
  const isNew = !t.id;
  if (!S.customers.length) {
    toast('Opret en kunde først');
    return customerDialog({});
  }
  const customers = [...S.customers].sort((a, b) => a.name.localeCompare(b.name, 'da'));
  openDialog(`
    <form data-form="tour" data-id="${esc(t.id ?? '')}">
      <h2>${isNew ? 'Ny tur' : 'Redigér tur'}</h2>
      <label>Kunde <select name="customerId" required>
        <option value="">Vælg kunde…</option>
        ${customers.map((c) => `<option value="${esc(c.id)}" ${c.id === t.customerId ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}
      </select></label>
      <label>Titel <input name="title" value="${esc(t.title)}" placeholder="Byvandring København" required></label>
      <div class="grid3">
        <label>Dato <input type="date" name="date" value="${esc(t.date ?? '')}" required></label>
        <label>Start <input type="time" name="start" value="${esc(t.start)}"></label>
        <label>Slut <input type="time" name="end" value="${esc(t.end)}"></label>
      </div>
      <label>Mødested <input name="meetingPoint" value="${esc(t.meetingPoint)}"></label>
      <div class="grid3">
        <label>Deltagere <input type="number" name="pax" min="0" inputmode="numeric" value="${esc(t.pax)}"></label>
        <label>Sprog <input name="language" value="${esc(t.language)}" placeholder="Tysk" list="langs"></label>
        <datalist id="langs">${Object.keys(LANG_NAMES).map((l) => `<option value="${l[0].toUpperCase()}${l.slice(1)}">`).join('')}</datalist>
        <label>Pris (kr.) <input type="number" name="price" min="0" step="0.01" inputmode="decimal" value="${esc(t.price ?? '')}"></label>
      </div>
      <div class="grid2">
        <label>Kundens reference <input name="reference" value="${esc(t.reference)}" placeholder="Bookingnr."></label>
        <label>Status <select name="status">
          ${Object.entries(STATUS).map(([k, v]) => `<option value="${k}" ${k === (t.status ?? 'forespoergsel') ? 'selected' : ''}>${v}</option>`).join('')}
        </select></label>
      </div>
      <label>Noter <textarea name="notes">${esc(t.notes)}</textarea></label>
      ${t.invoiceRef ? `<p class="hint">Faktura: ${esc(t.invoiceRef)}</p>` : ''}
      <div class="actions">
        <button class="primary">Gem</button>
        ${isNew ? '' : `<button type="button" data-action="confirmation" data-id="${esc(t.id)}">Bekræftelse</button>`}
        <button type="button" data-action="close">Annullér</button>
        <span class="spacer"></span>
        ${isNew ? '' : `<button type="button" class="danger" data-action="delete-tour" data-id="${esc(t.id)}">Slet</button>`}
      </div>
    </form>`);
}

function customerDialog(c) {
  const isNew = !c.id;
  openDialog(`
    <form data-form="customer" data-id="${esc(c.id ?? '')}">
      <h2>${isNew ? 'Ny kunde' : 'Redigér kunde'}</h2>
      <label>Navn <input name="name" value="${esc(c.name)}" required></label>
      <div class="grid2">
        <label>Kontaktperson <input name="contact" value="${esc(c.contact)}"></label>
        <label>Sprog til bekræftelser <select name="language">
          ${[['da', 'Dansk'], ['en', 'Engelsk'], ['de', 'Tysk']].map(([k, v]) => `<option value="${k}" ${k === (c.language ?? 'da') ? 'selected' : ''}>${v}</option>`).join('')}
        </select></label>
        <label>E-mail <input type="email" name="email" value="${esc(c.email)}"></label>
        <label>Telefon <input name="phone" value="${esc(c.phone)}"></label>
      </div>
      <label>Adresse <input name="address" value="${esc(c.address)}"></label>
      <div class="grid3">
        <label>Postnr. <input name="zip" value="${esc(c.zip)}"></label>
        <label>By <input name="city" value="${esc(c.city)}"></label>
        <label>Land <input name="country" value="${esc(c.country)}"></label>
      </div>
      <div class="grid2">
        <label>CVR / USt-IdNr. <input name="cvr" value="${esc(c.cvr)}"></label>
        <label>e-conomic kundenr. <input type="number" name="economicCustomerNumber" min="1" inputmode="numeric" value="${esc(c.economicCustomerNumber)}"></label>
      </div>
      <label>Noter <textarea name="notes">${esc(c.notes)}</textarea></label>
      <div class="actions">
        <button class="primary">Gem</button>
        <button type="button" data-action="close">Annullér</button>
        <span class="spacer"></span>
        ${isNew ? '' : `<button type="button" class="danger" data-action="delete-customer" data-id="${esc(c.id)}">Slet</button>`}
      </div>
    </form>`);
}

const MAIL = {
  da: {
    locale: 'da-DK', subject: 'Bekræftelse', hello: (n) => `Kære ${n}`, hi: 'Hej',
    intro: 'Hermed bekræftelse på følgende guidede tur:',
    labels: { tour: 'Tur', date: 'Dato', time: 'Tid', meet: 'Mødested', pax: 'Deltagere', lang: 'Sprog', price: 'Pris', ref: 'Jeres reference' },
    pax: 'personer', outro: 'Faktura fremsendes efter turen. Skriv endelig, hvis der er ændringer.', bye: 'Venlig hilsen',
  },
  en: {
    locale: 'en-GB', subject: 'Confirmation', hello: (n) => `Dear ${n}`, hi: 'Hello',
    intro: 'I am pleased to confirm the following guided tour:',
    labels: { tour: 'Tour', date: 'Date', time: 'Time', meet: 'Meeting point', pax: 'Participants', lang: 'Language', price: 'Price', ref: 'Your reference' },
    pax: 'persons', outro: 'The invoice will be sent after the tour. Please let me know if anything changes.', bye: 'Kind regards',
  },
  de: {
    locale: 'de-DE', subject: 'Bestätigung', hello: (n) => `Guten Tag ${n}`, hi: 'Guten Tag',
    intro: 'hiermit bestätige ich die folgende Führung:',
    labels: { tour: 'Führung', date: 'Datum', time: 'Uhrzeit', meet: 'Treffpunkt', pax: 'Teilnehmer', lang: 'Sprache', price: 'Preis', ref: 'Ihre Referenz' },
    pax: 'Personen', outro: 'Die Rechnung erhalten Sie nach der Führung. Bitte geben Sie mir Bescheid, falls sich etwas ändert.', bye: 'Mit freundlichen Grüßen',
  },
};

// Sprognavne skrives på dansk i turen og oversættes i bekræftelsen.
const LANG_NAMES = {
  dansk: { en: 'Danish', de: 'Dänisch' }, engelsk: { en: 'English', de: 'Englisch' }, tysk: { en: 'German', de: 'Deutsch' },
  svensk: { en: 'Swedish', de: 'Schwedisch' }, norsk: { en: 'Norwegian', de: 'Norwegisch' }, fransk: { en: 'French', de: 'Französisch' },
  spansk: { en: 'Spanish', de: 'Spanisch' }, italiensk: { en: 'Italian', de: 'Italienisch' },
};
const langName = (name, to) => LANG_NAMES[String(name ?? '').trim().toLowerCase()]?.[to] ?? name;

function confirmationText(t) {
  const c = customer(t.customerId);
  const m = MAIL[c?.language] ?? MAIL.da;
  const s = S.settings;
  const L = m.labels;
  const rows = [
    [L.tour, t.title],
    [L.date, fmtDate(t.date, m.locale)],
    [L.time, timeSpan(t)],
    [L.meet, t.meetingPoint],
    [L.pax, t.pax ? `${t.pax} ${m.pax}` : ''],
    [L.lang, langName(t.language, c?.language)],
    [L.price, t.price ? `DKK ${new Intl.NumberFormat(m.locale, { minimumFractionDigits: 2 }).format(t.price)}` : ''],
    [L.ref, t.reference],
  ].filter(([, v]) => v).map(([k, v]) => `${k}: ${v}`);
  const body = [
    `${c?.contact ? m.hello(c.contact) : m.hi},`, '', m.intro, '', ...rows, '', m.outro, '',
    ...[m.bye, s.senderName, s.businessName, s.phone].filter(Boolean),
  ].join('\n');
  return { to: c?.email ?? '', subject: `${m.subject}: ${t.title}, ${fmtDate(t.date, m.locale)}`, body };
}

function confirmationDialog(t) {
  const mail = confirmationText(t);
  const href = `mailto:${encodeURIComponent(mail.to)}?subject=${encodeURIComponent(mail.subject)}&body=${encodeURIComponent(mail.body)}`;
  openDialog(`
    <h2>Bekræftelse</h2>
    <div class="hint">Til: ${esc(mail.to || '(kunden har ingen e-mail)')}<br>Emne: ${esc(mail.subject)}</div>
    <pre class="mail" id="mail-body">${esc(mail.body)}</pre>
    <div class="actions">
      <a class="btn" href="${esc(href)}">Åbn i mailprogram</a>
      <button type="button" data-action="copy-mail">Kopiér tekst</button>
      <button type="button" data-action="close">Luk</button>
    </div>
    ${t.status === 'forespoergsel' ? '<p class="hint">Turen står stadig som forespørgsel. Husk at sætte den til Bekræftet, når mailen er sendt.</p>' : ''}`);
}

// ---------- Hændelser ----------

const formData = (form) => Object.fromEntries(new FormData(form));

document.addEventListener('submit', (e) => {
  e.preventDefault();
  const form = e.target;
  const kind = form.dataset.form;
  const id = form.dataset.id;

  if (kind === 'login') {
    return run(async () => {
      await api('POST', 'login', formData(form));
      await reload();
    });
  }
  if (kind === 'tour' || kind === 'customer') {
    const path = kind === 'tour' ? 'tours' : 'customers';
    return run(async () => {
      await api(id ? 'PUT' : 'POST', id ? `${path}/${id}` : path, formData(form));
      dialog.close();
      await reload();
    }, 'Gemt');
  }
  if (kind === 'invoice') {
    const tourIds = [...form.querySelectorAll('input[name=tour]:checked')].map((i) => i.value);
    const manual = e.submitter?.value !== 'draft';
    if (!tourIds.length) return toast('Vælg mindst én tur');
    if (manual && !confirm('Markér de valgte ture som faktureret uden at oprette en kladde i e-conomic?')) return undefined;
    e.submitter.disabled = true;
    return run(async () => {
      try {
        const { invoiceRef } = await api('POST', 'invoices', { tourIds, manual });
        toast(invoiceRef ? `${invoiceRef} oprettet i e-conomic` : 'Markeret som faktureret');
      } finally {
        await reload();
      }
    });
  }
  if (kind === 'settings') {
    const d = formData(form);
    const economic = ecoOptions
      ? { productNumber: d.productNumber, layoutNumber: d.layoutNumber, paymentTermsNumber: d.paymentTermsNumber, vatZoneNumber: d.vatZoneNumber }
      : S.settings.economic;
    return run(async () => {
      await api('PUT', 'settings', { ...d, economic });
      await reload();
    }, 'Opsætning gemt');
  }
  return undefined;
});

document.addEventListener('click', (e) => {
  const nav = e.target.closest('#nav button');
  if (nav) {
    view = nav.dataset.view;
    return render();
  }
  const el = e.target.closest('[data-action]');
  if (!el) return undefined;
  const { action, id } = el.dataset;
  // Knapper inde i en klikbar række må ikke også åbne rækken.
  if (el !== e.target.closest('button, a, .row')) return undefined;

  switch (action) {
    case 'new-tour': return tourDialog({ date: today(), status: 'forespoergsel' });
    case 'edit-tour': return tourDialog(S.tours.find((t) => t.id === id));
    case 'new-customer': return customerDialog({});
    case 'edit-customer': return customerDialog(customer(id));
    case 'close': return dialog.close();
    case 'confirmation': return confirmationDialog(S.tours.find((t) => t.id === id));
    case 'set-status':
      return run(async () => {
        await api('PUT', `tours/${id}`, { status: el.dataset.status });
        await reload();
      }, STATUS[el.dataset.status]);
    case 'delete-tour':
    case 'delete-customer': {
      const tour = action === 'delete-tour';
      if (!confirm(tour ? 'Slet turen? Det kan ikke fortrydes.' : 'Slet kunden? Det kan ikke fortrydes.')) return undefined;
      return run(async () => {
        await api('DELETE', `${tour ? 'tours' : 'customers'}/${id}`);
        dialog.close();
        await reload();
      }, 'Slettet');
    }
    case 'import-customers':
      return run(async () => {
        const { added } = await api('POST', 'economic/import-customers');
        await reload();
        toast(added ? `${added} kunder hentet` : 'Ingen nye kunder i e-conomic');
      });
    case 'copy-mail': return run(() => navigator.clipboard.writeText($('#mail-body').textContent), 'Kopieret');
    case 'copy-ics': return run(() => navigator.clipboard.writeText($('#ics-url').value), 'Kopieret');
    case 'rotate-ics':
      if (!confirm('Lav en ny kalenderadresse? Den gamle holder op med at virke, og kalenderen skal abonneres igen.')) return undefined;
      return run(async () => {
        await api('POST', 'ics-token');
        await reload();
      }, 'Ny adresse lavet');
    case 'logout':
      return run(async () => {
        await api('POST', 'logout');
        S = null;
        render();
      });
    default: return undefined;
  }
});

document.addEventListener('input', (e) => {
  if (e.target.id !== 'q') return;
  filter.q = e.target.value;
  const pos = e.target.selectionStart;
  renderTours();
  const q = $('#q');
  q.focus();
  q.setSelectionRange(pos, pos);
});
document.addEventListener('change', (e) => {
  if (e.target.id !== 'status-filter') return;
  filter.status = e.target.value;
  renderTours();
});

reload().catch(() => render());
