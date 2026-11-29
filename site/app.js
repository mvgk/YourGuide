const $ = (sel, el = document) => el.querySelector(sel);
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const money = (n, cur = 'DKK') => new Intl.NumberFormat('da-DK', { style: 'currency', currency: cur || 'DKK', maximumFractionDigits: 0 }).format(n || 0);
const tourCurrency = (t) => customer(t.customerId)?.currency || 'DKK';
// Summer pr. valuta, fx "12.400 kr. + 1.800 €".
const tourTotal = (t) => t.price + (t.extras ?? []).reduce((a, x) => a + x.price, 0);
function sums(tours) {
  const by = new Map();
  for (const t of tours) by.set(tourCurrency(t), (by.get(tourCurrency(t)) ?? 0) + tourTotal(t));
  if (!by.size) return money(0);
  return [...by].sort(([a], [b]) => (a === 'DKK' ? -1 : b === 'DKK' ? 1 : a.localeCompare(b))).map(([c, v]) => money(v, c)).join(' + ');
}
const fmtTime = (iso) => (iso ? new Date(iso).toLocaleString('da-DK', { dateStyle: 'short', timeStyle: 'short' }) : 'aldrig');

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
let numinaOptions = null;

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
  if (res.status === 401 && !['login', 'auth/google'].includes(path)) {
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
  ({ overblik: renderOverview, ture: renderTours, faktura: renderInvoicing, kunder: renderCustomers, bilag: renderBilag, indstillinger: renderSettings })[view]();
}

let loginEmail = '';
let authConfig = null;
const googleButton = () => (authConfig?.googleClientId ? `
      <button type="button" class="google" data-action="google-login">Log ind med Google</button>
      <div class="or"><span>eller få en kode på mail</span></div>` : '');

function renderLogin() {
  if (!authConfig) {
    fetch('/api/auth/config').then((r) => r.json()).then((c) => { authConfig = c; if (!S) renderLogin(); }).catch(() => { authConfig = {}; });
  }
  main.innerHTML = loginEmail ? `
    <form class="card login" data-form="login-code">
      <h2>Tjek din mail</h2>
      <p class="hint">Vi har sendt en kode til ${esc(loginEmail)}. Den gælder i 10 minutter.</p>
      <label>Kode <input name="code" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6}" maxlength="6" required autofocus></label>
      <div class="actions"><button class="primary">Log ind</button><button type="button" data-action="login-back">Anden mail</button></div>
    </form>` : `
    <form class="card login" data-form="login">
      <h2>Log ind</h2>
      ${googleButton()}
      <label>Din mail <input type="email" name="email" autocomplete="email" placeholder="navn@yourguide.dk" required autofocus></label>
      <div class="actions"><button class="primary">Send kode</button></div>
    </form>`;
}

const gmailThread = (threadId) => `https://mail.google.com/mail/u/${encodeURIComponent(S.mailbox ?? '')}/#all/${encodeURIComponent(threadId)}`;

function tourRow(t, { action = '' } = {}) {
  const c = customer(t.customerId);
  return `
    <li class="row clickable" data-action="edit-tour" data-id="${esc(t.id)}">
      <div>
        <div class="title">${esc(t.title)}${t.source?.type === 'mail' ? ' <span class="badge src">fra mail</span>' : ''}</div>
        <div class="meta">${esc(fmtDate(t.date))}${t.start ? ` · ${esc(timeSpan(t))}` : ''} · ${esc(c?.name ?? 'Ukendt kunde')}${t.pax ? ` · ${esc(t.pax)} pers.` : ''}</div>
        ${t.meetingPoint ? `<div class="meta">${esc(t.meetingPoint)}</div>` : ''}
      </div>
      <div class="right">
        <span class="amount">${esc(money(tourTotal(t), tourCurrency(t)))}</span>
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
  const earned = S.tours.filter((t) => t.date.startsWith(year) && EARNED.includes(t.status));
  const booked = S.tours.filter((t) => t.status === 'bekraeftet' && t.date >= now);
  const ready = invoiceable();
  const outstanding = S.tours.filter((t) => t.status === 'faktureret');
  const upcoming = S.tours.filter((t) => t.date >= now && ['forespoergsel', 'bekraeftet'].includes(t.status)).sort(byDate).slice(0, 8);
  const stat = (label, list, one, many) => `<div class="stat"><div class="label">${label}</div><div class="value">${esc(sums(list))}</div><div class="sub">${list.length} ${list.length === 1 ? one : many}</div></div>`;

  main.innerHTML = `
    <div class="stats">
      ${stat(`Omsætning ${esc(year)}`, earned, 'tur gennemført', 'ture gennemført')}
      ${stat('Booket fremad', booked, 'bekræftet tur', 'bekræftede ture')}
      ${stat('Klar til faktura', ready, 'tur', 'ture')}
      ${stat('Udestående', outstanding, 'faktureret tur', 'fakturerede ture')}
    </div>
    ${bilagNotice()}
    ${mailsSection()}
    <h2>Kommende ture</h2>
    <div class="card">
      ${upcoming.length ? `<ul class="list">${upcoming.map((t) => tourRow(t, { action: quickAction(t) })).join('')}</ul>`
        : '<div class="empty">Ingen kommende ture. Tryk på “+ Ny tur” for at oprette den første.</div>'}
    </div>`;
}

function mailsSection() {
  if (!S.googleConfigured) return '';
  const info = S.sync.inboxInfo;
  const status = `Indbakken tjekkes hvert kvarter${S.aiConfigured ? ', og forespørgsler oprettes som ture' : ''}. Sidst ${esc(fmtTime(S.sync.lastInboxScan))}${info?.bookings ? ` · ${info.bookings} nye forespørgsler` : ''}.`;
  const rows = S.mails.map((m) => `
    <li class="row">
      <div>
        <div class="title">${esc(m.subject || '(intet emne)')}</div>
        <div class="meta">${esc(m.from_name || m.from_addr)}${m.received ? ` · ${esc(fmtTime(m.received))}` : ''}${m.note ? ` · ${esc(m.note)}` : ''}</div>
        ${m.snippet ? `<div class="meta">${esc(m.snippet)}</div>` : ''}
      </div>
      <div class="right">
        <button class="small" data-action="mail-tour" data-id="${esc(m.id)}">Opret tur</button>
        <a class="small btn" href="${esc(gmailThread(m.thread_id))}" target="_blank" rel="noopener">Åbn mail</a>
        <button class="small" data-action="mail-ignore" data-id="${esc(m.id)}">Ignorér</button>
      </div>
    </li>`).join('');
  return `
    ${S.mails.length ? `<h2>Mails at se på</h2><div class="card"><ul class="list">${rows}</ul></div>` : ''}
    <div class="actions" style="align-items:center"><button class="small" data-action="inbox">Tjek indbakke nu</button><span class="hint">${status}</span></div>
    ${S.sync.calendarError ? `<p class="warn">Kalender: ${esc(S.sync.calendarError)}</p>` : ''}`;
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
    const mode = S.settings.numina.mode;
    const label = { send: 'Bogfør og send faktura', book: 'Bogfør faktura', draft: 'Opret kladde i Numina' }[mode];
    const channel = mode !== 'send' ? '' : c?.ean ? `Sendes som e-faktura til EAN ${c.ean}.`
      : c?.email ? `Sendes på mail til ${c.email}.` : '';
    const blocked = mode === 'send' && !c?.ean && !c?.email;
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
              <span class="amount">${esc(money(tourTotal(t), c?.currency))}</span>
            </li>`).join('')}
        </ul>
        ${S.numinaConfigured && channel ? `<div class="hint">${esc(channel)}</div>` : ''}
        ${S.numinaConfigured && blocked ? '<div class="warn">Kunden mangler e-mail eller EAN-nummer (sættes under Kunder).</div>' : ''}
        <div class="actions">
          ${S.numinaConfigured ? `<button class="primary" name="mode" value="numina" data-label="${esc(label)}" ${blocked ? 'disabled' : ''}>${esc(label)}</button>` : ''}
          <button name="mode" value="manual">Markér som faktureret</button>
        </div>
      </form>`;
  }).join('');

  main.innerHTML = `
    <h2>Klar til faktura</h2>
    ${groupHtml || '<div class="empty">Ingen ture venter på faktura.</div>'}
    ${S.numinaConfigured ? '' : '<p class="hint">Numina er ikke tilsluttet endnu, så ture kan kun markeres som faktureret manuelt.</p>'}
    <h2>Faktureret, afventer betaling</h2>
    ${S.numinaConfigured ? `<div class="actions" style="margin-top:0;align-items:center"><button class="small" data-action="sync">Opdater betalinger</button>
      <span class="hint">Sidst tjekket ${esc(fmtTime(S.sync.lastPaymentSync))}. Numina matcher indbetalinger fra banken.</span></div>` : ''}
    ${S.sync.lastError ? `<p class="warn">Seneste fejl fra Numina: ${esc(S.sync.lastError)}</p>` : ''}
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
      ${S.numinaConfigured ? '<button data-action="import-customers">Hent kunder fra Numina</button>' : ''}</div>
    <div class="card">
      ${list.length ? `<ul class="list">${list.map((c) => {
        const n = S.tours.filter((t) => t.customerId === c.id).length;
        return `<li class="row clickable" data-action="edit-customer" data-id="${esc(c.id)}">
          <div><div class="title">${esc(c.name)}</div>
          <div class="meta">${esc([c.contact, c.email, c.city, c.country, c.currency !== 'DKK' ? c.currency : ''].filter(Boolean).join(' · '))}</div></div>
          <div class="right"><span class="meta">${n} ${n === 1 ? 'tur' : 'ture'}</span></div></li>`;
      }).join('')}</ul>` : '<div class="empty">Ingen kunder endnu.</div>'}
    </div>`;
}

function renderSettings() {
  const s = S.settings;
  const icsUrl = `${location.origin}/cal/${S.icsToken}.ics`;
  const opt = (items, selected, first = 'Vælg…') => `<option value="">${esc(first)}</option>${items.map((i) => `<option value="${esc(i.number)}" ${String(i.number) === String(selected ?? '') ? 'selected' : ''}>${esc(i.number)} – ${esc(i.name)}</option>`).join('')}`;
  const modes = [['send', 'Bogfør og send til kunden'], ['book', 'Bogfør, men send selv fra Numina'], ['draft', 'Kun kladde – godkend i Numina']];
  const nu = !S.numinaConfigured
    ? '<p class="hint">Numina er ikke tilsluttet. Sæt <code>NUMINA_API_KEY</code> på serveren (se README), så kan fakturaer bogføres og sendes herfra.</p>'
    : !numinaOptions ? '<p class="hint">Henter kontoplan og momskoder fra Numina…</p>'
    : `<label>Salgskonto <select name="salesAccountNumber" required>${opt(numinaOptions.salesAccounts, s.numina.salesAccountNumber)}</select></label>
       <label>Momskode <select name="vatCode">${opt(numinaOptions.vatCodes, s.numina.vatCode, 'Ingen moms (momsfritaget)')}</select></label>
       <label>Bankkonto på fakturaen <select name="bankAccountId">${opt(numinaOptions.bankAccounts, s.numina.bankAccountId, 'Numinas standardkonto')}</select></label>
       <label>Ved fakturering <select name="mode">${modes.map(([k, v]) => `<option value="${k}" ${k === s.numina.mode ? 'selected' : ''}>${v}</option>`).join('')}</select></label>
       <p class="hint">En bogført faktura er endelig i Numina og kan kun rettes med en kreditnota.</p>`;
  const info = S.sync.archiveInfo;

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
      <h2>Faktura</h2>
      <div class="card">
        <label>Betalingsfrist (dage) <input type="number" name="paymentDays" min="0" max="365" inputmode="numeric" value="${esc(s.paymentDays)}" required></label>
        <label>Tekst på fakturaen <textarea name="invoiceMemo" placeholder="Fx begrundelse for momsfritagelse eller betalingsoplysninger">${esc(s.invoiceMemo)}</textarea></label>
        ${nu}
      </div>
      <h2>Bilag</h2>
      <div class="card">
        <label class="check"><input type="checkbox" name="autoBook" ${s.bilag.autoBook ? 'checked' : ''}> Bogfør automatisk, når konto og bankpost er sikre</label>
        <label>Vent på bankposten i (dage) <input type="number" name="matchDays" min="1" max="60" inputmode="numeric" value="${esc(s.bilag.matchDays)}"></label>
        ${numinaOptions?.balanceAccounts ? `
          <label>Konto til udlæg (betalt privat) <select name="udlaegAccount">${opt(numinaOptions.balanceAccounts, s.bilag.udlaegAccount)}</select></label>
          <label>Bankkontoens konto i kontoplanen <select name="bankLedgerAccount">${opt(numinaOptions.balanceAccounts, s.bilag.bankLedgerAccount, 'Fra Numinas bankkonto')}</select></label>` : ''}
        <p class="hint">Udlæg bogføres mod udlægskontoen (mellemregning med Eva). Udgifter bogføres uden moms, da virksomheden er momsfritaget.</p>
      </div>
      <h2>Kalender</h2>
      <div class="card">
        <label>Påmindelse før hver tur <select name="calendarReminderMinutes">
          ${[['', 'Ingen'], [30, '30 min før'], [60, '1 time før'], [120, '2 timer før'], [180, '3 timer før'], [1440, 'Dagen før']].map(([v, l]) => `<option value="${v}" ${String(s.calendarReminderMinutes ?? '') === String(v) ? 'selected' : ''}>${l}</option>`).join('')}
        </select></label>
        <p class="hint">Påmindelsen vises af Google Kalender på telefonen.</p>
      </div>
      <div class="actions"><button class="primary">Gem opsætning</button></div>
    </form>
    ${notificationsCard()}
    <h2>Arkiv</h2>
    <div class="card">
      <p class="hint">Hver nat lægges en kopi af bogføringen fra Numina (posteringer, fakturaer som PDF og alle bilag) og af turregistret i mappen "YourGuide arkiv" i ${esc(S.mailbox ?? 'postkassens')} Google Drive.</p>
      <p class="hint">Sidst opdateret: ${esc(fmtTime(S.sync.lastArchive))}${info ? ` · ${info.posteringer} posteringer, ${info.fakturaer} fakturaer` : ''}</p>
      <div class="actions">
        ${info?.folderId ? `<a class="btn" href="https://drive.google.com/drive/folders/${esc(info.folderId)}" target="_blank" rel="noopener">Åbn i Drive</a>` : ''}
        ${S.googleConfigured ? '<button type="button" data-action="archive">Opdater arkiv nu</button>' : ''}
      </div>
    </div>
    <h2>Kalenderabonnement</h2>
    <div class="card">
      ${S.googleConfigured ? `<p class="hint">Alle ture lægges automatisk i kalenderen "Ture" i ${esc(S.mailbox)} Google Kalender. Ret ture her i appen, ikke i kalenderen.</p>` : ''}
      <p class="hint">Andre kalendere kan abonnere på denne adresse. Den er hemmelig: alle med linket kan se turene.</p>
      <div class="urlbox"><input readonly value="${esc(icsUrl)}" id="ics-url" aria-label="Kalenderadresse"><button data-action="copy-ics">Kopiér</button></div>
      <div class="actions"><button class="small danger" data-action="rotate-ics">Lav ny adresse</button>${S.googleConfigured ? '<button class="small" data-action="cal-resync">Opdater alle ture i kalenderen</button>' : ''}</div>
    </div>
    <div class="actions" style="align-items:center"><button data-action="logout">Log ud</button><span class="hint">Logget ind som ${esc(S.user)}</span></div>`;

  if (S.numinaConfigured && !numinaOptions) {
    run(async () => {
      numinaOptions = await api('GET', 'numina/options');
      if (view === 'indstillinger') renderSettings();
    });
  }
}


// ---------- Bilag ----------

const BILAG_STATUS = {
  modtaget: 'Tjekkes', ulaeselig: 'Ulæselig', gemt: 'Venter på bank', kladde: 'Kræver svar',
  numina_kladde: 'Afstem i Numina', bogfoert: 'Bogført', kasseret: 'Kasseret',
};
const NEEDS = ['kladde', 'ulaeselig', 'numina_kladde'];
const amountText = (r) => (r?.total != null ? new Intl.NumberFormat('da-DK', { style: 'currency', currency: r.currency || 'DKK' }).format(r.total) : '');
const accountName = (n) => S.settings.bilag.accounts.find((a) => a.number === n)?.name ?? (n ? String(n) : '');

function bilagNotice() {
  const n = (S.bilag ?? []).filter((b) => NEEDS.includes(b.status)).length;
  if (!n) return '';
  return `<a class="card notice" href="#bilag"><strong>${n} bilag kræver svar</strong>
    <span class="hint">Tryk for at se ${n === 1 ? 'det' : 'dem'}.</span></a>`;
}

function bilagRow(b) {
  const r = b.data.read ?? {};
  const title = r.supplier ? `${r.supplier}` : b.status === 'ulaeselig' ? (b.data.problem ?? 'Ulæseligt bilag') : 'Bilag';
  const src = { mail: 'fra mail', drev: 'fra Drev' }[b.data.source?.type];
  const meta = [r.date && fmtDate(r.date), r.description, b.data.account && accountName(b.data.account), b.paid === 'privat' && 'udlæg', src].filter(Boolean).join(' · ');
  const note = b.status === 'kladde' || b.status === 'numina_kladde' ? b.data.reason : b.status === 'gemt' ? b.data.waiting : b.status === 'bogfoert' && b.data.attachmentNumber ? `Bilag ${b.data.attachmentNumber}` : '';
  return `
    <li class="row clickable" data-action="open-bilag" data-id="${esc(b.id)}">
      <div>
        <div class="title">${esc(title)}</div>
        <div class="meta">${esc(meta || fmtTime(b.created_at))}</div>
        ${note ? `<div class="meta">${esc(note)}</div>` : ''}
      </div>
      <div class="right">
        <span class="amount">${esc(amountText(r))}</span>
        <span class="badge s-${esc(b.status)}">${esc(BILAG_STATUS[b.status] ?? b.status)}</span>
      </div>
    </li>`;
}

function renderBilag() {
  const list = (S.bilag ?? []).filter((b) => b.status !== 'kasseret');
  const needs = list.filter((b) => NEEDS.includes(b.status));
  const rest = list.filter((b) => !NEEDS.includes(b.status));
  main.innerHTML = `
    <div class="actions"><a class="btn primary" href="/bilag.html">📷 Nyt bilag</a></div>
    <p class="hint">Fotografér bilag, så snart du har dem. Når de har fået ✅ på bilagssiden, må papiret smides ud.
      Bilag bogføres selv, når kontoen er oplagt og bankposten passer. Resten lander her.</p>
    ${needs.length ? `<h2>Kræver svar</h2><div class="card"><ul class="list">${needs.map(bilagRow).join('')}</ul></div>` : ''}
    <h2>Alle bilag</h2>
    <div class="card">
      ${rest.length ? `<ul class="list">${rest.map(bilagRow).join('')}</ul>` : '<div class="empty">Ingen bilag endnu.</div>'}
    </div>
    <h2>Bilag fra mail og filer</h2>
    <div class="card">
      <p class="hint"><strong>Mail:</strong> giv kvitteringsmailen mærket <em>Bilag</em> i Gmail, eller videresend den til
        <strong>${esc((S.mailbox ?? 'eva@yourguide.dk').replace('@', '+bilag@'))}</strong>. Den vedhæftede PDF eller det vedhæftede billede hentes ind inden for et kvarter.</p>
      <p class="hint"><strong>Filer:</strong> læg PDF, JPG eller PNG i mappen <em>Bilag til import</em> i det delte drev "YourGuide regnskab".</p>
      <p class="hint">Står der "privat" eller "udlæg" i emnet eller filnavnet, bogføres bilaget som udlæg.</p>
      <div class="actions"><button data-action="bilag-import">Hent bilag nu</button></div>
    </div>
    <p class="hint">Læg bilagssiden på hjemmeskærmen: åbn <a href="/bilag.html">bilagssiden</a> i Safari, tryk Del → “Føj til hjemmeskærm”.</p>`;
}

function bilagDialog(b) {
  const r = b.data.read ?? {};
  const editable = ['gemt', 'kladde'].includes(b.status);
  const accounts = S.settings.bilag.accounts;
  const near = r.date ? S.tours.filter((t) => Math.abs(new Date(t.date) - new Date(r.date)) <= 7 * 86400000).sort(byDate) : [];
  const file = b.mime === 'application/pdf'
    ? `<p><a class="btn" href="/api/bilag/${esc(b.id)}/file" target="_blank" rel="noopener">Åbn PDF</a></p>`
    : `<img class="bilag-preview" src="/api/bilag/${esc(b.id)}/file" alt="Bilaget">`;
  openDialog(`
    <form data-form="bilag" data-id="${esc(b.id)}">
      <h2>${esc(r.supplier ?? 'Bilag')} ${r.total != null ? `· ${esc(amountText(r))}` : ''}</h2>
      <p class="hint">${esc([r.date && fmtDate(r.date), r.description].filter(Boolean).join(' · '))}</p>
      <p><span class="badge s-${esc(b.status)}">${esc(BILAG_STATUS[b.status])}</span>
        ${b.data.reason ? `<span class="warn"> ${esc(b.data.reason)}</span>` : ''}${b.data.problem ? `<span class="warn"> ${esc(b.data.problem)}</span>` : ''}</p>
      ${b.status === 'bogfoert' ? `<p class="hint">Bogført${b.data.attachmentNumber ? ` som bilag ${esc(b.data.attachmentNumber)}` : ''} på ${esc(accountName(b.data.account))}${b.data.amountDkk ? `, ${esc(money(b.data.amountDkk))}` : ''}. Fejl rettes med en modpostering i Numina.</p>` : ''}
      ${b.status === 'numina_kladde' ? '<p class="hint">Posteringen ligger som kladde i Numina med bilaget vedhæftet. Afstem den med bankposten i Numina.</p>' : ''}
      ${editable ? `
        <label>Konto <select name="account" required>
          <option value="">Vælg…</option>
          ${accounts.map((a) => `<option value="${a.number}" ${a.number === b.data.account ? 'selected' : ''}>${a.number} – ${esc(a.name)}</option>`).join('')}
        </select></label>
        <label>Betalt med <select name="paid">
          <option value="bank" ${b.paid === 'bank' ? 'selected' : ''}>Firmakonto / kort</option>
          <option value="privat" ${b.paid === 'privat' ? 'selected' : ''}>Privat (udlæg)</option>
        </select></label>
        <label>Hører til tur <select name="tourId">
          <option value="">Ingen</option>
          ${near.map((t) => `<option value="${esc(t.id)}" ${t.id === b.data.tourId ? 'selected' : ''}>${esc(fmtDate(t.date))} · ${esc(t.title)}</option>`).join('')}
        </select></label>` : ''}
      ${file}
      <div class="actions">
        ${editable ? '<button class="primary" name="do" value="book">Bogfør</button><button name="do" value="save">Gem</button>' : ''}
        ${['ulaeselig', 'kladde', 'gemt', 'modtaget'].includes(b.status) ? `<button type="button" class="danger" data-action="discard-bilag" data-id="${esc(b.id)}">Kassér</button>` : ''}
        <span class="spacer"></span><button type="button" data-action="close">Luk</button>
      </div>
    </form>`);
}

// ---------- Notifikationer ----------

const pushSupported = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
const isStandalone = () => window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
const isIOS = () => /iPhone|iPad|iPod/.test(navigator.userAgent);
const swReady = 'serviceWorker' in navigator ? navigator.serviceWorker.register('/sw.js').then(() => navigator.serviceWorker.ready).catch(() => null) : Promise.resolve(null);

function notificationsCard() {
  const p = S.prefs;
  let status;
  if (!S.vapidPublicKey) status = '<p class="hint">Notifikationer er ikke sat op på serveren endnu.</p>';
  else if (isIOS() && !isStandalone()) status = '<p class="hint">På iPhone virker notifikationer kun, når appen er lagt på hjemmeskærmen: tryk Del → Føj til hjemmeskærm, og åbn appen derfra.</p>';
  else if (!pushSupported()) status = '<p class="hint">Denne browser understøtter ikke notifikationer.</p>';
  else status = `<div class="actions" style="margin-top:0;align-items:center">
      <button type="button" class="small primary" data-action="push-on">Slå til på denne enhed</button>
      <button type="button" class="small" data-action="push-test">Send test</button>
      <button type="button" class="small" data-action="push-off">Slå fra på denne enhed</button>
    </div><p class="hint">${S.pushDevices ? `Slået til på ${S.pushDevices} ${S.pushDevices === 1 ? 'enhed' : 'enheder'}.` : 'Ikke slået til på nogen enheder endnu.'}</p>`;
  return `
    <h2>Notifikationer (kun for dig)</h2>
    <form class="card" data-form="prefs">
      ${status}
      ${Object.entries(S.notifyTypes).map(([k, label]) => `<label class="check"><input type="checkbox" name="${k}" ${p.types[k] ? 'checked' : ''}> <span style="color:var(--ink)">${esc(label)}</span></label>`).join('')}
      <label>"Tur i morgen" sendes kl. <select name="tomorrowHour">${[16, 17, 18, 19, 20, 21].map((h) => `<option value="${h}" ${p.tomorrowHour === h ? 'selected' : ''}>${h}:00</option>`).join('')}</select></label>
      <div class="actions"><button class="primary">Gem notifikationer</button></div>
    </form>`;
}

function urlB64ToBytes(b64) {
  const s = atob((b64 + '='.repeat((4 - (b64.length % 4)) % 4)).replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(s, (c) => c.charCodeAt(0));
}

async function pushOn() {
  if ((await Notification.requestPermission()) !== 'granted') throw new Error('Notifikationer er ikke tilladt. Slå dem til i telefonens indstillinger for appen.');
  const reg = await swReady;
  if (!reg) throw new Error('Kunne ikke starte notifikationer i denne browser');
  const sub = (await reg.pushManager.getSubscription()) ?? await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: urlB64ToBytes(S.vapidPublicKey) });
  await api('POST', 'push/subscribe', { endpoint: sub.endpoint });
}

async function pushOff() {
  const reg = await swReady;
  const sub = await reg?.pushManager.getSubscription();
  if (sub) {
    await api('DELETE', 'push/subscribe', { endpoint: sub.endpoint });
    await sub.unsubscribe();
  }
}

// Direkte link til en tur: https://app.yourguide.dk/#tur=<id>
function openFromHash() {
  if (S && location.hash === '#bilagside') { location.replace('/bilag.html'); return; }
  if (S && location.hash === '#bilag') {
    history.replaceState(null, '', location.pathname);
    view = 'bilag';
    render();
    return;
  }
  const m = /^#tur=([0-9a-f-]{36})$/.exec(location.hash);
  if (!m || !S) return;
  history.replaceState(null, '', location.pathname);
  const t = S.tours.find((x) => x.id === m[1]);
  if (t) tourDialog(t); else toast('Turen findes ikke længere');
}
window.addEventListener('hashchange', openFromHash);

// ---------- Dialoger ----------

function openDialog(html) {
  dialog.innerHTML = html;
  if (!dialog.open) dialog.showModal();
}

const LOCKED = ['faktureret', 'betalt'];
const PAY = { open: 'Afventer betaling', paid: 'Betalt', covered_by_unmatched_payments: 'Dækket af betaling (ikke matchet)', exchange_difference: 'Kursdifference' };

// En faktureret tur vises som faktura. Den rettes kun via kreditnota.
function invoiceDialog(t) {
  const c = customer(t.customerId);
  const cur = c?.currency || 'DKK';
  const fmtMoney = (n) => new Intl.NumberFormat('da-DK', { style: 'currency', currency: cur }).format(n ?? 0);
  const inv = t.numinaInvoiceId;
  openDialog(`
    <form data-form="invoice-notes" data-id="${esc(t.id)}">
      <h2>${esc(t.invoiceRef || 'Faktureret')}</h2>
      <p class="hint">${esc(t.title)} · ${esc(fmtDate(t.date))} · ${esc(c?.name ?? '')}</p>
      <div id="invoice-box" class="card" style="margin:10px 0">${inv ? '<span class="hint">Henter fakturaen fra Numina…</span>'
        : '<span class="hint">Markeret som faktureret manuelt. Der er ingen faktura i Numina.</span>'}</div>
      <label>Noter <textarea name="notes">${esc(t.notes)}</textarea></label>
      <div class="actions">
        <button class="primary">Gem noter</button>
        ${inv ? `<a class="btn" href="/api/invoices/${encodeURIComponent(inv)}/pdf" target="_blank" rel="noopener">Vis PDF</a>` : ''}
        ${t.status === 'faktureret' ? `<button type="button" data-action="inv-paid" data-id="${esc(t.id)}" data-inv="${esc(inv ?? '')}">Markér betalt</button>` : ''}
        <button type="button" data-action="close">Luk</button>
      </div>
      <div class="actions" id="invoice-actions">
        ${inv ? '' : `<button type="button" class="small" data-action="inv-unlock" data-id="${esc(t.id)}">Fortryd fakturering</button>`}
      </div>
    </form>`);
  if (!inv) return;
  api('GET', `invoices/${encodeURIComponent(inv)}`).then((d) => {
    const box = $('#invoice-box');
    if (!box) return;
    const draft = d.status === 'draft';
    box.innerHTML = `
      <div class="grid2">
        <div><div class="hint">Fakturadato</div>${esc(d.issue_date ? fmtDate(d.issue_date) : '–')}</div>
        <div><div class="hint">Forfald</div>${esc(d.due_date ? fmtDate(d.due_date) : '–')}</div>
        <div><div class="hint">Status</div>${draft ? 'Kladde i Numina' : esc(PAY[d.payment_state] ?? d.status)}${d.is_overdue ? ' <span class="warn">· forfalden</span>' : ''}</div>
        <div><div class="hint">Sendt</div>${esc({ sent: 'Ja', failed: 'Fejlede', pending: 'Afventer', not_requested: 'Nej' }[d.delivery_status] ?? '–')}${d.e_invoice_status ? ` (e-faktura: ${esc(d.e_invoice_status)})` : ''}</div>
      </div>
      <ul class="list" style="margin-top:10px">${d.items.map((l) => `<li class="row"><div>${esc(l.description)}</div><div class="amount">${esc(fmtMoney(l.unit_price * (l.quantity ?? 1)))}</div></li>`).join('')}</ul>
      <div class="row" style="border:0"><strong>I alt</strong><span class="amount">${esc(fmtMoney(d.total))}</span></div>
      ${d.tours.length > 1 ? `<p class="hint">Fakturaen dækker ${d.tours.length} ture.</p>` : ''}`;
    $('#invoice-actions').innerHTML = draft
      ? `<button type="button" class="small danger" data-action="inv-delete-draft" data-inv="${esc(inv)}">Slet kladden og lås turen op</button>`
      : `<button type="button" class="small" data-action="inv-send" data-inv="${esc(inv)}">Send igen</button>
         <button type="button" class="small danger" data-action="inv-credit" data-inv="${esc(inv)}">Kreditér faktura</button>`;
  }).catch((err) => { const box = $('#invoice-box'); if (box) box.innerHTML = `<span class="warn">${esc(err.message)}</span>`; });
}

function tourDialog(t) {
  if (t.id && LOCKED.includes(t.status)) return invoiceDialog(t);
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
      <div id="conflicts" class="warn" aria-live="polite"></div>
      <label>Mødested <input name="meetingPoint" value="${esc(t.meetingPoint)}"></label>
      <div class="grid3">
        <label>Deltagere <input type="number" name="pax" min="0" inputmode="numeric" value="${esc(t.pax)}"></label>
        <label>Sprog <input name="language" value="${esc(t.language)}" placeholder="Tysk" list="langs"></label>
        <datalist id="langs">${Object.keys(LANG_NAMES).map((l) => `<option value="${l[0].toUpperCase()}${l.slice(1)}">`).join('')}</datalist>
        <label>Pris <input type="number" name="price" min="0" step="0.01" inputmode="decimal" value="${esc(t.price ?? '')}"></label>
      </div>
      <label>Gruppe <input name="group" value="${esc(t.group)}" placeholder="Fx Bohr – står på fakturaen"></label>
      <fieldset class="extras">
        <legend>Tillæg på fakturaen</legend>
        ${[0, 1, 2, 3].map((i) => {
          const x = (t.extras ?? [])[i] ?? {};
          return `<div class="extra"><input name="extraText${i}" value="${esc(x.text)}" placeholder="${['Diæt', 'Rejseudgifter', 'Entré', ''][i]}" aria-label="Tillæg ${i + 1}"><input type="number" name="extraPrice${i}" min="0" step="0.01" inputmode="decimal" value="${esc(x.price ?? '')}" placeholder="Beløb" aria-label="Beløb ${i + 1}"></div>`;
        }).join('')}
      </fieldset>
      <div class="grid2">
        <label>Kundens reference <input name="reference" value="${esc(t.reference)}" placeholder="NT Ref. #137111"></label>
        <label>Status <select name="status">
          ${Object.entries(STATUS).map(([k, v]) => `<option value="${k}" ${k === (t.status ?? 'forespoergsel') ? 'selected' : ''}>${v}</option>`).join('')}
        </select></label>
      </div>
      <label>Noter <textarea name="notes">${esc(t.notes)}</textarea></label>
      ${t.invoiceRef ? `<p class="hint">Faktura: ${esc(t.invoiceRef)}</p>` : ''}
      ${t.source?.type === 'mail' ? `<p class="hint">Fra mail: <a href="${esc(gmailThread(t.source.threadId))}" target="_blank" rel="noopener">${esc(t.source.subject || t.source.from)}</a></p>` : ''}
      <div class="actions">
        <button class="primary">Gem</button>
        ${isNew ? '' : `<button type="button" data-action="confirmation" data-id="${esc(t.id)}">Bekræftelse</button>`}
        <button type="button" data-action="close">Annullér</button>
        <span class="spacer"></span>
        ${isNew ? '' : `<button type="button" class="danger" data-action="delete-tour" data-id="${esc(t.id)}">Slet</button>`}
      </div>
    </form>`);
  checkConflicts();
}

let conflictTimer;
function checkConflicts() {
  clearTimeout(conflictTimer);
  conflictTimer = setTimeout(async () => {
    const form = dialog.querySelector('form[data-form=tour]');
    const box = $('#conflicts');
    if (!form || !box) return;
    const d = formData(form);
    if (!d.date) { box.textContent = ''; return; }
    try {
      const qs = new URLSearchParams({ date: d.date, start: d.start, end: d.end, exclude: form.dataset.id });
      const r = await api('GET', `conflicts?${qs}`);
      const fmt = (iso) => new Date(iso).toLocaleTimeString('da-DK', { hour: '2-digit', minute: '2-digit' });
      const msgs = [
        ...r.tours.map((t) => `Anden tur samme dag: ${t.title}${t.start ? ` kl. ${t.start}` : ''} (${STATUS[t.status]})`),
        ...r.busy.map((b) => `Optaget i kalenderen ${fmt(b.start)}–${fmt(b.end)}`),
      ];
      box.textContent = msgs.join(' · ');
    } catch { box.textContent = ''; }
  }, 300);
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
        <label>EAN (e-faktura) <input name="ean" inputmode="numeric" pattern="[0-9]{13}" value="${esc(c.ean)}" placeholder="13 cifre, kun hvis de kræver det"></label>
        <label>Valuta <select name="currency">
          ${['DKK', 'EUR', 'SEK', 'NOK', 'USD', 'GBP'].map((k) => `<option ${k === (c.currency ?? 'DKK') ? 'selected' : ''}>${k}</option>`).join('')}
        </select></label>
        <label>Betalingsfrist (dage) <input type="number" name="paymentDays" min="0" max="365" inputmode="numeric" value="${esc(c.paymentDays)}" placeholder="Standard"></label>
      </div>
      <p class="hint">Turpriser for kunden angives i kundens valuta.</p>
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
    [L.price, t.price ? `${c?.currency || 'DKK'} ${new Intl.NumberFormat(m.locale, { minimumFractionDigits: 2 }).format(t.price)}` : ''],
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
      ${S.googleConfigured && mail.to ? `<button type="button" class="primary" data-action="gmail-draft" data-id="${esc(t.id)}">Læg som kladde i Gmail</button>` : ''}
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
      const { email } = formData(form);
      await api('POST', 'login', { email });
      loginEmail = email.trim().toLowerCase();
      renderLogin();
    });
  }
  if (kind === 'login-code') {
    return run(async () => {
      await api('POST', 'login', { email: loginEmail, code: formData(form).code });
      loginEmail = '';
      await reload();
      openFromHash();
    });
  }
  if (kind === 'tour' || kind === 'customer') {
    const path = kind === 'tour' ? 'tours' : 'customers';
    return run(async () => {
      const data = formData(form);
      if (kind === 'tour') {
        data.extras = [0, 1, 2, 3].map((i) => ({ text: data[`extraText${i}`], price: data[`extraPrice${i}`] }));
        for (const i of [0, 1, 2, 3]) { delete data[`extraText${i}`]; delete data[`extraPrice${i}`]; }
      }
      const saved = await api(id ? 'PUT' : 'POST', id ? `${path}/${id}` : path, data);
      if (kind === 'tour' && form.dataset.mail) await api('POST', `mails/${form.dataset.mail}/linked`, { tourId: saved.id });
      dialog.close();
      await reload();
    }, 'Gemt');
  }
  if (kind === 'prefs') {
    const d = new FormData(form);
    const types = Object.fromEntries(Object.keys(S.notifyTypes).map((k) => [k, d.get(k) === 'on']));
    return run(async () => {
      await api('PUT', 'prefs', { types, tomorrowHour: Number(d.get('tomorrowHour')) });
      await reload();
    }, 'Notifikationer gemt');
  }
  if (kind === 'invoice-notes') {
    return run(async () => {
      await api('PUT', `tours/${id}`, { notes: formData(form).notes });
      dialog.close();
      await reload();
    }, 'Noter gemt');
  }
  if (kind === 'invoice') {
    const tourIds = [...form.querySelectorAll('input[name=tour]:checked')].map((i) => i.value);
    const manual = e.submitter?.value !== 'numina';
    if (!tourIds.length) return toast('Vælg mindst én tur');
    const question = manual
      ? 'Markér de valgte ture som faktureret uden at lave en faktura i Numina?'
      : S.settings.numina.mode === 'draft'
        ? `Opret en fakturakladde i Numina for ${tourIds.length} ${tourIds.length === 1 ? 'tur' : 'ture'}?`
        : `${e.submitter.dataset.label} for ${tourIds.length} ${tourIds.length === 1 ? 'tur' : 'ture'}? En bogført faktura kan ikke slettes, kun krediteres.`;
    if (!confirm(question)) return undefined;
    e.submitter.disabled = true;
    return run(async () => {
      try {
        const { invoiceRef, warning } = await api('POST', 'invoices', { tourIds, manual });
        toast(warning || (invoiceRef ? `${invoiceRef} oprettet i Numina` : 'Markeret som faktureret'));
      } finally {
        await reload();
      }
    });
  }
  if (kind === 'bilag') {
    const d = formData(form);
    const book = e.submitter?.value === 'book';
    return run(async () => {
      await api('PUT', `bilag/${id}`, { account: d.account ? Number(d.account) : null, paid: d.paid, tourId: d.tourId || null });
      if (book) {
        const b = await api('POST', `bilag/${id}/book`);
        toast(b.status === 'bogfoert' ? 'Bogført' : b.status === 'numina_kladde' ? 'Lagt som kladde i Numina' : b.data.waiting || 'Gemt');
      } else toast('Gemt');
      dialog.close();
      await reload();
    });
  }
  if (kind === 'settings') {
    const d = formData(form);
    const numina = numinaOptions
      ? { salesAccountNumber: d.salesAccountNumber, vatCode: d.vatCode, bankAccountId: d.bankAccountId, mode: d.mode }
      : S.settings.numina;
    return run(async () => {
      const bilag = { autoBook: d.autoBook === 'on', matchDays: Number(d.matchDays), udlaegAccount: d.udlaegAccount ?? S.settings.bilag.udlaegAccount, bankLedgerAccount: d.bankLedgerAccount ?? S.settings.bilag.bankLedgerAccount };
      await api('PUT', 'settings', { ...d, numina, bilag });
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
        const { added } = await api('POST', 'numina/import-customers');
        await reload();
        toast(added ? `${added} kunder hentet` : 'Ingen nye kunder i Numina');
      });
    case 'sync':
      el.disabled = true;
      return run(async () => {
        const { paid, errors } = await api('POST', 'numina/sync');
        await reload();
        toast(errors.length ? `Fejl: ${errors[0]}` : paid ? `${paid} ${paid === 1 ? 'tur' : 'ture'} betalt` : 'Ingen nye betalinger');
      });
    case 'archive':
      el.disabled = true;
      toast('Opdaterer arkivet i Drive…');
      return run(async () => {
        const info = await api('POST', 'archive');
        await reload();
        toast(`Arkiv opdateret: ${info.nyePdf} nye fakturaer, ${info.nyeBilag} nye bilag`);
      });
    case 'inbox':
      el.disabled = true;
      return run(async () => {
        const r = await api('POST', 'inbox');
        await reload();
        toast(r.new ? `${r.new} nye mails · ${r.bookings} forespørgsler` : 'Ingen nye mails');
      });
    case 'mail-ignore':
      return run(async () => {
        await api('POST', `mails/${id}/ignore`);
        await reload();
      });
    case 'mail-tour': {
      const m = S.mails.find((x) => x.id === id);
      const match = S.customers.find((c) => c.email && c.email === m.from_addr);
      tourDialog({ date: today(), status: 'forespoergsel', title: m.subject, notes: m.snippet, customerId: match?.id });
      dialog.querySelector('form').dataset.mail = id;
      return undefined;
    }
    case 'gmail-draft': {
      const t = S.tours.find((x) => x.id === id);
      const mail = confirmationText(t);
      el.disabled = true;
      return run(async () => {
        const r = await api('POST', `tours/${id}/draft`, { to: mail.to, subject: mail.subject, text: mail.body });
        toast('Kladden ligger i Gmail');
        window.open(r.url, '_blank', 'noopener');
      });
    }
    case 'google-login': {
      // Googles redirect-flow virker også i appen på hjemmeskærmen (ingen popup).
      const rnd = () => [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, '0')).join('');
      const state = rnd();
      const nonce = rnd();
      sessionStorage.setItem('yg_google', JSON.stringify({ state, nonce, after: pendingHash }));
      location.href = `https://accounts.google.com/o/oauth2/v2/auth?${new URLSearchParams({
        client_id: authConfig.googleClientId, redirect_uri: `${location.origin}/`, response_type: 'id_token',
        scope: 'openid email', nonce, state, hd: authConfig.googleDomain, prompt: 'select_account',
      })}`;
      return undefined;
    }
    case 'inv-paid':
    case 'inv-unlock':
    case 'inv-send':
    case 'inv-credit':
    case 'inv-delete-draft': {
      const inv = el.dataset.inv;
      const t = S.tours.find((x) => x.id === id || x.numinaInvoiceId === inv);
      const q = {
        'inv-paid': 'Markér fakturaen som betalt?',
        'inv-unlock': 'Fortryd den manuelle fakturering, så turen kan rettes og faktureres igen?',
        'inv-send': 'Send fakturaen til kunden igen?',
        'inv-credit': `Kreditér ${t?.invoiceRef ?? 'fakturaen'}? Der bogføres en kreditnota i Numina${S.settings.numina.mode === 'send' ? ', som også sendes til kunden' : ''}. Bagefter kan turen rettes og faktureres igen. Det kan ikke fortrydes.`,
        'inv-delete-draft': 'Slet fakturakladden i Numina? Turen kan derefter rettes og faktureres igen.',
      }[action];
      if (!confirm(q)) return undefined;
      el.disabled = true;
      return run(async () => {
        const path = action === 'inv-unlock' ? ['POST', `tours/${id}/unlock`]
          : action === 'inv-paid' && !inv ? ['PUT', `tours/${id}`, { status: 'betalt' }]
          : ['POST', `invoices/${encodeURIComponent(inv)}/${action.slice(4)}`];
        const r = await api(...path);
        dialog.close();
        await reload();
        toast(action === 'inv-credit' ? `Krediteret${r.creditNote ? ` (kreditnota ${r.creditNote})` : ''}. Turen kan nu rettes.`
          : action === 'inv-send' ? 'Fakturaen er sendt igen' : 'Opdateret');
      });
    }
    case 'push-on':
      el.disabled = true;
      return run(async () => { await pushOn(); await reload(); }, 'Notifikationer slået til');
    case 'push-off':
      return run(async () => { await pushOff(); await reload(); }, 'Notifikationer slået fra på denne enhed');
    case 'push-test':
      return run(async () => {
        const r = await api('POST', 'push/test');
        toast(r.sent ? 'Testbesked sendt' : 'Ingen enheder at sende til. Slå notifikationer til først.');
      });
    case 'cal-resync':
      el.disabled = true;
      return run(async () => { const r = await api('POST', 'calendar/resync'); toast(`${r.synced} ture opdateret i kalenderen`); });
    case 'login-back':
      loginEmail = '';
      return renderLogin();
    case 'copy-mail': return run(() => navigator.clipboard.writeText($('#mail-body').textContent), 'Kopieret');
    case 'copy-ics': return run(() => navigator.clipboard.writeText($('#ics-url').value), 'Kopieret');
    case 'rotate-ics':
      if (!confirm('Lav en ny kalenderadresse? Den gamle holder op med at virke, og kalenderen skal abonneres igen.')) return undefined;
      return run(async () => {
        await api('POST', 'ics-token');
        await reload();
      }, 'Ny adresse lavet');
    case 'bilag-import':
      el.disabled = true;
      return run(async () => {
        const { imported: r } = await api('POST', 'bilag/import');
        const n = (r.drev?.length ?? 0) + (r.mail?.length ?? 0);
        toast(n ? `${n} bilag hentet` : r.udenFil?.length ? `${r.udenFil.length} mail uden vedhæftet fil` : 'Ingen nye bilag');
        await reload();
      });
    case 'open-bilag': return bilagDialog(S.bilag.find((b) => b.id === id));
    case 'discard-bilag':
      if (!confirm('Kassér bilaget? Det bliver ikke bogført. Gem papiret, hvis det er et rigtigt bilag.')) return undefined;
      return run(async () => {
        await api('POST', `bilag/${id}/discard`);
        dialog.close();
        await reload();
      }, 'Kasseret');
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
  if (e.target.closest('form[data-form=tour]') && ['date', 'start', 'end'].includes(e.target.name)) checkConflicts();
  if (e.target.id !== 'status-filter') return;
  filter.status = e.target.value;
  renderTours();
});

// Tilbage fra Google: id-token og state ligger i adressens #-del.
async function finishGoogleLogin() {
  const back = new URLSearchParams(location.hash.slice(1));
  if (!back.has('id_token') && !back.has('error')) return;
  history.replaceState(null, '', location.pathname);
  let saved = {};
  try { saved = JSON.parse(sessionStorage.getItem('yg_google') ?? '{}'); } catch { /* tom */ }
  if (saved.after) history.replaceState(null, '', `${location.pathname}${saved.after}`);
  sessionStorage.removeItem('yg_google');
  if (back.has('error')) return toast('Google-login blev afbrudt');
  if (!saved.state || back.get('state') !== saved.state) return toast('Google-login kunne ikke bekræftes. Prøv igen.');
  try {
    await api('POST', 'auth/google', { credential: back.get('id_token'), nonce: saved.nonce });
  } catch (err) {
    toast(err.message);
  }
}

// Et link til en tur huskes, hvis brugeren først skal logge ind.
const pendingHash = /^#(tur=|bilag)/.test(location.hash) ? location.hash : '';
finishGoogleLogin().finally(() => reload().then(openFromHash).catch(() => render()));
