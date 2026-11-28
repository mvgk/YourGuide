import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createApp } from '../server.js';
import { Store } from '../lib/store.js';
import { buildCalendar } from '../lib/ics.js';
import { Numina, invoiceLine, invoiceKey, countryCode } from '../lib/numina.js';

// ---- Efterligning af Numinas API (kun de kald appen bruger) ----
const calls = [];
const fake = { paid: false, failSend: false };
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
async function fakeFetch(url, init) {
  const u = new URL(url);
  const body = init.body ? JSON.parse(init.body) : undefined;
  calls.push({ method: init.method, path: u.pathname, query: Object.fromEntries(u.searchParams), body, headers: init.headers });
  if (init.headers.Authorization !== 'Bearer numi_test') return json(401, { error: 'unauthorized' });
  const route = `${init.method} ${u.pathname}`;
  switch (route) {
    case 'POST /v1/contacts':
      if (body.cvr === 11111111) return json(409, { error: 'conflict', error_description: 'findes', id: 'nc-existing' });
      return json(201, { id: 'nc-1', ...body });
    case 'POST /v1/invoices':
      return json(201, { id: 'ni-1', invoice_number: body.book ? 1001 : null, status: body.book ? 'sent' : 'draft',
        delivery_status: fake.failSend ? 'failed' : 'sent', e_invoice_status: null });
    case 'GET /v1/invoices/ni-1':
      return json(200, { id: 'ni-1', invoice_number: 1001, status: fake.paid ? 'paid' : 'sent', payment_state: fake.paid ? 'paid' : 'open' });
    case 'GET /v1/invoices':
      return json(200, { invoices: [{ id: 'ni-1', type: 'invoice', status: 'sent', invoice_number: 1001 }, { id: 'ni-2', type: 'invoice', status: 'draft' }], has_more: false });
    case 'GET /v1/invoices/ni-1/pdf':
      return new Response('%PDF-1.7 faktura', { status: 200 });
    case 'GET /v1/ledger-entries': {
      const first = u.searchParams.get('offset') === '0';
      return json(200, { entries: [{ id: first ? 'le-1' : 'le-2', date: '2026-06-20', entry_number: first ? 1 : 2, account_number: 1000, text: 'Faktura 1001; "Nordreisen"', amount: -2400, currency: 'EUR' }],
        has_more: first, next_offset: 1 });
    }
    case 'GET /v1/attachments':
      return json(200, { attachments: [{ id: 'a1a1a1a1-0000', attachment_number: 7, booked_accounting_year: '2026', files: [{ id: 'f1', file_name: 'kvittering/../x.pdf' }] }], has_more: false });
    case 'GET /v1/attachments/a1a1a1a1-0000/files/f1':
      return new Response('bilagsdata', { status: 200 });
    case 'GET /v1/accounts':
      return json(200, { accounts: [{ account_number: 1000, name: 'Salg', account_type: 'profitAndLoss' }, { account_number: 5000, name: 'Bank', account_type: 'status' }] });
    case 'GET /v1/vat-codes':
      return json(200, { vat_codes: [{ vat_code: 'U25', name: 'Salgsmoms', vat_type: 'sales_dk', rate: 25 }, { vat_code: 'I25', name: 'Købsmoms', vat_type: 'purchase_dk', rate: 25 }] });
    case 'GET /v1/bank-accounts':
      return json(200, { bank_accounts: [{ id: 'b-1', bank_name: 'Lunar', account_name: 'Drift', is_invoice_default: true }] });
    case 'GET /v1/contacts':
      return json(200, { contacts: [{ id: 'nc-9', name: 'Reisebüro Süd', country: 'Germany', vat_number: 'DE123', archived: false }], has_more: false });
    default:
      return json(404, { error: 'not_found', error_description: route });
  }
}

let dir, app, base, cookie, clock;
async function call(method, p, body, headers = {}) {
  const res = await fetch(base + p, {
    method,
    headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  const buf = Buffer.from(await res.arrayBuffer());
  let parsed = null;
  try { parsed = JSON.parse(buf.toString()); } catch { /* ikke JSON */ }
  return { status: res.status, json: parsed, buf, headers: res.headers };
}
const lastCall = (route) => calls.filter((c) => `${c.method} ${c.path}` === route).at(-1);

before(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'yg-'));
  clock = new Date('2026-06-20T10:00:00Z');
  app = await createApp({ dataDir: dir, password: 'hemmelig-kode', numina: new Numina({ apiKey: 'numi_test', fetchImpl: fakeFetch }), now: () => clock });
  await new Promise((r) => app.server.listen(0, r));
  base = `http://127.0.0.1:${app.server.address().port}`;
});
after(async () => {
  app.server.close();
  await rm(dir, { recursive: true, force: true });
});

test('API kræver login, og forkert kode afvises', async () => {
  assert.equal((await call('GET', '/api/state')).status, 401);
  assert.equal((await call('GET', '/api/archive.zip')).status, 401);
  assert.equal((await call('POST', '/api/login', { password: 'forkert' })).status, 401);
  const ok = await call('POST', '/api/login', { password: 'hemmelig-kode' });
  assert.equal(ok.status, 200);
  cookie = ok.headers.get('set-cookie').split(';')[0];
  assert.equal((await call('GET', '/api/state')).status, 200);
  assert.equal((await call('GET', '/api/state', null, { Cookie: 'yg_session=9999999999.deadbeef' })).status, 401);
});

test('kunde og tur: opret, validér, gem på disk', async () => {
  const c = await call('POST', '/api/customers', { name: 'Nordreisen GmbH', language: 'de', currency: 'eur', email: 'buchhaltung@nordreisen.de', country: 'Tyskland', cvr: 'DE811234567' });
  assert.equal(c.status, 201);
  assert.equal(c.json.currency, 'EUR');
  assert.equal(c.json.numinaContactId, null);
  assert.equal((await call('POST', '/api/customers', { name: 'X', ean: '123' })).status, 400);
  assert.equal((await call('POST', '/api/customers', { name: 'X', numinaContactId: 'snyd' })).json.numinaContactId, null, 'kontakt-id kan ikke sættes udefra');

  assert.equal((await call('POST', '/api/tours', { customerId: c.json.id, title: 'X', date: '2026-06-14', start: '13:00', end: '10:00' })).status, 400);
  const t = await call('POST', '/api/tours', { customerId: c.json.id, title: 'Stadtführung', date: '2026-06-14', start: '10:00', end: '13:00', price: '320', pax: '25', reference: 'NR-88' });
  assert.equal(t.status, 201);
  const onDisk = JSON.parse(await readFile(path.join(dir, 'yourguide.json'), 'utf8'));
  assert.equal(onDisk.tours.length, 1);
});

test('fakturering: kræver salgskonto, bogfører og sender i kundens valuta uden moms', async () => {
  const { json: s } = await call('GET', '/api/state');
  const tour = s.tours[0];
  assert.equal((await call('POST', '/api/invoices', { tourIds: [tour.id] })).status, 400, 'forespørgsel kan ikke faktureres');
  await call('PUT', `/api/tours/${tour.id}`, { status: 'gennemfoert' });

  const noAccount = await call('POST', '/api/invoices', { tourIds: [tour.id] });
  assert.equal(noAccount.status, 400);
  assert.match(noAccount.json.error, /salgskonto/);

  assert.equal((await call('PUT', '/api/settings', { ...s.settings, paymentDays: 20, invoiceMemo: 'Momsfritaget', numina: { salesAccountNumber: '1000', vatCode: '', bankAccountId: '', mode: 'send' } })).status, 200);
  const inv = await call('POST', '/api/invoices', { tourIds: [tour.id] });
  assert.equal(inv.status, 200, JSON.stringify(inv.json));
  assert.equal(inv.json.invoiceRef, 'Faktura 1001');
  assert.equal(inv.json.warning, null);

  const contact = lastCall('POST /v1/contacts');
  assert.equal(contact.body.vat_number, 'DE811234567');
  assert.equal(contact.body.cvr, null);
  assert.equal(contact.body.country_code, 'DE');

  const sent = lastCall('POST /v1/invoices');
  assert.equal(sent.headers['Idempotency-Key'], invoiceKey([tour.id]));
  assert.equal(sent.body.contact_id, 'nc-1');
  assert.equal(sent.body.currency, 'EUR');
  assert.equal(sent.body.issue_date, '2026-06-20');
  assert.equal(sent.body.due_date, '2026-07-10');
  assert.equal(sent.body.book, true);
  assert.deepEqual(sent.body.delivery, { email: {} });
  assert.equal(sent.body.memo, 'Momsfritaget');
  assert.equal(sent.body.order_reference, 'NR-88');
  assert.equal('bank_account_id' in sent.body, false);
  assert.deepEqual(sent.body.items, [{ description: 'Stadtführung, 14.06.2026, 10:00–13:00 · 25 Pers. · Ref. NR-88', quantity: 1, unit_price: 320, vat_code: null }]);

  const after = (await call('GET', '/api/state')).json;
  assert.equal(after.tours[0].status, 'faktureret');
  assert.equal(after.tours[0].numinaInvoiceId, 'ni-1');
  assert.equal(after.customers[0].numinaContactId, 'nc-1', 'kontakten gemmes til næste gang');
  assert.equal((await call('POST', '/api/invoices', { tourIds: [tour.id] })).status, 400, 'kan ikke faktureres to gange');
});

test('fakturering: e-faktura via EAN, eksisterende CVR genbruges, fejlet afsendelse giver advarsel', async () => {
  const dk = await call('POST', '/api/customers', { name: 'Kommunen', cvr: '11111111', ean: '5790000123456' });
  const t = await call('POST', '/api/tours', { customerId: dk.json.id, title: 'Byvandring', date: '2026-06-15', status: 'gennemfoert', price: 2400 });
  fake.failSend = true;
  const inv = await call('POST', '/api/invoices', { tourIds: [t.json.id] });
  fake.failSend = false;
  assert.equal(inv.status, 200);
  assert.match(inv.json.warning, /afsendelsen fejlede/);
  assert.equal(lastCall('POST /v1/contacts').body.cvr, 11111111);
  const sent = lastCall('POST /v1/invoices');
  assert.equal(sent.body.contact_id, 'nc-existing');
  assert.equal(sent.body.currency, 'DKK');
  assert.deepEqual(sent.body.delivery, { e_invoice: { number: '5790000123456', save_to_contact: true } });
  assert.equal(sent.body.items[0].description, 'Byvandring, 15.06.2026');

  const noMail = await call('POST', '/api/customers', { name: 'Uden mail' });
  const t2 = await call('POST', '/api/tours', { customerId: noMail.json.id, title: 'Tur', date: '2026-06-15', status: 'gennemfoert', price: 1 });
  const r = await call('POST', '/api/invoices', { tourIds: [t2.json.id] });
  assert.equal(r.status, 400);
  assert.match(r.json.error, /mangler e-mail eller EAN/);
  assert.equal((await call('POST', '/api/invoices', { tourIds: [t2.json.id], manual: true })).status, 200, 'manuel markering virker uden Numina-kald');
});

test('betalinger hentes fra Numina og flytter turene til betalt', async () => {
  let r = await call('POST', '/api/numina/sync');
  assert.equal(r.json.paid, 0);
  fake.paid = true;
  r = await call('POST', '/api/numina/sync');
  assert.equal(r.json.paid, 2, 'begge fakturaer (samme fake-id) bliver betalt');
  const s = (await call('GET', '/api/state')).json;
  assert.ok(s.tours.filter((t) => t.numinaInvoiceId).every((t) => t.status === 'betalt'));
  assert.equal(s.sync.lastPaymentSync, clock.toISOString());
});

test('kundeimport og valgmuligheder fra Numina', async () => {
  const r = await call('POST', '/api/numina/import-customers');
  assert.equal(r.json.added, 1);
  assert.equal((await call('POST', '/api/numina/import-customers')).json.added, 0);
  const imported = (await call('GET', '/api/state')).json.customers.find((c) => c.numinaContactId === 'nc-9');
  assert.equal(imported.cvr, 'DE123');
  const o = (await call('GET', '/api/numina/options')).json;
  assert.deepEqual(o.salesAccounts, [{ number: 1000, name: 'Salg' }]);
  assert.deepEqual(o.vatCodes.map((v) => v.number), ['U25']);
  assert.equal(o.bankAccounts[0].name, 'Lunar – Drift');
});

test('arkiv: posteringer, fakturaer og bilag hentes én gang og kan downloades som gyldig zip', async () => {
  const r = await call('POST', '/api/numina/archive');
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.deepEqual([r.json.posteringer, r.json.fakturaer, r.json.nyePdf, r.json.nyeBilag], [2, 2, 1, 1]);
  const csv = await readFile(path.join(dir, 'arkiv', 'posteringer.csv'), 'utf8');
  assert.match(csv, /"Faktura 1001; ""Nordreisen"""/);
  assert.equal(await readFile(path.join(dir, 'arkiv', 'fakturaer', 'faktura-1001.pdf'), 'utf8'), '%PDF-1.7 faktura');
  assert.equal(await readFile(path.join(dir, 'arkiv', 'bilag', '2026-7-a1a1a1a1', 'kvittering_.._x.pdf'), 'utf8'), 'bilagsdata');

  const again = await call('POST', '/api/numina/archive');
  assert.deepEqual([again.json.nyePdf, again.json.nyeBilag], [0, 0], 'allerede hentede filer hentes ikke igen');

  const zip = await call('GET', '/api/archive.zip');
  assert.equal(zip.status, 200);
  assert.match(zip.headers.get('content-disposition'), /yourguide-arkiv-2026-06-20\.zip/);
  const zipFile = path.join(dir, 'test.zip');
  await writeFile(zipFile, zip.buf);
  const listing = execFileSync('python3', ['-I', '-c', 'import sys,zipfile;z=zipfile.ZipFile(sys.argv[1]);assert z.testzip() is None;print("\\n".join(z.namelist()))', zipFile]).toString();
  for (const f of ['posteringer.csv', 'fakturaer/faktura-1001.pdf', 'bilag/2026-7-a1a1a1a1/kvittering_.._x.pdf', 'turregister.json']) {
    assert.ok(listing.includes(`yourguide-arkiv-2026-06-20/${f}`), `${f} mangler i zip:\n${listing}`);
  }
  assert.ok(!listing.includes('.hentet.json'));
});

test('baggrundskørsel: betalinger hver 6. time, arkiv én gang i døgnet efter kl. 2', async () => {
  const count = (route) => calls.filter((c) => `${c.method} ${c.path}` === route).length;
  clock = new Date('2026-06-21T00:30:00Z'); // 02:30 dansk sommertid
  const before = [count('GET /v1/invoices/ni-1'), count('GET /v1/ledger-entries')];
  await app.tick();
  assert.equal(count('GET /v1/ledger-entries'), before[1] + 2, 'nyt døgn: arkivet køres');
  await app.tick();
  assert.equal(count('GET /v1/ledger-entries'), before[1] + 2, 'samme døgn: ikke igen');
  assert.equal(count('GET /v1/invoices/ni-1'), before[0], 'betalte ture tjekkes ikke');
});

test('kalenderfeed kræver korrekt token og kan roteres', async () => {
  const { json: s } = await call('GET', '/api/state');
  const feed = await fetch(`${base}/cal/${s.icsToken}.ics`);
  assert.equal(feed.status, 200);
  assert.match(await feed.text(), /SUMMARY:Stadtführung – Nordreisen GmbH \(25 pers\.\)/);
  assert.equal((await fetch(`${base}/cal/${'0'.repeat(48)}.ics`)).status, 404);
  await call('POST', '/api/ics-token');
  assert.equal((await fetch(`${base}/cal/${s.icsToken}.ics`)).status, 404);
});

test('statiske filer: ingen adgang uden for public', async () => {
  assert.equal((await call('GET', '/')).status, 200);
  assert.equal((await fetch(`${base}/..%2Fserver.js`)).status, 404);
  assert.equal((await fetch(`${base}/%2e%2e/package.json`)).status, 404);
});

test('ICS: tidszone, heldag, aflyste udelades, lange linjer foldes', () => {
  const customers = [{ id: 'c', name: 'Bureau; A/S, København' }];
  const ics = buildCalendar({
    customers,
    now: new Date('2026-05-01T08:00:00Z'),
    tours: [
      { id: 'a', customerId: 'c', date: '2026-06-14', start: '10:00', end: '', title: 'Tur', status: 'bekraeftet', notes: 'Linje 1\nLinje 2' },
      { id: 'b', customerId: 'c', date: '2026-12-31', start: '', end: '', title: 'Heldag', status: 'forespoergsel' },
      { id: 'x', customerId: 'c', date: '2026-06-15', start: '10:00', end: '11:00', title: 'Aflyst tur', status: 'aflyst' },
      { id: 'l', customerId: 'c', date: '2026-06-16', start: '23:30', end: '', title: 'Æ'.repeat(80), status: 'bekraeftet' },
    ],
  });
  assert.match(ics, /DTSTART;TZID=Europe\/Copenhagen:20260614T100000\r\nDTEND;TZID=Europe\/Copenhagen:20260614T120000/);
  assert.match(ics, /DTSTART;VALUE=DATE:20261231\r\nDTEND;VALUE=DATE:20270101/);
  assert.match(ics, /SUMMARY:\(\?\) Heldag – Bureau\; A\/S\\, København/);
  assert.match(ics, /DTEND;TZID=Europe\/Copenhagen:20260616T235900/);
  assert.ok(!ics.includes('Aflyst tur'));
  for (const line of ics.split('\r\n')) assert.ok(Buffer.byteLength(line) <= 75, `linje for lang: ${line}`);
});

test('Numina-klient: fejltekst, landekoder og fakturalinjer', async () => {
  const bad = new Numina({ apiKey: 'forkert', fetchImpl: fakeFetch });
  await assert.rejects(bad.me(), /Numina svarede 401: unauthorized/);
  assert.equal(countryCode('Tyskland'), 'DE');
  assert.equal(countryCode(''), 'DK');
  assert.equal(countryCode('de'), 'DE');
  assert.equal(countryCode('Atlantis'), null);
  assert.equal(invoiceLine({ title: 'Tour', date: '2026-06-14', start: '', price: 10, pax: 2 }, 'en').description, 'Tour, 14.06.2026 · 2 persons');
  assert.equal(invoiceKey(['b', 'a']), invoiceKey(['a', 'b']));
});

test('lager: ødelagt datafil stopper opstart i stedet for at blive overskrevet', async () => {
  const d = await mkdtemp(path.join(tmpdir(), 'yg-bad-'));
  await writeFile(path.join(d, 'yourguide.json'), '{ødelagt');
  await assert.rejects(new Store(d).load(), /Kan ikke læse/);
  assert.equal(await readFile(path.join(d, 'yourguide.json'), 'utf8'), '{ødelagt');
  await rm(d, { recursive: true, force: true });
});
