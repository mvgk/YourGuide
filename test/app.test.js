import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createApp } from '../server.js';
import { Store } from '../lib/store.js';
import { buildCalendar } from '../lib/ics.js';
import { Economic, invoiceLine } from '../lib/economic.js';

let dir, app, base, cookie;
const economicCalls = [];
const fakeEconomic = {
  async createDraft(args) { economicCalls.push(args); return 4711; },
  async customers() { return [{ economicCustomerNumber: 7, name: 'Nordreisen GmbH', country: 'Germany' }, { economicCustomerNumber: 8, name: 'Ny Kunde' }]; },
  async options() { return { layouts: [], paymentTerms: [], vatZones: [], products: [] }; },
};

async function call(method, p, body, headers = {}) {
  const res = await fetch(base + p, {
    method,
    headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* ikke JSON */ }
  return { status: res.status, json, text, headers: res.headers };
}

before(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'yg-'));
  app = await createApp({ dataDir: dir, password: 'hemmelig-kode', economic: fakeEconomic });
  await new Promise((r) => app.server.listen(0, r));
  base = `http://127.0.0.1:${app.server.address().port}`;
});
after(async () => {
  app.server.close();
  await rm(dir, { recursive: true, force: true });
});

test('API kræver login, og forkert kode afvises', async () => {
  assert.equal((await call('GET', '/api/state')).status, 401);
  assert.equal((await call('POST', '/api/login', { password: 'forkert' })).status, 401);
  const ok = await call('POST', '/api/login', { password: 'hemmelig-kode' });
  assert.equal(ok.status, 200);
  cookie = ok.headers.get('set-cookie').split(';')[0];
  assert.match(ok.headers.get('set-cookie'), /HttpOnly/);
  assert.equal((await call('GET', '/api/state')).status, 200);
  assert.equal((await call('GET', '/api/state', null, { Cookie: 'yg_session=9999999999.deadbeef' })).status, 401);
});

test('kunde og tur: opret, validér, gem på disk', async () => {
  const c = await call('POST', '/api/customers', { name: 'Nordreisen GmbH', language: 'de', economicCustomerNumber: '7' });
  assert.equal(c.status, 201);
  assert.equal(c.json.language, 'de');
  assert.equal(c.json.economicCustomerNumber, 7);

  const bad = await call('POST', '/api/tours', { customerId: c.json.id, title: 'X', date: '2026-06-14', start: '13:00', end: '10:00' });
  assert.equal(bad.status, 400);
  assert.equal((await call('POST', '/api/tours', { customerId: 'findes-ikke', title: 'X', date: '2026-06-14' })).status, 400);

  const t = await call('POST', '/api/tours', { customerId: c.json.id, title: 'Byvandring', date: '2026-06-14', start: '10:00', end: '13:00', price: '2400', pax: '25', reference: 'NR-88' });
  assert.equal(t.status, 201);
  assert.equal(t.json.status, 'forespoergsel');
  assert.equal(t.json.price, 2400);

  const onDisk = JSON.parse(await readFile(path.join(dir, 'yourguide.json'), 'utf8'));
  assert.equal(onDisk.tours.length, 1);
  assert.equal((await call('DELETE', `/api/customers/${c.json.id}`)).status, 400, 'kunde med ture må ikke slettes');
});

test('fakturering: kun fakturerbare ture, samme kunde, kladde i e-conomic', async () => {
  const { json: s } = await call('GET', '/api/state');
  const tour = s.tours[0];
  assert.equal((await call('POST', '/api/invoices', { tourIds: [tour.id] })).status, 400, 'forespørgsel kan ikke faktureres');

  await call('PUT', `/api/tours/${tour.id}`, { status: 'gennemfoert' });
  const other = await call('POST', '/api/customers', { name: 'Anden kunde' });
  const t2 = await call('POST', '/api/tours', { customerId: other.json.id, title: 'Slotstur', date: '2026-06-15', status: 'gennemfoert', price: 1000 });
  assert.equal((await call('POST', '/api/invoices', { tourIds: [tour.id, t2.json.id] })).status, 400, 'blandede kunder');
  assert.equal((await call('POST', '/api/invoices', { tourIds: [t2.json.id] })).status, 400, 'mangler e-conomic kundenr.');

  const inv = await call('POST', '/api/invoices', { tourIds: [tour.id] });
  assert.equal(inv.status, 200);
  assert.equal(inv.json.invoiceRef, 'Kladde 4711');
  assert.equal(economicCalls.length, 1);
  assert.equal(economicCalls[0].customerNumber, 7);
  assert.equal(economicCalls[0].reference, 'NR-88');
  assert.deepEqual(economicCalls[0].lines, [{ description: 'Byvandring, 14.06.2026 kl. 10:00–13:00 · 25 pers. · Ref.: NR-88', price: 2400 }]);

  const after = (await call('GET', '/api/state')).json.tours.find((t) => t.id === tour.id);
  assert.equal(after.status, 'faktureret');
  assert.equal((await call('POST', '/api/invoices', { tourIds: [tour.id] })).status, 400, 'kan ikke faktureres to gange');

  const manual = await call('POST', '/api/invoices', { tourIds: [t2.json.id], manual: true });
  assert.equal(manual.status, 200);
  assert.equal(economicCalls.length, 1, 'manuel markering kalder ikke e-conomic');
});

test('kundeimport springer kendte kundenumre over', async () => {
  const r = await call('POST', '/api/economic/import-customers');
  assert.equal(r.json.added, 1);
  assert.equal((await call('POST', '/api/economic/import-customers')).json.added, 0);
});

test('kalenderfeed kræver korrekt token og kan roteres', async () => {
  const { json: s } = await call('GET', '/api/state');
  cookie = null; // feedet skal virke uden login
  const feed = await fetch(`${base}/cal/${s.icsToken}.ics`);
  assert.equal(feed.status, 200);
  assert.match(feed.headers.get('content-type'), /text\/calendar/);
  assert.match(await feed.text(), /SUMMARY:Byvandring – Nordreisen GmbH \(25 pers\.\)/);
  assert.equal((await fetch(`${base}/cal/${'0'.repeat(48)}.ics`)).status, 404);

  cookie = (await call('POST', '/api/login', { password: 'hemmelig-kode' })).headers.get('set-cookie').split(';')[0];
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
  assert.match(ics, /DESCRIPTION:Kunde: Bureau\; A\/S\\, København\\nLinje 1\\nLinje 2/);
  assert.match(ics, /DTEND;TZID=Europe\/Copenhagen:20260616T235900/, 'sen tur uden sluttid bliver i samme døgn');
  assert.ok(!ics.includes('Aflyst tur'));
  for (const line of ics.split('\r\n')) assert.ok(Buffer.byteLength(line) <= 75, `linje for lang: ${line}`);
});

test('e-conomic: kladde bygges med kundens betingelser og appens vare/layout', async () => {
  const sent = [];
  const fetchImpl = async (url, init) => {
    sent.push({ url, init });
    const body = init.method === 'GET'
      ? { customerNumber: 7, name: 'Nordreisen GmbH', currency: 'EUR', address: 'Hauptstr. 1', zip: '20095', city: 'Hamburg', country: 'Germany', paymentTerms: { paymentTermsNumber: 3 }, vatZone: { vatZoneNumber: 2 } }
      : { draftInvoiceNumber: 30012 };
    return new Response(JSON.stringify(body), { status: 200 });
  };
  const eco = new Economic({ appSecretToken: 'a', agreementGrantToken: 'b', fetchImpl });
  const defaults = { layoutNumber: 21, productNumber: '1', paymentTermsNumber: 1, vatZoneNumber: 1 };
  const n = await eco.createDraft({ customerNumber: 7, date: '2026-06-20', reference: 'NR-88', lines: [invoiceLine({ title: 'Tur', date: '2026-06-14', start: '', price: 2400 })], defaults });
  assert.equal(n, 30012);
  assert.equal(sent[1].url, 'https://restapi.e-conomic.com/invoices/drafts');
  assert.equal(sent[1].init.headers['X-AppSecretToken'], 'a');
  const body = JSON.parse(sent[1].init.body);
  assert.equal(body.currency, 'EUR');
  assert.deepEqual(body.paymentTerms, { paymentTermsNumber: 3 });
  assert.deepEqual(body.recipient.vatZone, { vatZoneNumber: 2 });
  assert.deepEqual(body.lines, [{ lineNumber: 1, product: { productNumber: '1' }, description: 'Tur, 14.06.2026', quantity: 1, unitNetPrice: 2400 }]);

  await assert.rejects(eco.createDraft({ customerNumber: 7, date: '2026-06-20', lines: [], defaults: { ...defaults, layoutNumber: null } }), /fakturalayout/);
  const failing = new Economic({ appSecretToken: 'a', agreementGrantToken: 'b', fetchImpl: async () => new Response(JSON.stringify({ message: 'Nej' }), { status: 403 }) });
  await assert.rejects(failing.options(), /e-conomic svarede 403: Nej/);
});

test('lager: ødelagt datafil stopper opstart i stedet for at blive overskrevet', async () => {
  const d = await mkdtemp(path.join(tmpdir(), 'yg-bad-'));
  await writeFile(path.join(d, 'yourguide.json'), '{ødelagt');
  await assert.rejects(new Store(d).load(), /Kan ikke læse/);
  assert.equal(await readFile(path.join(d, 'yourguide.json'), 'utf8'), '{ødelagt');
  await rm(d, { recursive: true, force: true });
});
