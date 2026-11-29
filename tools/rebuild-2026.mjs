// Genskaber e-conomics 2026-fakturaer i Numina-sandkassen. Bogføres, sendes ALDRIG (ingen delivery).
import { readCsv, num, iso } from './csv.mjs';
// Brug: iconv -f latin1 -t utf8 Faktura.csv > /tmp/Faktura.csv (også FakturaLinje og Kunde)
//       NK=<numina-nøgle> node tools/rebuild-2026.mjs --dry   (vis)  /  uden --dry (bogfør)
// Resultatet (e-conomic-nr → Numina-id/nr) gemmes i map.json i den aktuelle mappe.
import { Numina, countryCode } from '../src/numina.js';
import fs from 'node:fs';
const DRY = process.argv.includes('--dry');
const numina = new Numina({ apiKey: process.env.NK });
const F = readCsv('/tmp/Faktura.csv').filter((r) => r.FakturaDato.endsWith('2026')).sort((a, b) => +a.FakturaNr - +b.FakturaNr);
const L = readCsv('/tmp/FakturaLinje.csv');
const K = new Map(readCsv('/tmp/Kunde.csv').map((k) => [k.KundeNr, k]));
const FIX = { deutchland: 'DE', 'deutschland ': 'DE', norge: 'NO', 'danmark ': 'DK' };
const out = fs.existsSync('map.json') ? JSON.parse(fs.readFileSync('map.json')) : { contacts: {}, invoices: {} };
const save = () => fs.writeFileSync('map.json', JSON.stringify(out, null, 1));

async function contact(f) {
  const name = f.KundeNavn.trim();
  if (out.contacts[name]) return out.contacts[name];
  const k = K.get(f.KundeNr) ?? {};
  const land = (f.KundeLand || k.Land || '').trim();
  const zip = (f.KundePostNr || '').trim();
  const city = (f.KundeBy || '').trim();
  let cc = land ? (countryCode(land) ?? FIX[land.toLowerCase()] ?? null) : null;
  if (!cc) cc = /oslo|bergen/i.test(city) || /^N-/.test(zip) ? 'NO' : /^D\s*-/.test(zip) || /^\d{5}$/.test(zip) || f.Valuta === 'EUR' ? 'DE' : /^\d{4}$/.test(zip) ? 'DK' : null;
  const cvr = String(k['CVR-nr.'] ?? '').replace(/\D/g, '');
  const generic = /^9999/.test(f.KundeNr);
  const body = {
    name, roles: ['customer'], country_code: cc ?? 'DK',
    cvr: !generic && cc === 'DK' && /^\d{8}$/.test(cvr) ? Number(cvr) : null,
    address_street: f.KundeAdresse1.trim().replace(/\s*\n\s*/g, ', ') || null, address_zip: zip.replace(/^[A-Z]\s*-\s*/, '') || null, address_city: city || null, address_country: land || null,
  };
  if (DRY) { console.log('kontakt', JSON.stringify(body)); return (out.contacts[name] = 'dry'); }
  try {
    out.contacts[name] = (await numina.request('POST', '/v1/contacts', { body, idempotencyKey: `ec26-k-${Buffer.from(name).toString('hex').slice(0, 60)}` })).id;
  } catch (err) {
    if (err.status === 409 && err.body?.id) out.contacts[name] = err.body.id; else throw err;
  }
  save();
  return out.contacts[name];
}

for (const f of F) {
  const nr = f.FakturaNr;
  if (out.invoices[nr]) continue;
  const lines = L.filter((l) => l.FakturaNr === nr).sort((a, b) => +a.LinjeNr - +b.LinjeNr);
  if (num(f.Beloeb) < 0) {
    // Kreditnota: krediterer den foregående faktura til samme kunde med samme beløb.
    const orig = F.filter((x) => +x.FakturaNr < +nr && x.KundeNavn === f.KundeNavn && num(x.Beloeb) === -num(f.Beloeb)).at(-1);
    console.log(`kreditnota ${nr} → faktura ${orig.FakturaNr}`);
    if (DRY) continue;
    const cn = await numina.request('POST', `/v1/invoices/${out.invoices[orig.FakturaNr].id}/credit-notes`, {
      body: { date: iso(f.FakturaDato), amount: -num(f.Beloeb), memo: `${f.Overskrift}\n(e-conomic kreditnota ${nr})` }, idempotencyKey: `ec26-cn-${nr}`,
    });
    out.invoices[nr] = { id: cn.id, number: cn.invoice_number, type: 'kreditnota', of: orig.FakturaNr };
    save();
    continue;
  }
  const contactId = await contact(f);
  const rate = f.Valuta !== 'DKK' && num(f.Beloeb) ? num(f.BeloebDKK) / num(f.Beloeb) : undefined;
  const body = {
    contact_id: contactId, issue_date: iso(f.FakturaDato), due_date: iso(f.ForfaldsDato), currency: f.Valuta,
    ...(rate ? { currency_rate: Math.round(rate * 1e6) / 1e6 } : {}),
    sales_account_number: 1030,
    items: lines.map((l) => ({ description: (l.Varenavn || '-').trim().slice(0, 500), quantity: num(l.Antal), unit_price: num(l.Beloeb), vat_code: null })),
    memo: [f.Overskrift, f.Tekst1, f.Tekst2].map((s) => s.trim()).filter(Boolean).join('\n').concat(`\n(e-conomic faktura ${nr})`).slice(0, 2000),
    ...(f.DeresRefNr ? { order_reference: f.DeresRefNr.slice(0, 200) } : {}),
    book: true,
  };
  const sum = body.items.reduce((s, i) => s + i.quantity * i.unit_price, 0);
  if (Math.abs(sum - num(f.Beloeb)) > 0.01) throw new Error(`${nr}: linjer ${sum} ≠ ${f.Beloeb}`);
  if (DRY) { console.log(nr, body.issue_date, f.KundeNavn, body.currency, f.Beloeb, rate?.toFixed(4) ?? '', body.items.length, 'linjer'); continue; }
  const inv = await numina.request('POST', '/v1/invoices', { body, idempotencyKey: `ec26-f-${nr}` });
  out.invoices[nr] = { id: inv.id, number: inv.invoice_number, total: inv.total, currency: inv.currency, status: inv.status };
  save();
  console.log(`faktura ${nr} → Numina ${inv.invoice_number} ${inv.status} ${inv.total} ${inv.currency}`);
}
