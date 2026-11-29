import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { handle } from '../src/app.js';
import { sessionCookie } from '../src/auth.js';
import { verdict } from '../src/bilag.js';
import { d1, serviceAccount, world } from './helpers.js';

const realFetch = globalThis.fetch;
let w, env, cookie, clock;

const call = async (method, path, body, headers = {}) => {
  const isJson = body && !(body instanceof Uint8Array);
  const res = await handle(new Request(`https://app.yourguide.dk${path}`, {
    method,
    headers: { ...(isJson ? { 'Content-Type': 'application/json' } : {}), Cookie: cookie, ...headers },
    body: body ? (isJson ? JSON.stringify(body) : body) : undefined,
  }), env, () => clock);
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* ikke JSON */ }
  return { status: res.status, json };
};
const upload = (content, { id = crypto.randomUUID(), mime = 'image/jpeg', paid = 'bank' } = {}) =>
  call('POST', '/api/bilag', new TextEncoder().encode(content), { 'Content-Type': mime, 'X-Bilag-Id': id, 'X-Paid': paid });
const cron = () => call('POST', '/api/cron', null, { 'X-Cron-Key': env.CRON_KEY });

const receipt = (over) => ({
  readable: true, problem: null, receipt_count: 1, document_type: 'kvittering', supplier: 'DSB', date: '2026-06-18', total: 84,
  currency: 'DKK', description: 'Togbillet København–Roskilde', payment: 'kort', card_last4: '1234', account_number: 2770,
  account_confident: true, private_suspect: false, tour_id: null, ...over,
});

before(async () => {
  w = world();
  globalThis.fetch = w.fetch;
  clock = new Date('2026-06-20T10:00:00Z');
  env = {
    DB: d1(), SESSION_SECRET: 'test-hemmelighed-der-er-lang-nok', CRON_KEY: 'cron-nøgle', GOOGLE_SA_JSON: serviceAccount(),
    NUMINA_API_KEY: 'numi_test', ANTHROPIC_API_KEY: 'sk-test', MAILBOX: 'eva@yourguide.dk',
    ALLOWED_EMAILS: 'eva@yourguide.dk,markus@yourguide.dk', APP_URL: 'https://app.yourguide.dk', ARCHIVE_DRIVE_ID: 'drev-1',
  };
  cookie = (await sessionCookie(env, 'eva@yourguide.dk', true)).split(';')[0];
});
after(() => { globalThis.fetch = realFetch; });

test('bilag: gemmes i Numina og Drive, læses, venter på bankposten og bogføres på Numinas kladde', async () => {
  w.receipts.set('foto-dsb', receipt());
  const id = crypto.randomUUID();
  const r = await upload('foto-dsb', { id });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.status, 'gemt', 'grønt: papiret må smides ud');
  assert.equal(r.json.data.waiting, 'Venter på bankposten');
  assert.equal(w.numina.uploads.length, 1);
  assert.equal(w.numina.uploads[0].type, 'image/jpeg');
  assert.equal(w.numina.uploads[0].ocr, 'true');
  const copy = [...w.drive.values()].find((f) => f.name?.startsWith('app-2026-06-20-'));
  assert.ok(copy, 'kopi i Drive');
  assert.equal(copy.data, 'foto-dsb');
  assert.match(w.lastReceiptPrompt, /2770 Rejseudgifter/);

  // Samme id igen (telefonen fik ikke svaret): intet nyt.
  assert.equal((await upload('foto-dsb', { id })).json.id, id);
  // Samme billede med nyt id: dublet.
  // Samme køb igen som et andet billede (fx kvitteringen fra mailen): mulig dublet → kladde.
  w.receipts.set('foto-dsb-igen', receipt({ supplier: 'DSB Kundecenter' }));
  const twin = await upload('foto-dsb-igen');
  assert.equal(twin.json.status, 'kladde');
  assert.match(twin.json.data.reason, /Ligner et bilag/);
  assert.equal(twin.json.data.twinId, id);
  assert.equal((await call('POST', `/api/bilag/${twin.json.id}/discard`)).json.status, 'kasseret');
  const dup = await upload('foto-dsb');
  assert.equal(dup.json.duplicate, true);
  assert.equal(dup.json.id, id);
  assert.equal(w.numina.uploads.length, 2, 'kun den første og "tvillingen"');
  assert.equal(w.receiptCalls, 2);

  // Bankposten kommer med Numinas egen kladde på.
  w.numina.journals.set('je-99', { id: 'je-99', state: 'draft', attachment: null, lines: [{ account_number: 5820, amount: -84 }, { account_number: 9999, amount: 84 }] });
  w.numina.bank.push({ id: 'tx-1', date: '2026-06-19', amount: -84, currency: 'DKK', counterparty: 'DSB', ledger_account_number: 5820, state: 'unreconciled', journal_entries: [{ id: 'je-99', state: 'draft' }] });
  const c = await cron();
  assert.equal(c.json.bilag.booked, 1, JSON.stringify(c.json));
  const j = w.numina.journals.get('je-99');
  assert.equal(j.state, 'booked');
  assert.deepEqual(j.lines, [{ account_number: 2770, amount: 84 }, { account_number: 5820, amount: -84 }], 'ingen momskode: momsfritaget');
  assert.equal(j.attachment.id, 'att-1');
  const b = (await call('GET', '/api/bilag')).json.bilag.find((x) => x.id === id);
  assert.equal(b.status, 'bogfoert');
  assert.equal(b.data.bankTxId, 'tx-1');
  assert.equal(b.data.attachmentNumber, 1);

  const file = await handle(new Request(`https://app.yourguide.dk/api/bilag/${id}/file`, { headers: { Cookie: cookie } }), env, () => clock);
  assert.equal(file.headers.get('content-type'), 'image/jpeg');
  assert.equal(await file.text(), 'foto-dsb');
  assert.equal((await call('PUT', `/api/bilag/${id}`, { account: 2750 })).status, 409, 'bogført kan ikke rettes');
});

test('bilag: ulæseligt billede bliver rødt og kan kasseres', async () => {
  const r = await upload('foto-uskarp');
  assert.equal(r.json.status, 'ulaeselig');
  assert.equal(r.json.data.problem, 'Billedet er uskarpt');
  assert.equal((await call('POST', `/api/bilag/${r.json.id}/discard`)).json.status, 'kasseret');
  assert.equal(verdict(receipt({ receipt_count: 2 })), 'Der er flere bilag på billedet. Tag et billede af hvert.');
  assert.equal(verdict(receipt({ total: null })), 'Beløbet kan ikke læses');
});

test('bilag: udlæg kræver udlægskonto, usikker konto bliver kladde, Eva godkender i appen', async () => {
  w.receipts.set('foto-cafe', receipt({ supplier: 'Café Noa', total: 145.5, description: 'Frokost med gruppe', account_number: 2750, account_confident: false }));
  const r = await upload('foto-cafe', { paid: 'privat' });
  assert.equal(r.json.status, 'kladde');
  assert.equal(r.json.data.reason, 'Kontoen er ikke oplagt');

  // Eva vælger konto og godkender, men udlægskontoen mangler.
  assert.equal((await call('PUT', `/api/bilag/${r.json.id}`, { account: 2770 })).json.data.account, 2770);
  assert.equal((await call('PUT', `/api/bilag/${r.json.id}`, { account: 1234 })).status, 400);
  const fail = await call('POST', `/api/bilag/${r.json.id}/book`);
  assert.equal(fail.status, 409);
  assert.match(fail.json.error, /udlæg/);

  const s = await call('PUT', '/api/settings', { bilag: { udlaegAccount: 6860 } });
  assert.equal(s.json.bilag.udlaegAccount, 6860);
  assert.equal(s.json.paymentDays, 8, 'resten af indstillingerne er urørt');
  const ok = await call('POST', `/api/bilag/${r.json.id}/book`);
  assert.equal(ok.json.status, 'bogfoert', JSON.stringify(ok.json));
  const j = w.numina.journals.get(ok.json.data.journalId);
  assert.deepEqual(j.lines, [{ account_number: 2770, amount: 145.5 }, { account_number: 6860, amount: -145.5 }]);
  assert.equal(j.external_reference, `bilag-${r.json.id}`);
  assert.equal((await call('POST', `/api/bilag/${r.json.id}/discard`)).status, 409, 'bogført kan ikke kasseres');
});

test('bilag: euro-kvittering matches mod dansk bankpost inden for kurstolerance; uden kladde i Numina bliver det til afstemning', async () => {
  w.receipts.set('foto-eur', receipt({ supplier: 'Museum Berlin', total: 20, currency: 'EUR', date: '2026-06-17', description: 'Entré' }));
  w.numina.bank.push({ id: 'tx-eur', date: '2026-06-19', amount: -151.2, currency: 'DKK', ledger_account_number: 5820, state: 'unreconciled', journal_entries: [] });
  const r = await upload('foto-eur');
  assert.equal(r.json.status, 'numina_kladde', JSON.stringify(r.json));
  const j = w.numina.journals.get(r.json.data.journalId);
  assert.equal(j.state, 'draft');
  assert.deepEqual(j.lines, [{ account_number: 2770, amount: 151.2 }, { account_number: 5820, amount: -151.2 }]);
  assert.equal(r.json.data.rate, 7.46);
});

test('bilag: ingen bankpost efter fristen bliver kladde med spørgsmål; Numina nede giver fejl så telefonen prøver igen', async () => {
  w.receipts.set('foto-gammel', receipt({ supplier: 'Boghandel', total: 299, date: '2026-05-01', account_number: 3661 }));
  const r = await upload('foto-gammel');
  assert.equal(r.json.status, 'kladde');
  assert.match(r.json.data.reason, /Betalt privat/);

  w.failUpload = true;
  w.receipts.set('foto-net', receipt({ total: 50 }));
  const id = crypto.randomUUID();
  const f = await upload('foto-net', { id });
  assert.equal(f.status, 502);
  w.failUpload = false;
  const ok = await upload('foto-net', { id });
  assert.equal(ok.json.status, 'gemt');
});

test('bilag: Claude nede → "modtaget" (gul), cron læser det senere fra Numina; afvisninger', async () => {
  const key = env.ANTHROPIC_API_KEY;
  delete env.ANTHROPIC_API_KEY;
  w.receipts.set('foto-senere', receipt({ total: 33 }));
  const r = await upload('foto-senere');
  assert.equal(r.json.status, 'modtaget');
  env.ANTHROPIC_API_KEY = key;
  await cron();
  const b = (await call('GET', '/api/bilag')).json.bilag.find((x) => x.id === r.json.id);
  assert.equal(b.status, 'gemt');

  assert.equal((await upload('x', { mime: 'text/plain' })).status, 415);
  assert.equal((await upload('x', { id: 'ikke-et-id' })).status, 400);
  const anon = cookie; cookie = '';
  assert.equal((await upload('x')).status, 401);
  cookie = anon;
});

test('bilag: månedsliste til Eva den 1. og kun én gang', async () => {
  clock = new Date('2026-07-01T06:00:00Z'); // 08:00 i København
  const before = w.sent.length;
  await cron();
  assert.equal(w.sent.length, before + 1);
  const mail = Buffer.from(w.sent.at(-1).raw, 'base64url').toString();
  assert.match(mail, /Subject: =\?UTF-8\?B\?|Subject: Bilag 2026-06/);
  await cron();
  assert.equal(w.sent.length, before + 1);
});

test('bilagsimport: filer i Drive-mappen og mails med mærket "Bilag" hentes ind én gang', async () => {
  clock = new Date('2026-06-22T10:00:00Z');
  w.receipts.set('pdf-forsikring', receipt({ supplier: 'Tryg', total: 1250, document_type: 'faktura', description: 'Erhvervsforsikring', account_number: 3650, date: '2026-06-21' }));
  w.receipts.set('foto-udlaeg', receipt({ supplier: 'Rejsekort', total: 200, description: 'Optankning', date: '2026-06-21' }));
  w.receipts.set('mail-kvittering', receipt({ supplier: 'Boghandel', total: 349, description: 'Guidebog', account_number: 3661, date: '2026-06-21' }));
  // Første kørsel opretter mappen "Bilag til import".
  await cron();
  const folders = (await env.DB.prepare("SELECT value FROM kv WHERE key = 'importFolders'").first());
  const f = JSON.parse(folders.value);
  w.drive.set('imp-1', { name: 'forsikring.pdf', mimeType: 'application/pdf', parents: [f.root], data: 'pdf-forsikring' });
  w.drive.set('imp-2', { name: 'rejsekort privat.jpg', mimeType: 'image/jpeg', parents: [f.root], data: 'foto-udlaeg' });
  w.drive.set('imp-3', { name: 'billede.heic', mimeType: 'image/heic', parents: [f.root], data: 'x' });
  w.bilagMails.push({ id: 'bm-1', subject: 'Din kvittering', labels: [], files: [{ name: 'kvittering.pdf', mime: 'application/pdf', attId: 'att-a', data: 'mail-kvittering' }, { name: 'logo.png', mime: 'image/png', attId: 'att-b', data: 'lille', size: 900 }] });
  w.bilagMails.push({ id: 'bm-2', subject: 'Ordrebekræftelse', labels: [], files: [] });

  const r = (await cron()).json.bilagimport;
  assert.deepEqual(r.drev, ['forsikring.pdf: gemt', 'rejsekort privat.jpg: bogfoert']);
  assert.deepEqual(r.afvist, ['billede.heic: kun PDF, JPG og PNG']);
  assert.deepEqual(r.mail, ['kvittering.pdf: gemt'], 'logoet springes over');
  assert.deepEqual(r.udenFil, ['Ordrebekræftelse']);
  assert.match(w.lastBilagQuery, /label:bilag OR deliveredto:markus\+bilag@yourguide\.dk/, "begge postkasser gennemgås");
  assert.deepEqual(w.drive.get('imp-1').parents, [f.done]);
  assert.deepEqual(w.drive.get('imp-3').parents, [f.failed]);
  assert.deepEqual(w.bilagMails[0].labels, ['Bilag/Importeret']);
  assert.deepEqual(w.bilagMails[1].labels, ['Bilag/Uden fil']);

  const list = (await call('GET', '/api/bilag')).json.bilag;
  const privat = list.find((b) => b.data.source?.name === 'rejsekort privat.jpg');
  assert.equal(privat.paid, 'privat');
  assert.equal(privat.status, 'bogfoert', 'udlæg bogføres med det samme');
  assert.equal(list.find((b) => b.data.source?.type === 'mail').data.source.subject, 'Din kvittering');

  const again = (await call('POST', '/api/bilag/import')).json.imported;
  assert.deepEqual([again.drev, again.mail], [[], []], 'intet hentes to gange');
});
