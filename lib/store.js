// Simpelt JSON-fillager. Datamængden er lille (få hundrede ture om året),
// så alt holdes i hukommelsen og skrives atomisk til disk ved hver ændring.
import { readFile, writeFile, rename, mkdir, copyFile, readdir, unlink } from 'node:fs/promises';
import { randomBytes, randomUUID } from 'node:crypto';
import path from 'node:path';

const BACKUPS_TO_KEEP = 30;

export const STATUSES = ['forespoergsel', 'bekraeftet', 'gennemfoert', 'faktureret', 'betalt', 'aflyst'];

function emptyData() {
  return {
    customers: [],
    tours: [],
    settings: {
      businessName: 'YourGuide',
      senderName: '',
      phone: '',
      email: '',
      paymentDays: 14,
      invoiceMemo: '',
      numina: { salesAccountNumber: null, vatCode: null, bankAccountId: null, mode: 'send' },
    },
    sync: { lastPaymentSync: null, lastArchive: null, archiveInfo: null, lastError: null },
    secrets: {
      sessionSecret: randomBytes(32).toString('hex'),
      icsToken: randomBytes(24).toString('hex'),
    },
  };
}

export class ValidationError extends Error {}

const str = (v, max = 500) => (v == null ? '' : String(v).trim().slice(0, max));

function cleanCustomer(input) {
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
    email: str(input.email, 200),
    phone: str(input.phone, 60),
    address: str(input.address, 300),
    zip: str(input.zip, 20),
    city: str(input.city, 100),
    country: str(input.country, 100),
    language: ['da', 'en', 'de'].includes(input.language) ? input.language : 'da',
    paymentDays,
    currency,
    ean,
    notes: str(input.notes, 2000),
  };
}

function cleanTour(input, data) {
  if (!data.customers.some((c) => c.id === input.customerId)) throw new ValidationError('Vælg en kunde');
  const date = str(input.date, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(date))) throw new ValidationError('Ugyldig dato');
  const time = (v, label) => {
    const t = str(v, 5);
    if (t && !/^([01]\d|2[0-3]):[0-5]\d$/.test(t)) throw new ValidationError(`Ugyldigt ${label}`);
    return t;
  };
  const start = time(input.start, 'starttidspunkt');
  const end = time(input.end, 'sluttidspunkt');
  if (end && !start) throw new ValidationError('Sluttidspunkt kræver et starttidspunkt');
  if (start && end && end <= start) throw new ValidationError('Sluttidspunkt skal ligge efter start');
  const price = input.price === '' || input.price == null ? 0 : Number(input.price);
  if (!(Number.isFinite(price) && price >= 0)) throw new ValidationError('Ugyldig pris');
  const pax = input.pax === '' || input.pax == null ? null : Number(input.pax);
  if (pax != null && !(Number.isInteger(pax) && pax >= 0)) throw new ValidationError('Ugyldigt antal deltagere');
  const status = STATUSES.includes(input.status) ? input.status : 'forespoergsel';
  const title = str(input.title, 200);
  if (!title) throw new ValidationError('Turen skal have en titel');
  return {
    customerId: input.customerId,
    date, start, end, title,
    meetingPoint: str(input.meetingPoint, 300),
    pax,
    language: str(input.language, 60),
    price: Math.round(price * 100) / 100,
    reference: str(input.reference, 200),
    notes: str(input.notes, 2000),
    status,
  };
}

export class Store {
  constructor(dir) {
    this.dir = dir;
    this.file = path.join(dir, 'yourguide.json');
    this.data = null;
    this.queue = Promise.resolve();
    this.lastBackupDay = null;
  }

  async load() {
    await mkdir(this.dir, { recursive: true });
    try {
      const loaded = JSON.parse(await readFile(this.file, 'utf8'));
      const base = emptyData();
      this.data = {
        customers: loaded.customers ?? [],
        tours: loaded.tours ?? [],
        settings: { ...base.settings, ...loaded.settings, numina: { ...base.settings.numina, ...loaded.settings?.numina } },
        secrets: { ...base.secrets, ...loaded.secrets },
        sync: { ...base.sync, ...loaded.sync },
      };
    } catch (err) {
      // Kun en manglende fil må føre til et tomt register - en ulæselig fil skal stoppe opstarten,
      // så den ikke bliver overskrevet.
      if (err.code !== 'ENOENT') throw new Error(`Kan ikke læse ${this.file}: ${err.message}`);
      this.data = emptyData();
      await this.save();
    }
    return this;
  }

  save() {
    this.queue = this.queue.catch(() => {}).then(async () => {
      await this.backupIfNeeded();
      const tmp = `${this.file}.tmp`;
      await writeFile(tmp, JSON.stringify(this.data, null, 2));
      await rename(tmp, this.file);
    });
    return this.queue;
  }

  async backupIfNeeded() {
    const day = new Date().toISOString().slice(0, 10);
    if (this.lastBackupDay === day) return;
    this.lastBackupDay = day;
    try {
      await copyFile(this.file, path.join(this.dir, `backup-${day}.json`));
      const backups = (await readdir(this.dir)).filter((f) => /^backup-\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort();
      for (const old of backups.slice(0, -BACKUPS_TO_KEEP)) await unlink(path.join(this.dir, old));
    } catch (err) {
      if (err.code !== 'ENOENT') console.error('Backup fejlede:', err.message);
    }
  }

  customer(id) { return this.data.customers.find((c) => c.id === id); }
  tour(id) { return this.data.tours.find((t) => t.id === id); }

  async addCustomer(input, { numinaContactId = null } = {}) {
    const c = { id: randomUUID(), ...cleanCustomer(input), numinaContactId };
    this.data.customers.push(c);
    await this.save();
    return c;
  }

  async updateCustomer(id, input) {
    const c = this.customer(id);
    if (!c) return null;
    Object.assign(c, cleanCustomer(input));
    await this.save();
    return c;
  }

  async deleteCustomer(id) {
    if (this.data.tours.some((t) => t.customerId === id)) {
      throw new ValidationError('Kunden har ture og kan ikke slettes');
    }
    const before = this.data.customers.length;
    this.data.customers = this.data.customers.filter((c) => c.id !== id);
    if (this.data.customers.length === before) return false;
    await this.save();
    return true;
  }

  async addTour(input) {
    const t = { id: randomUUID(), ...cleanTour(input, this.data), invoiceRef: null, invoicedAt: null, createdAt: new Date().toISOString() };
    this.data.tours.push(t);
    await this.save();
    return t;
  }

  async updateTour(id, input) {
    const t = this.tour(id);
    if (!t) return null;
    Object.assign(t, cleanTour({ ...t, ...input }, this.data));
    await this.save();
    return t;
  }

  async deleteTour(id) {
    const before = this.data.tours.length;
    this.data.tours = this.data.tours.filter((t) => t.id !== id);
    if (this.data.tours.length === before) return false;
    await this.save();
    return true;
  }

  async markInvoiced(ids, { invoiceRef = null, numinaInvoiceId = null } = {}) {
    const now = new Date().toISOString();
    for (const id of ids) {
      const t = this.tour(id);
      if (t) Object.assign(t, { status: 'faktureret', invoiceRef, numinaInvoiceId, invoicedAt: now });
    }
    await this.save();
  }

  async setStatus(ids, status) {
    for (const id of ids) {
      const t = this.tour(id);
      if (t) t.status = status;
    }
    await this.save();
  }

  async setNuminaContact(customerId, numinaContactId) {
    const c = this.customer(customerId);
    if (c && c.numinaContactId !== numinaContactId) {
      c.numinaContactId = numinaContactId;
      await this.save();
    }
  }

  async updateSync(patch) {
    Object.assign(this.data.sync, patch);
    await this.save();
  }

  async updateSettings(input) {
    const s = this.data.settings;
    const nu = input.numina ?? {};
    const num = (v) => (v === '' || v == null ? null : Number.isInteger(Number(v)) ? Number(v) : null);
    const days = num(input.paymentDays);
    if (days == null || days < 0 || days > 365) throw new ValidationError('Betalingsfrist skal være 0-365 dage');
    Object.assign(s, {
      businessName: str(input.businessName, 100) || 'YourGuide',
      senderName: str(input.senderName, 100),
      phone: str(input.phone, 60),
      email: str(input.email, 200),
      paymentDays: days,
      invoiceMemo: str(input.invoiceMemo, 2000),
      numina: {
        salesAccountNumber: num(nu.salesAccountNumber),
        vatCode: str(nu.vatCode, 20) || null,
        bankAccountId: str(nu.bankAccountId, 60) || null,
        mode: ['send', 'book', 'draft'].includes(nu.mode) ? nu.mode : 'send',
      },
    });
    await this.save();
    return s;
  }

  async rotateIcsToken() {
    this.data.secrets.icsToken = randomBytes(24).toString('hex');
    await this.save();
    return this.data.secrets.icsToken;
  }
}
