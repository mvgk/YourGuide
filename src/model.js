// Validering af kunder, ture og indstillinger. Ren logik uden lager, så den kan testes direkte.

export const STATUSES = ['forespoergsel', 'bekraeftet', 'gennemfoert', 'faktureret', 'betalt', 'aflyst'];
export const INVOICEABLE = ['bekraeftet', 'gennemfoert'];

export class ValidationError extends Error {}

export const str = (v, max = 500) => (v == null ? '' : String(v).trim().slice(0, max));

export function defaultSettings() {
  return {
    businessName: 'YourGuide',
    senderName: '',
    phone: '',
    email: '',
    paymentDays: 8,
    invoiceMemo: 'Tak for samarbejdet.',
    calendarReminderMinutes: 120,
    numina: { salesAccountNumber: null, vatCode: null, bankAccountId: null, mode: 'send' },
  };
}

export function cleanCustomer(input) {
  const name = str(input.name, 200);
  if (!name) throw new ValidationError('Kunden skal have et navn');
  const paymentDays = input.paymentDays === '' || input.paymentDays == null ? null : Number(input.paymentDays);
  if (paymentDays != null && !(Number.isInteger(paymentDays) && paymentDays >= 0 && paymentDays <= 365)) {
    throw new ValidationError('Betalingsfrist skal være et antal dage');
  }
  const ean = str(input.ean, 20).replace(/\s/g, '');
  if (ean && !/^\d{13}$/.test(ean)) throw new ValidationError('EAN-nummer skal være 13 cifre');
  const currency = str(input.currency, 3).toUpperCase() || 'DKK';
  if (!/^[A-Z]{3}$/.test(currency)) throw new ValidationError('Ugyldig valuta');
  return {
    name,
    cvr: str(input.cvr, 40),
    contact: str(input.contact, 200),
    email: str(input.email, 200).toLowerCase(),
    phone: str(input.phone, 60),
    address: str(input.address, 300),
    zip: str(input.zip, 20),
    city: str(input.city, 100),
    country: str(input.country, 100),
    language: ['da', 'en', 'de'].includes(input.language) ? input.language : 'da',
    currency,
    ean,
    paymentDays,
    notes: str(input.notes, 2000),
  };
}

const time = (v, label) => {
  const t = str(v, 5);
  if (t && !/^([01]\d|2[0-3]):[0-5]\d$/.test(t)) throw new ValidationError(`Ugyldigt ${label}`);
  return t;
};

// `customerExists` er en funktion, så valideringen ikke behøver kende lageret.
export function cleanTour(input, customerExists) {
  if (!input.customerId || !customerExists(input.customerId)) throw new ValidationError('Vælg en kunde');
  const date = str(input.date, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(date))) throw new ValidationError('Ugyldig dato');
  const start = time(input.start, 'starttidspunkt');
  const end = time(input.end, 'sluttidspunkt');
  if (end && !start) throw new ValidationError('Sluttidspunkt kræver et starttidspunkt');
  if (start && end && end <= start) throw new ValidationError('Sluttidspunkt skal ligge efter start');
  const price = input.price === '' || input.price == null ? 0 : Number(input.price);
  if (!(Number.isFinite(price) && price >= 0)) throw new ValidationError('Ugyldig pris');
  const pax = input.pax === '' || input.pax == null ? null : Number(input.pax);
  if (pax != null && !(Number.isInteger(pax) && pax >= 0)) throw new ValidationError('Ugyldigt antal deltagere');
  const title = str(input.title, 200);
  if (!title) throw new ValidationError('Turen skal have en titel');
  const extras = (Array.isArray(input.extras) ? input.extras : [])
    .map((x) => ({ text: str(x?.text, 100), price: x?.price === '' || x?.price == null ? NaN : Number(x.price) }))
    .filter((x) => x.text || Number.isFinite(x.price));
  if (extras.length > 10) throw new ValidationError('Højst 10 tillæg pr. tur');
  for (const x of extras) {
    if (!x.text) throw new ValidationError('Tillæg skal have en tekst');
    if (!(Number.isFinite(x.price) && x.price >= 0)) throw new ValidationError(`Ugyldig pris på tillægget "${x.text}"`);
    x.price = Math.round(x.price * 100) / 100;
  }
  return {
    customerId: input.customerId,
    date, start, end, title,
    meetingPoint: str(input.meetingPoint, 300),
    pax,
    language: str(input.language, 60),
    price: Math.round(price * 100) / 100,
    reference: str(input.reference, 200),
    group: str(input.group, 100),
    extras,
    notes: str(input.notes, 4000),
    status: STATUSES.includes(input.status) ? input.status : 'forespoergsel',
  };
}

export function cleanSettings(input) {
  const nu = input.numina ?? {};
  const num = (v) => (v === '' || v == null ? null : Number.isInteger(Number(v)) ? Number(v) : null);
  const days = num(input.paymentDays);
  if (days == null || days < 0 || days > 365) throw new ValidationError('Betalingsfrist skal være 0-365 dage');
  return {
    businessName: str(input.businessName, 100) || 'YourGuide',
    senderName: str(input.senderName, 100),
    phone: str(input.phone, 60),
    email: str(input.email, 200),
    paymentDays: days,
    invoiceMemo: str(input.invoiceMemo, 2000),
    calendarReminderMinutes: [0, 30, 60, 120, 180, 1440].includes(Number(input.calendarReminderMinutes)) ? Number(input.calendarReminderMinutes) : null,
    numina: {
      salesAccountNumber: num(nu.salesAccountNumber),
      vatCode: str(nu.vatCode, 20) || null,
      bankAccountId: str(nu.bankAccountId, 60) || null,
      mode: ['send', 'book', 'draft'].includes(nu.mode) ? nu.mode : 'send',
    },
  };
}

// Dato og time i dansk tid.
export const cphDate = (d) => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Copenhagen' }).format(d);
export const cphHour = (d) => Number(new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Copenhagen', hour: '2-digit', hourCycle: 'h23' }).format(d));
