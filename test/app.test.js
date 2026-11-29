import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { handle } from '../src/app.js';
import { buildCalendar } from '../src/ics.js';
import { buildMime, readMessage } from '../src/google.js';
import { invoiceLines, invoiceMemo, invoiceKey, countryCode } from '../src/numina.js';
import { tourEvent } from '../src/calendar.js';
import { d1, serviceAccount, world, mimeBody } from './helpers.js';

const realFetch = globalThis.fetch;
let w, env, cookie, clock;

const call = async (method, path, body, headers = {}) => {
  const res = await handle(new Request(`https://app.yourguide.dk${path}`, {
    method,
    headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined,
  }), env, () => clock);
  const text = await res.text();
  let parsed = null;
  try { parsed = JSON.parse(text); } catch { /* ikke JSON */ }
  return { status: res.status, json: parsed, text, headers: res.headers };
};
const count = (pred) => w.calls.filter(pred).length;
const state = async () => (await call('GET', '/api/state')).json;

before(async () => {
  w = world();
  globalThis.fetch = w.fetch;
  clock = new Date('2026-06-20T10:00:00Z');
  env = {
    DB: d1(),
    SESSION_SECRET: 'test-hemmelighed-der-er-lang-nok',
    CRON_KEY: 'cron-nøgle',
    GOOGLE_SA_JSON: serviceAccount(),
    NUMINA_API_KEY: 'numi_test',
    ANTHROPIC_API_KEY: 'sk-test',
    MAILBOX: 'eva@yourguide.dk',
    ALLOWED_EMAILS: 'eva@yourguide.dk,markus@yourguide.dk',
    APP_URL: 'https://app.yourguide.dk',
  };
  const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  env.VAPID_PRIVATE_JWK = JSON.stringify(await crypto.subtle.exportKey('jwk', kp.privateKey));
  env.VAPID_PUBLIC_KEY = Buffer.from(await crypto.subtle.exportKey('raw', kp.publicKey)).toString('base64url');
});
after(() => { globalThis.fetch = realFetch; });

test('login med engangskode sendt via Gmail', async () => {
  assert.equal((await call('GET', '/api/state')).status, 401);
  assert.equal((await call('POST', '/api/login', { email: 'fremmed@example.com' })).status, 200, 'samme svar for ukendte adresser');
  assert.equal(w.sent.length, 0, 'ingen mail til ukendte');

  assert.equal((await call('POST', '/api/login', { email: 'Eva@YourGuide.dk ' })).status, 200);
  assert.equal(w.sent.length, 1);
  const mail = mimeBody(w.sent[0].raw);
  const code = /kode til YourGuide er (\d{6})/.exec(mail)[1];
  assert.match(Buffer.from(w.sent[0].raw, 'base64url').toString(), /To: eva@yourguide\.dk/);

  assert.equal((await call('POST', '/api/login', { email: 'eva@yourguide.dk', code: '000000' === code ? '111111' : '000000' })).status, 401);
  const ok = await call('POST', '/api/login', { email: 'eva@yourguide.dk', code });
  assert.equal(ok.status, 200);
  assert.match(ok.headers.get('set-cookie'), /HttpOnly.*Secure/);
  assert.equal((await call('POST', '/api/login', { email: 'eva@yourguide.dk', code })).status, 401, 'koden kan kun bruges én gang');
  cookie = ok.headers.get('set-cookie').split(';')[0];
  const s = await state();
  assert.equal(s.user, 'eva@yourguide.dk');
  assert.equal(s.googleConfigured, true);
  assert.equal((await call('GET', '/api/state', null, { Cookie: cookie.replace(/.$/, (c) => (c === 'a' ? 'b' : 'a')) })).status, 401, 'manipuleret cookie afvises');
});

test('Google-login: kun vores klient, vores domæne, tilladte adresser og korrekt nonce', async () => {
  const saved = cookie;
  cookie = null;
  env.GOOGLE_CLIENT_ID = 'klient.apps.googleusercontent.com';
  assert.deepEqual((await call('GET', '/api/auth/config')).json, { googleClientId: 'klient.apps.googleusercontent.com', googleDomain: 'yourguide.dk' });
  const good = { aud: env.GOOGLE_CLIENT_ID, iss: 'https://accounts.google.com', email: 'Markus@yourguide.dk', email_verified: 'true', hd: 'yourguide.dk', nonce: 'n1', exp: String(Math.floor(Date.now() / 1000) + 600) };
  w.idTokens.set('ok', good);
  w.idTokens.set('fremmed-klient', { ...good, aud: 'anden' });
  w.idTokens.set('fremmed-domæne', { ...good, hd: 'gmail.com' });
  w.idTokens.set('ikke-tilladt', { ...good, email: 'gæst@yourguide.dk' });
  for (const t of ['fremmed-klient', 'fremmed-domæne', 'ikke-tilladt', 'ukendt']) {
    assert.equal((await call('POST', '/api/auth/google', { credential: t, nonce: 'n1' })).status, 401, t);
  }
  assert.equal((await call('POST', '/api/auth/google', { credential: 'ok', nonce: 'forkert' })).status, 401, 'nonce skal passe');
  const r = await call('POST', '/api/auth/google', { credential: 'ok', nonce: 'n1' });
  assert.equal(r.status, 200);
  cookie = r.headers.get('set-cookie').split(';')[0];
  assert.equal((await state()).user, 'markus@yourguide.dk');
  delete env.GOOGLE_CLIENT_ID;
  assert.equal((await call('POST', '/api/auth/google', { credential: 'ok', nonce: 'n1' })).status, 401, 'slået fra uden klient-id');
  cookie = saved;
});

test('ture spejles til kalenderen "Ture" og fjernes igen', async () => {
  const c = await call('POST', '/api/customers', { name: 'Nordreisen GmbH', language: 'de', currency: 'eur', email: 'Buchung@Nordreisen.de', country: 'Tyskland', cvr: 'DE811234567' });
  assert.equal(c.status, 201);
  assert.equal(c.json.email, 'buchung@nordreisen.de');
  assert.equal((await call('POST', '/api/tours', { customerId: c.json.id, title: 'X', date: '2026-06-14', start: '13:00', end: '10:00' })).status, 400);
  assert.equal((await call('POST', '/api/tours', { customerId: c.json.id, title: 'X', date: '2026-06-14', extras: [{ text: '', price: 5 }] })).status, 400, 'tillæg uden tekst');
  const withExtras = await call('POST', '/api/tours', { customerId: c.json.id, title: 'X', date: '2026-06-14', group: ' Bohr ', extras: [{ text: 'Diæt', price: '175' }, { text: '', price: '' }] });
  assert.deepEqual([withExtras.json.group, withExtras.json.extras], ['Bohr', [{ text: 'Diæt', price: 175 }]]);
  await call('DELETE', `/api/tours/${withExtras.json.id}`);

  const t = await call('POST', '/api/tours', { customerId: c.json.id, title: 'Stadtführung', date: '2026-06-14', start: '10:00', end: '13:00', price: '320', pax: '25', reference: 'NR-88', status: 'bekraeftet' });
  assert.equal(t.status, 201);
  const cal = w.calendars.find((x) => x.summary === 'Ture');
  assert.ok(cal, 'kalenderen "Ture" er oprettet');
  const ev = w.events.get(`${cal.id}/tur${t.json.id.replace(/-/g, '')}`);
  assert.equal(ev.summary, 'Stadtführung – Nordreisen GmbH (25 pers.)');
  assert.deepEqual(ev.start, { dateTime: '2026-06-14T10:00:00', timeZone: 'Europe/Copenhagen' });
  assert.equal(ev.status, 'confirmed');

  await call('PUT', `/api/tours/${t.json.id}`, { status: 'aflyst' });
  assert.equal(w.events.size, 0, 'aflyst tur fjernes fra kalenderen');
  await call('PUT', `/api/tours/${t.json.id}`, { status: 'gennemfoert' });
  assert.equal(w.events.size, 1);
  assert.equal(count((x) => x.path.endsWith('/calendarList')), 1, 'kalender-id huskes');
});

test('konflikter: andre ture samme dag og optaget tid i kalenderen', async () => {
  w.busy = [{ start: '2026-06-14T09:00:00Z', end: '2026-06-14T10:00:00Z' }];
  const r = await call('GET', '/api/conflicts?date=2026-06-14&start=11:00&end=12:00');
  assert.equal(r.status, 200);
  assert.equal(r.json.tours.length, 1);
  assert.equal(r.json.tours[0].title, 'Stadtführung');
  assert.equal(r.json.busy.length, 1);
  const fb = w.calls.filter((x) => x.path.endsWith('/freeBusy')).at(-1);
  assert.equal(fb.body.timeMin, '2026-06-14T11:00:00+02:00');
  const r2 = await call('GET', '/api/conflicts?date=2026-06-14&start=14:00&end=15:00');
  assert.equal(r2.json.tours.length, 0, 'ingen overlap');
  w.busy = [];
});

test('indbakke: forespørgsler bliver til ture, resten springes over, intet behandles to gange', async () => {
  w.inbox.push(
    { id: 'm1', threadId: 't1', from: 'Anna Weber <anna@sued-reisen.de>', subject: 'Anfrage Stadtführung', date: '2026-06-19T08:00:00Z', body: 'MARKER-M1 Wir möchten am 12. August um 10 Uhr eine Führung für 30 Personen auf Deutsch. Ref. SR-77' },
    { id: 'm2', threadId: 't2', from: 'Nyhedsbrev <news@shop.dk>', subject: 'Tilbud', date: '2026-06-19T09:00:00Z', body: 'MARKER-M2 Ugens tilbud' },
    { id: 'm3', threadId: 't3', from: 'buchung@nordreisen.de', subject: 'Neue Anfrage', date: '2026-06-19T10:00:00Z', body: 'MARKER-M3 Tour irgendwann im Herbst?' },
  );
  const base = { contact_name: 'Anna Weber', contact_email: 'anna@sued-reisen.de', customer_language: 'de', end: null, meeting_point: 'Rådhuspladsen', notes: 'Bus parkerer ved Tivoli' };
  w.extractions.set('MARKER-M1', { ...base, is_booking_request: true, agency_name: 'Süd-Reisen GmbH', title: 'Byvandring København', date: '2026-08-12', start: '10:00', pax: 30, tour_language: 'Tysk', reference: 'SR-77' });
  w.extractions.set('MARKER-M3', { ...base, contact_email: 'buchung@nordreisen.de', is_booking_request: true, agency_name: 'Nordreisen', title: null, date: null, start: null, pax: null, tour_language: null, reference: null });

  const r = await call('POST', '/api/inbox');
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.deepEqual([r.json.new, r.json.bookings, r.json.manual, r.json.errors], [3, 1, 1, 0]);

  const claude = w.calls.filter((x) => x.host === 'api.anthropic.com');
  assert.equal(claude.length, 3);
  assert.equal(claude[0].body.model, 'claude-opus-5-5');
  assert.equal(claude[0].body.fallbacks, 'default');
  assert.equal(claude[0].body.output_config.effort, 'low');
  assert.match(claude[0].headers['anthropic-beta'], /server-side-fallback-2026-07-01/);

  const s = await state();
  const tour = s.tours.find((t) => t.reference === 'SR-77');
  assert.equal(tour.status, 'forespoergsel');
  assert.equal(tour.pax, 30);
  assert.equal(tour.source.threadId, 't1');
  const cust = s.customers.find((c) => c.id === tour.customerId);
  assert.equal(cust.name, 'Süd-Reisen GmbH');
  assert.equal(cust.currency, 'EUR');
  assert.equal(cust.language, 'de');
  const cal = w.calendars.find((x) => x.summary === 'Ture');
  assert.match(w.events.get(`${cal.id}/tur${tour.id.replace(/-/g, '')}`).summary, /^\(\?\) Byvandring/);

  assert.deepEqual(s.mails.map((m) => [m.id, m.kind, m.note]), [['m3', 'ubehandlet', 'Forespørgsel uden dato']]);

  const again = await call('POST', '/api/inbox');
  assert.equal(again.json.new, 0, 'allerede sete mails springes over');
  assert.equal(w.calls.filter((x) => x.host === 'api.anthropic.com').length, 3);

  // Uden API-nøgle havner nye mails på listen til manuel behandling.
  w.inbox.push({ id: 'm4', threadId: 't4', from: 'x@firma.dk', subject: 'Tur i maj', date: '2026-06-19T11:00:00Z', body: 'Hej' });
  w.inbox.push({ id: 'm5', threadId: 't5', from: 'Google <no-reply@accounts.google.com>', subject: 'Sikkerhed', date: '2026-06-19T11:00:00Z', body: 'x' });
  const key = env.ANTHROPIC_API_KEY;
  delete env.ANTHROPIC_API_KEY;
  const r3 = await call('POST', '/api/inbox');
  env.ANTHROPIC_API_KEY = key;
  assert.equal(r3.json.manual, 1, 'no-reply-afsendere springes over');
  assert.ok((await state()).mails.some((m) => m.id === 'm4'));
  await call('POST', '/api/mails/m4/ignore');
  assert.ok(!(await state()).mails.some((m) => m.id === 'm4'));
});

test('bekræftelse som Gmail-kladde i samme tråd som forespørgslen', async () => {
  const tour = (await state()).tours.find((t) => t.reference === 'SR-77');
  const r = await call('POST', `/api/tours/${tour.id}/draft`, { to: 'anna@sued-reisen.de', subject: 'Bestätigung: Byvandring', text: 'Guten Tag Frau Weber,\n\nhiermit bestätige ich …' });
  assert.equal(r.status, 200);
  const d = w.drafts.at(-1);
  assert.equal(d.message.threadId, 't1');
  const raw = Buffer.from(d.message.raw, 'base64url').toString();
  assert.match(raw, /In-Reply-To: <m1@mail>/);
  assert.match(raw, /Subject: =\?UTF-8\?B\?/);
  assert.match(mimeBody(d.message.raw), /hiermit bestätige ich/);
});

test('fakturering via Numina og betalingsstatus', async () => {
  const s = await state();
  const tour = s.tours.find((t) => t.title === 'Stadtführung');
  const noAccount = await call('POST', '/api/invoices', { tourIds: [tour.id] });
  assert.match(noAccount.json.error, /salgskonto/);
  await call('PUT', '/api/settings', { ...s.settings, paymentDays: 20, invoiceMemo: 'Momsfritaget', numina: { salesAccountNumber: '1000', vatCode: '', bankAccountId: '', mode: 'send' } });

  const inv = await call('POST', '/api/invoices', { tourIds: [tour.id] });
  assert.equal(inv.status, 200, JSON.stringify(inv.json));
  assert.equal(inv.json.invoiceRef, 'Faktura 1001');
  const sent = w.numina.invoices[0];
  assert.equal(sent.key, await invoiceKey([tour.id], sent.body));
  assert.notEqual(await invoiceKey([tour.id], { ...sent.body, book: false }), sent.key, 'andet indhold giver ny nøgle');
  assert.equal(sent.body.currency, 'EUR');
  assert.equal(sent.body.issue_date, '2026-06-20');
  assert.equal(sent.body.due_date, '2026-07-10');
  assert.deepEqual(sent.body.delivery, { email: {} });
  assert.deepEqual(sent.body.items, [{ description: '14.06.26, Stadtführung', quantity: 1, unit_price: 320, vat_code: null }]);
  assert.equal(sent.body.memo, 'Guidede tur, Ref. NR-88\nMomsfritaget');
  assert.equal((await call('POST', '/api/invoices', { tourIds: [tour.id] })).status, 400, 'kan ikke faktureres to gange');

  assert.equal((await call('POST', '/api/numina/sync')).json.paid, 0);
  w.numina.paid = true;
  assert.equal((await call('POST', '/api/numina/sync')).json.paid, 1);
  assert.equal((await state()).tours.find((t) => t.id === tour.id).status, 'betalt');
});

test('fakturerede ture er låst og rettes med kreditnota', async () => {
  const tour = (await state()).tours.find((t) => t.title === 'Stadtführung');
  assert.equal(tour.status, 'betalt');
  assert.equal((await call('PUT', `/api/tours/${tour.id}`, { price: 999 })).status, 409, 'pris kan ikke rettes');
  assert.equal((await call('PUT', `/api/tours/${tour.id}`, { status: 'gennemfoert' })).status, 409, 'status kan ikke rulles tilbage');
  assert.equal((await call('DELETE', `/api/tours/${tour.id}`)).status, 409, 'kan ikke slettes');
  const notes = await call('PUT', `/api/tours/${tour.id}`, { notes: 'Betalt via bank 3/7' });
  assert.equal(notes.status, 200);
  assert.equal(notes.json.notes, 'Betalt via bank 3/7');

  const d = await call('GET', `/api/invoices/${tour.numinaInvoiceId}`);
  assert.equal(d.json.invoice_number, 1001);
  assert.deepEqual(d.json.tours.map((t) => t.id), [tour.id]);
  const pdf = await call('GET', `/api/invoices/${tour.numinaInvoiceId}/pdf`);
  assert.equal(pdf.headers.get('content-type'), 'application/pdf');
  assert.equal((await call('GET', '/api/invoices/ni-999/pdf')).status, 404, 'kun fakturaer, appen kender');

  assert.equal((await call('POST', `/api/invoices/${tour.numinaInvoiceId}/send`)).status, 200);
  assert.deepEqual(w.numina.actions.at(-1).body, { delivery: { email: {} } });

  const cr = await call('POST', `/api/invoices/${tour.numinaInvoiceId}/credit`);
  assert.equal(cr.json.creditNote, 2001);
  assert.equal(w.numina.actions.at(-1).action, 'credit-notes');
  const after = (await state()).tours.find((t) => t.id === tour.id);
  assert.equal(after.status, 'gennemfoert');
  assert.equal(after.numinaInvoiceId, null);
  assert.equal(after.invoiceHistory[0].ref, 'Faktura 1001');
  assert.equal((await call('PUT', `/api/tours/${tour.id}`, { price: 350 })).status, 200, 'kan rettes efter kreditering');

  // Manuel fakturering kan fortrydes; en Numina-faktura kan ikke fortrydes på den måde.
  await call('POST', '/api/invoices', { tourIds: [tour.id], manual: true });
  assert.equal((await call('POST', `/api/tours/${tour.id}/unlock`)).status, 200);
  assert.equal((await state()).tours.find((t) => t.id === tour.id).status, 'gennemfoert');
  w.numina.paid = false;
  await call('POST', '/api/invoices', { tourIds: [tour.id] });
  assert.equal((await call('POST', `/api/tours/${tour.id}/unlock`)).status, 409);
});

test('arkiv i Google Drive: mapper oprettes én gang, nye filer lægges op, faste filer overskrives', async () => {
  const r = await call('POST', '/api/archive');
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.deepEqual([r.json.posteringer, r.json.nyePdf, r.json.nyeBilag], [1, w.numina.invoices.length, 1]);
  const names = [...w.drive.values()].map((f) => f.name).sort();
  assert.deepEqual(names, ['Bilag', 'Fakturaer', 'YourGuide arkiv', '2026-7-kvittering.pdf', 'posteringer.csv', 'turregister.json', ...w.numina.invoices.map((i) => `faktura-${i.invoice_number}.pdf`)].sort());
  const reg = [...w.drive.values()].find((f) => f.name === 'turregister.json');
  assert.match(Buffer.from(reg.data, 'latin1').toString('utf8'), /Süd-Reisen GmbH/);

  const before = w.drive.size;
  const r2 = await call('POST', '/api/archive');
  assert.deepEqual([r2.json.nyePdf, r2.json.nyeBilag], [0, 0]);
  assert.equal(w.drive.size, before, 'ingen dubletter');
  assert.ok(w.calls.some((x) => x.method === 'PATCH' && x.path.startsWith('/upload/drive')), 'faste filer opdateres');
});

test('cron kræver nøgle og kører indbakke, betalinger og arkiv efter tidsplan', async () => {
  assert.equal((await call('POST', '/api/cron', null, { 'X-Cron-Key': 'forkert' })).status, 401);
  clock = new Date('2026-06-21T00:30:00Z'); // 02:30 dansk tid, nyt døgn
  const r = await call('POST', '/api/cron', null, { 'X-Cron-Key': 'cron-nøgle' });
  assert.equal(r.status, 200);
  assert.deepEqual(Object.keys(r.json).sort(), ['archive', 'bilag', 'bilagimport', 'bilagsliste', 'inbox', 'notify', 'payments']);
  const r2 = await call('POST', '/api/cron', null, { 'X-Cron-Key': 'cron-nøgle' });
  assert.deepEqual(Object.keys(r2.json).sort(), ['bilag', 'bilagimport', 'bilagsliste', 'inbox', 'notify'], 'betalinger og arkiv venter til næste gang');
});

test('notifikationer: push til tilmeldte enheder, indstillinger, tur i morgen og ingen dubletter', async () => {
  assert.equal((await call('POST', '/api/push/subscribe', { endpoint: 'http://usikker' })).status, 400);
  assert.equal((await call('POST', '/api/push/subscribe', { endpoint: 'https://push.example/eva-telefon' })).json.devices, 1);
  await call('POST', '/api/push/subscribe', { endpoint: 'https://push.example/gone' });
  const t0 = w.pushes.length;
  const test1 = await call('POST', '/api/push/test');
  assert.equal(test1.json.sent, 1, 'den døde enhed tæller ikke');
  assert.match(w.pushes.at(-1).auth, /^vapid t=.+, k=/);
  assert.equal((await state()).pushDevices, 1, 'enhed med 410 fjernes');
  assert.deepEqual((await call('GET', '/api/push/next')).json, { title: 'Test fra YourGuide', body: 'Notifikationer virker på denne enhed.', url: '/' });
  assert.equal((await call('GET', '/api/push/next')).json.body, 'Der er nyt i appen.', 'køen er tom');

  // Tur i morgen kl. 18 (dansk tid), kun én gang.
  const c = (await state()).customers[0];
  const tour = await call('POST', '/api/tours', { customerId: c.id, title: 'Kronborg', date: '2026-06-23', start: '09:00', meetingPoint: 'Helsingør st.', pax: 20, status: 'bekraeftet' });
  clock = new Date('2026-06-22T15:30:00Z'); // 17:30: for tidligt
  await call('POST', '/api/cron', null, { 'X-Cron-Key': 'cron-nøgle' });
  assert.ok(!w.pushes.slice(t0 + 2).length, 'intet før kl. 18');
  clock = new Date('2026-06-22T16:15:00Z'); // 18:15
  await call('POST', '/api/cron', null, { 'X-Cron-Key': 'cron-nøgle' });
  await call('POST', '/api/cron', null, { 'X-Cron-Key': 'cron-nøgle' });
  const msgs = [];
  for (let m; (m = (await call('GET', '/api/push/next')).json).title !== 'YourGuide';) msgs.push(m);
  const tomorrow = msgs.filter((m) => m.title.startsWith('I morgen'));
  assert.equal(tomorrow.length, 1, 'kun én påmindelse');
  assert.equal(tomorrow[0].body, 'kl. 09:00 · Helsingør st. · 20 pers. · Nordreisen GmbH');
  assert.equal(tomorrow[0].url, `/#tur=${tour.json.id}`);

  // Slået fra i indstillinger → intet push.
  const prefs = (await state()).prefs;
  await call('PUT', '/api/prefs', { ...prefs, types: { ...prefs.types, klar_til_faktura: false } });
  assert.equal((await state()).prefs.types.klar_til_faktura, false);
  const before = w.pushes.length;
  clock = new Date('2026-06-25T08:00:00Z'); // turen er overstået og ikke faktureret
  await call('POST', '/api/cron', null, { 'X-Cron-Key': 'cron-nøgle' });
  const after = [];
  for (let m; (m = (await call('GET', '/api/push/next')).json).title !== 'YourGuide';) after.push(m.title);
  assert.ok(!after.some((t) => t.startsWith('Klar til faktura')), 'slået fra');
  assert.ok(w.pushes.length >= before);
  await call('DELETE', `/api/tours/${tour.json.id}`);
});

test('kalender: direkte link til turen og påmindelse fra indstillinger', async () => {
  const s = await state();
  await call('PUT', '/api/settings', { ...s.settings, calendarReminderMinutes: 60 });
  const t = await call('POST', '/api/tours', { customerId: s.customers[0].id, title: 'Link-test', date: '2026-07-01', start: '10:00', status: 'bekraeftet' });
  const cal = w.calendars.find((x) => x.summary === 'Ture');
  const ev = w.events.get(`${cal.id}/tur${t.json.id.replace(/-/g, '')}`);
  assert.match(ev.description, new RegExp(`https://app\\.yourguide\\.dk/#tur=${t.json.id}`));
  assert.deepEqual(ev.reminders, { useDefault: false, overrides: [{ method: 'popup', minutes: 60 }] });
  assert.equal(ev.source.url, `https://app.yourguide.dk/#tur=${t.json.id}`);
  const r = await call('POST', '/api/calendar/resync');
  assert.ok(r.json.synced >= 1);
  await call('DELETE', `/api/tours/${t.json.id}`);
});

test('kalenderfeed (ICS) kræver hemmeligt token', async () => {
  const { icsToken } = await state();
  const feed = await call('GET', `/cal/${icsToken}.ics`, null, { Cookie: '' });
  assert.equal(feed.status, 200);
  assert.match(feed.headers.get('content-type'), /text\/calendar/);
  assert.match(feed.text, /SUMMARY:\(\?\) Byvandring København – Süd-Reisen GmbH \(30 pers\.\)/);
  assert.match(feed.text, /URL:https:\/\/app\.yourguide\.dk\/#tur=/);
  assert.equal((await call('GET', `/cal/${'0'.repeat(48)}.ics`)).status, 404);
});

test('enhedstest: ICS, MIME, Gmail-læsning, Numina-hjælpere og kalenderbegivenheder', () => {
  const ics = buildCalendar({
    customers: [{ id: 'c', name: 'Bureau; A/S' }], now: new Date('2026-05-01T08:00:00Z'),
    tours: [{ id: 'a', customerId: 'c', date: '2026-12-31', start: '', end: '', title: 'Heldag', status: 'forespoergsel' }, { id: 'l', customerId: 'c', date: '2026-06-16', start: '23:30', end: '', title: 'Æ'.repeat(80), status: 'bekraeftet' }],
  });
  assert.match(ics, /DTSTART;VALUE=DATE:20261231\r\nDTEND;VALUE=DATE:20270101/);
  for (const line of ics.split('\r\n')) assert.ok(new TextEncoder().encode(line).length <= 75);

  const raw = buildMime({ from: 'a@b.dk', to: 'c@d.dk', subject: 'Hej', text: 'Æøå' });
  assert.equal(mimeBody(raw), 'Æøå');

  const m = readMessage({ id: '1', threadId: 't', internalDate: '0', payload: { headers: [{ name: 'From', value: '"Süd Reisen" <Info@Sued.de>' }], parts: [{ mimeType: 'text/html', body: { data: Buffer.from('<p>Hej&nbsp;der</p><br>linje').toString('base64url') } }] } });
  assert.equal(m.fromAddr, 'info@sued.de');
  assert.equal(m.fromName, 'Süd Reisen');
  assert.equal(m.body, 'Hej der\n\nlinje');

  assert.equal(countryCode('Tyskland'), 'DE');
  const tours = [
    { title: 'Møn og Skovtårnet', date: '2026-09-14', price: 4555, group: 'Bohr', reference: 'NT Ref. #137111', extras: [{ text: 'Diæt', price: 175 }, { text: 'Rejseudgifter', price: 102 }] },
    { title: 'København', date: '2026-09-15', price: 1975, group: 'Bohr', reference: 'NT Ref. #137111', extras: [] },
  ];
  assert.deepEqual(tours.flatMap(invoiceLines).map((l) => [l.description, l.unit_price]),
    [['14.09.26, Møn og Skovtårnet', 4555], ['Diæt', 175], ['Rejseudgifter', 102], ['15.09.26, København', 1975]]);
  assert.equal(invoiceMemo(tours, { guideName: 'Eva Diekmann', extra: 'Tak for samarbejdet.' }), 'Guidede ture for Bohr, Ref. NT Ref. #137111\nGuide Eva Diekmann\nTak for samarbejdet.');
  const ev = tourEvent({ id: 'x-1', title: 'T', date: '2026-06-16', start: '23:30', end: '', status: 'forespoergsel' }, null);
  assert.equal(ev.end.dateTime, '2026-06-16T23:59:00');
  assert.equal(ev.status, 'tentative');
});
