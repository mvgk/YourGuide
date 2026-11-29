// Numina-kobling. Numina er det registrerede bogføringssystem: turregistret opretter,
// bogfører og sender fakturaer der, og læser betalinger og bogføring tilbage.

const BASE = 'https://api.numina.app';

export class NuminaError extends Error {
  constructor(message, { status, code, body } = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.body = body;
  }
}

export class Numina {
  constructor({ apiKey, fetchImpl, base = BASE }) {
    this.apiKey = apiKey;
    // Cloudflare kræver, at fetch kaldes uden andet `this`; derfor en pil-funktion.
    this.fetch = fetchImpl ?? ((...args) => fetch(...args));
    this.base = base;
  }

  async raw(method, path, { body, idempotencyKey } = {}) {
    const headers = { Authorization: `Bearer ${this.apiKey}`, Accept: 'application/json' };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey;
    try {
      return await this.fetch(`${this.base}${path}`, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(30000),
      });
    } catch (err) {
      throw new NuminaError(`Kunne ikke få forbindelse til Numina: ${err.message}`);
    }
  }

  async request(method, path, opts) {
    const res = await this.raw(method, path, opts);
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { /* ikke JSON */ }
    if (!res.ok) {
      const detail = json?.details?.map((d) => `${d.field}: ${d.message}`).join('; ');
      const msg = json?.error_description || json?.error || text.slice(0, 300) || res.statusText;
      throw new NuminaError(`Numina svarede ${res.status}: ${msg}${detail ? ` (${detail})` : ''}`, { status: res.status, code: json?.error, body: json });
    }
    return json;
  }

  async binary(path) {
    const res = await this.raw('GET', path);
    if (!res.ok) throw new NuminaError(`Numina svarede ${res.status} på ${path}`, { status: res.status });
    return new Uint8Array(await res.arrayBuffer());
  }

  async paged(path, key, query = {}, pageSize = 500) {
    const items = [];
    let offset = 0;
    for (let page = 0; page < 200; page++) {
      const qs = new URLSearchParams({ ...query, limit: String(pageSize), offset: String(offset) });
      const json = await this.request('GET', `${path}?${qs}`);
      items.push(...(json[key] ?? []));
      if (!json.has_more) break;
      offset = json.next_offset;
    }
    return items;
  }

  me() { return this.request('GET', '/v1/me'); }

  async options() {
    const [accounts, vat, banks] = await Promise.all([
      this.request('GET', '/v1/accounts'),
      this.request('GET', '/v1/vat-codes'),
      this.request('GET', '/v1/bank-accounts'),
    ]);
    return {
      balanceAccounts: (accounts.accounts ?? [])
        .filter((a) => a.account_type === 'status')
        .map((a) => ({ number: a.account_number, name: a.name })),
      salesAccounts: (accounts.accounts ?? [])
        .filter((a) => a.account_type === 'profitAndLoss')
        .map((a) => ({ number: a.account_number, name: a.name })),
      vatCodes: (vat.vat_codes ?? [])
        .filter((v) => String(v.vat_type ?? '').includes('sales'))
        .map((v) => ({ number: v.vat_code, name: `${v.name} (${v.rate} %)` })),
      bankAccounts: (banks.bank_accounts ?? [])
        .filter((b) => b.usable_on_invoices !== false)
        .map((b) => ({ number: b.id, name: [b.bank_name, b.account_name].filter(Boolean).join(' – ') || b.id, isDefault: Boolean(b.is_invoice_default) })),
    };
  }

  async customers() {
    return (await this.paged('/v1/contacts', 'contacts', { role: 'customer' }))
      .filter((c) => !c.archived)
      .map((c) => ({
        numinaContactId: c.id,
        name: c.name,
        cvr: c.cvr ? String(c.cvr) : (c.vat_number ?? ''),
        ean: c.e_invoice_scheme === 'GLN' ? (c.e_invoice_number ?? '') : '',
        contact: c.attn_person ?? '',
        email: c.email ?? '',
        phone: c.phone ?? '',
        address: c.address_street ?? '',
        zip: c.address_zip ?? '',
        city: c.address_city ?? '',
        country: c.country ?? '',
      }));
  }

  // Opretter kunden i Numina første gang, der faktureres. Findes CVR/momsnummeret allerede,
  // svarer Numina 409 med den eksisterende kontakts id, som så bruges.
  async ensureContact(customer) {
    if (customer.numinaContactId) return customer.numinaContactId;
    const tax = String(customer.cvr ?? '').replace(/\s/g, '');
    const body = {
      name: customer.name,
      roles: ['customer'],
      cvr: /^\d{8}$/.test(tax) && countryCode(customer.country) === 'DK' ? Number(tax) : null,
      vat_number: tax && !(/^\d{8}$/.test(tax) && countryCode(customer.country) === 'DK') ? tax : null,
      country_code: countryCode(customer.country),
      address_street: customer.address || null,
      address_zip: customer.zip || null,
      address_city: customer.city || null,
      address_country: customer.country || null,
      email: customer.email || null,
      phone: customer.phone || null,
      attn_person: customer.contact || null,
      e_invoice_number: customer.ean || null,
      e_invoice_scheme: customer.ean ? 'GLN' : null,
    };
    try {
      const created = await this.request('POST', '/v1/contacts', { body, idempotencyKey: `contact-${customer.id}` });
      return created.id;
    } catch (err) {
      const existing = err.status === 409 && err.body?.error === 'conflict' && err.body?.id;
      if (existing) return existing;
      throw err;
    }
  }

  createInvoice(body, idempotencyKey) {
    return this.request('POST', '/v1/invoices', { body, idempotencyKey });
  }

  getInvoice(id) { return this.request('GET', `/v1/invoices/${encodeURIComponent(id)}`); }
  sendInvoice(id, delivery) {
    return this.request('POST', `/v1/invoices/${encodeURIComponent(id)}/send`, { body: { delivery }, idempotencyKey: `send-${id}-${Date.now()}` });
  }
  // Krediterer hele det udestående og bogfører kreditnotaen. Sendes kun med, hvis `delivery` er givet.
  creditInvoice(id, { delivery, memo } = {}) {
    return this.request('POST', `/v1/invoices/${encodeURIComponent(id)}/credit-notes`, {
      body: { ...(memo ? { memo } : {}), ...(delivery ? { delivery } : {}) }, idempotencyKey: `credit-${id}`,
    });
  }
  deleteDraft(id) { return this.request('DELETE', `/v1/invoices/${encodeURIComponent(id)}`); }

  // ---- bilag og posteringer ----

  // Lægger en fil i bilagsindbakken. Samme fil igen giver det eksisterende bilag tilbage
  // (`duplicate: true`), så et genforsøg aldrig laver to bilag.
  async uploadAttachment({ data, mime, name }) {
    const form = new FormData();
    form.append('file', new Blob([data], { type: mime }), name);
    form.append('run_ocr', 'true');
    let res;
    try {
      res = await this.fetch(`${this.base}/v1/attachments`, {
        method: 'POST', headers: { Authorization: `Bearer ${this.apiKey}`, Accept: 'application/json' }, body: form, signal: AbortSignal.timeout(60000),
      });
    } catch (err) {
      throw new NuminaError(`Kunne ikke få forbindelse til Numina: ${err.message}`);
    }
    const json = await res.json().catch(() => null);
    if (!res.ok) throw new NuminaError(`Numina svarede ${res.status}: ${json?.error_description || json?.error || res.statusText}`, { status: res.status, code: json?.error, body: json });
    return { attachment: json.attachment, duplicate: Boolean(json.duplicate) };
  }

  async accounts() { return (await this.request('GET', '/v1/accounts')).accounts ?? []; }
  async bankAccounts() { return (await this.request('GET', '/v1/bank-accounts')).bank_accounts ?? []; }

  bankTransactions(query) { return this.paged('/v1/bank-transactions', 'bank_transactions', query, 500); }

  createJournal(body, idempotencyKey) { return this.request('POST', '/v1/journal-entries', { body, idempotencyKey }); }
  getJournal(id) { return this.request('GET', `/v1/journal-entries/${encodeURIComponent(id)}`); }
  updateJournal(id, body) { return this.request('PUT', `/v1/journal-entries/${encodeURIComponent(id)}`, { body }); }
  bookJournal(id) { return this.request('POST', `/v1/journal-entries/${encodeURIComponent(id)}/book`); }
}

const COUNTRIES = {
  danmark: 'DK', denmark: 'DK', dänemark: 'DK', tyskland: 'DE', germany: 'DE', deutschland: 'DE',
  østrig: 'AT', austria: 'AT', österreich: 'AT', schweiz: 'CH', switzerland: 'CH', sverige: 'SE', sweden: 'SE',
  norge: 'NO', norway: 'NO', holland: 'NL', nederland: 'NL', netherlands: 'NL', storbritannien: 'GB', england: 'GB',
  'united kingdom': 'GB', usa: 'US', frankrig: 'FR', france: 'FR', italien: 'IT', italy: 'IT', spanien: 'ES', spain: 'ES',
};

export function countryCode(country) {
  const c = String(country ?? '').trim().toLowerCase();
  if (!c) return 'DK';
  if (/^[a-z]{2}$/.test(c)) return c.toUpperCase();
  return COUNTRIES[c] ?? null;
}

const shortDate = (iso) => `${iso.slice(8, 10)}.${iso.slice(5, 7)}.${iso.slice(2, 4)}`;

// Som på Evas egne fakturaer: "14.09.26, Møn og Skovtårnet" og tillæg (diæt, rejseudgifter)
// som egne linjer under turen.
export function invoiceLines(tour) {
  return [
    { description: `${shortDate(tour.date)}, ${tour.title}`, quantity: 1, unit_price: tour.price },
    ...(tour.extras ?? []).map((x) => ({ description: x.text, quantity: 1, unit_price: x.price })),
  ];
}

// Overskrift på fakturaen, fx "Guidede ture for Bohr, NT Ref. #137111" og "Guide Eva Diekmann".
export function invoiceMemo(tours, { guideName = '', extra = '' } = {}) {
  const uniq = (xs) => [...new Set(xs.filter(Boolean))];
  const groups = uniq(tours.map((t) => t.group));
  const refs = uniq(tours.map((t) => t.reference));
  const head = `Guidede ${tours.length === 1 ? 'tur' : 'ture'}${groups.length ? ` for ${groups.join(', ')}` : ''}${refs.length ? `, Ref. ${refs.join(', ')}` : ''}`;
  return [head, guideName && `Guide ${guideName}`, extra].filter(Boolean).join('\n').slice(0, 2000);
}

export function addDays(iso, days) {
  const d = new Date(`${iso}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

// Samme ture og samme fakturaindhold giver samme nøgle, så et genforsøg efter en timeout ikke laver
// en faktura mere. Ændres indholdet (fx kladde → bogført, eller ny fakturering efter kreditering),
// bliver nøglen en anden.
export async function invoiceKey(tourIds, body = {}) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${[...tourIds].sort().join(',')}|${JSON.stringify(body)}`));
  return `inv-${[...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('').slice(0, 40)}`;
}

export function isPaid(invoice) {
  return invoice?.status === 'paid' || invoice?.payment_state === 'paid';
}
