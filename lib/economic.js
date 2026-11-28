// e-conomic REST-kobling. Appen opretter kun fakturaKLADDER - selve bogføringen
// og udsendelsen sker i e-conomic, som er det registrerede bogføringssystem.
const BASE = 'https://restapi.e-conomic.com';

export class EconomicError extends Error {}

export class Economic {
  constructor({ appSecretToken, agreementGrantToken, fetchImpl = fetch }) {
    this.headers = {
      'X-AppSecretToken': appSecretToken,
      'X-AgreementGrantToken': agreementGrantToken,
      'Content-Type': 'application/json',
    };
    this.fetch = fetchImpl;
  }

  async request(method, path, body) {
    let res;
    try {
      res = await this.fetch(`${BASE}${path}`, {
        method,
        headers: this.headers,
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(20000),
      });
    } catch (err) {
      throw new EconomicError(`Kunne ikke få forbindelse til e-conomic: ${err.message}`);
    }
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { /* ikke JSON */ }
    if (!res.ok) {
      const detail = json?.message || json?.detail || json?.title || text.slice(0, 300);
      throw new EconomicError(`e-conomic svarede ${res.status}: ${detail}`);
    }
    return json;
  }

  async list(path) {
    const items = [];
    for (let page = 0; page < 20; page++) {
      const json = await this.request('GET', `${path}?pagesize=1000&skippages=${page}`);
      items.push(...(json.collection ?? []));
      if (!json.pagination?.nextPage) break;
    }
    return items;
  }

  async options() {
    const [layouts, paymentTerms, vatZones, products] = await Promise.all([
      this.list('/layouts'), this.list('/payment-terms'), this.list('/vat-zones'), this.list('/products'),
    ]);
    return {
      layouts: layouts.map((l) => ({ number: l.layoutNumber, name: l.name })),
      paymentTerms: paymentTerms.map((p) => ({ number: p.paymentTermsNumber, name: p.name })),
      vatZones: vatZones.map((v) => ({ number: v.vatZoneNumber, name: v.name })),
      products: products.filter((p) => !p.barred).map((p) => ({ number: p.productNumber, name: p.name })),
    };
  }

  async customers() {
    return (await this.list('/customers')).filter((c) => !c.barred).map((c) => ({
      economicCustomerNumber: c.customerNumber,
      name: c.name,
      cvr: c.corporateIdentificationNumber ?? '',
      email: c.email ?? '',
      phone: c.telephoneAndFaxNumber ?? '',
      address: c.address ?? '',
      zip: c.zip ?? '',
      city: c.city ?? '',
      country: c.country ?? '',
    }));
  }

  // Kundens egne betalingsbetingelser og momszone i e-conomic har forrang;
  // indstillingerne i appen bruges kun som reserve.
  async createDraft({ customerNumber, date, reference, lines, defaults }) {
    const customer = await this.request('GET', `/customers/${customerNumber}`);
    const paymentTermsNumber = customer.paymentTerms?.paymentTermsNumber ?? defaults.paymentTermsNumber;
    const vatZoneNumber = customer.vatZone?.vatZoneNumber ?? defaults.vatZoneNumber;
    const missing = [
      !defaults.layoutNumber && 'fakturalayout',
      !defaults.productNumber && 'vare',
      !paymentTermsNumber && 'betalingsbetingelse',
      !vatZoneNumber && 'momszone',
    ].filter(Boolean);
    if (missing.length) throw new EconomicError(`Mangler i indstillinger: ${missing.join(', ')}`);

    const draft = await this.request('POST', '/invoices/drafts', {
      date,
      currency: customer.currency || 'DKK',
      customer: { customerNumber },
      paymentTerms: { paymentTermsNumber },
      layout: { layoutNumber: defaults.layoutNumber },
      recipient: {
        name: customer.name,
        address: customer.address,
        zip: customer.zip,
        city: customer.city,
        country: customer.country,
        vatZone: { vatZoneNumber },
      },
      references: reference ? { other: reference.slice(0, 250) } : undefined,
      lines: lines.map((l, i) => ({
        lineNumber: i + 1,
        product: { productNumber: defaults.productNumber },
        description: l.description.slice(0, 2500),
        quantity: 1,
        unitNetPrice: l.price,
      })),
    });
    return draft.draftInvoiceNumber;
  }
}

const dkDate = (iso) => `${iso.slice(8, 10)}.${iso.slice(5, 7)}.${iso.slice(0, 4)}`;

export function invoiceLine(tour) {
  const time = tour.start ? ` kl. ${tour.start}${tour.end ? `–${tour.end}` : ''}` : '';
  const parts = [
    `${tour.title}, ${dkDate(tour.date)}${time}`,
    tour.pax ? `${tour.pax} pers.` : '',
    tour.reference ? `Ref.: ${tour.reference}` : '',
  ].filter(Boolean);
  return { description: parts.join(' · '), price: tour.price };
}
