import http from 'node:http';
import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { Store, ValidationError } from './lib/store.js';
import { Auth, safeEqual } from './lib/auth.js';
import { buildCalendar } from './lib/ics.js';
import { Numina, NuminaError, invoiceLine, invoiceKey, addDays, isPaid } from './lib/numina.js';
import { runArchive, zipDirectory } from './lib/archive.js';
import { mkdir, copyFile } from 'node:fs/promises';

const PUBLIC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'public');
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.json': 'application/json' };
const INVOICEABLE = ['bekraeftet', 'gennemfoert'];

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

async function readJson(req) {
  if (!/^application\/json/.test(req.headers['content-type'] ?? '')) throw new HttpError(415, 'Forventede JSON');
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 1_000_000) throw new HttpError(413, 'For stor forespørgsel');
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { throw new HttpError(400, 'Ugyldig JSON'); }
}

// Dato i dansk tid som ÅÅÅÅ-MM-DD.
export const cphDate = (d) => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Copenhagen' }).format(d);
const cphHour = (d) => Number(new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Copenhagen', hour: '2-digit', hourCycle: 'h23' }).format(d));
const PAYMENT_SYNC_MS = 6 * 3600 * 1000;

export async function createApp({ dataDir, password, numina = null, now = () => new Date() }) {
  const store = await new Store(dataDir).load();
  const auth = new Auth({ password, secret: store.data.secrets.sessionSecret });

  const send = (res, status, body, headers = {}) => {
    const payload = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body);
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...headers });
    res.end(payload);
  };

  const state = () => ({
    customers: store.data.customers,
    tours: store.data.tours,
    settings: store.data.settings,
    icsToken: store.data.secrets.icsToken,
    numinaConfigured: Boolean(numina),
    sync: store.data.sync,
  });

  const requireNumina = () => {
    if (!numina) throw new HttpError(400, 'Numina er ikke sat op');
    return numina;
  };

  async function createInvoice(body) {
    const ids = Array.isArray(body.tourIds) ? [...new Set(body.tourIds)] : [];
    const tours = ids.map((id) => store.tour(id));
    if (!tours.length || tours.some((t) => !t)) throw new HttpError(400, 'Vælg mindst én tur');
    if (tours.some((t) => !INVOICEABLE.includes(t.status))) throw new HttpError(400, 'Kun bekræftede eller gennemførte ture kan faktureres');
    if (new Set(tours.map((t) => t.customerId)).size > 1) throw new HttpError(400, 'Turene skal høre til samme kunde');
    tours.sort((a, b) => (a.date + a.start).localeCompare(b.date + b.start));

    if (body.manual) {
      await store.markInvoiced(ids);
      return { invoiceRef: null };
    }

    const api = requireNumina();
    const s = store.data.settings;
    const customer = store.customer(tours[0].customerId);
    if (!s.numina.salesAccountNumber) throw new HttpError(400, 'Vælg salgskonto under Opsætning');
    const mode = s.numina.mode;
    if (mode === 'send' && !customer.email && !customer.ean) throw new HttpError(400, `${customer.name} mangler e-mail eller EAN-nummer`);

    const contactId = await api.ensureContact(customer);
    await store.setNuminaContact(customer.id, contactId);

    const issueDate = cphDate(now());
    const refs = [...new Set(tours.map((t) => t.reference).filter(Boolean))].join(', ').slice(0, 200);
    const invoice = await api.createInvoice({
      contact_id: contactId,
      issue_date: issueDate,
      due_date: addDays(issueDate, customer.paymentDays ?? s.paymentDays),
      currency: customer.currency || 'DKK',
      sales_account_number: s.numina.salesAccountNumber,
      // null betyder ingen moms; det skal sendes eksplicit, ellers bruges kontoens standardkode.
      items: tours.map((t) => ({ ...invoiceLine(t, customer.language), vat_code: s.numina.vatCode })),
      ...(s.invoiceMemo ? { memo: s.invoiceMemo } : {}),
      ...(refs ? { order_reference: refs } : {}),
      ...(s.numina.bankAccountId ? { bank_account_id: s.numina.bankAccountId } : {}),
      book: mode !== 'draft',
      ...(mode === 'send' ? { delivery: customer.ean ? { e_invoice: { number: customer.ean, save_to_contact: true } } : { email: {} } } : {}),
    }, invoiceKey(ids));

    const invoiceRef = invoice.invoice_number ? `Faktura ${invoice.invoice_number}` : 'Kladde i Numina';
    await store.markInvoiced(ids, { invoiceRef, numinaInvoiceId: invoice.id });
    const sendFailed = mode === 'send' && (invoice.delivery_status === 'failed' || invoice.e_invoice_status === 'failed');
    return {
      invoiceRef,
      warning: sendFailed ? `${invoiceRef} er bogført, men afsendelsen fejlede. Send den igen fra Numina.` : null,
    };
  }

  async function importCustomers() {
    const known = new Set(store.data.customers.map((c) => c.numinaContactId).filter(Boolean));
    let added = 0;
    for (const c of await requireNumina().customers()) {
      if (known.has(c.numinaContactId) || !c.name) continue;
      const { numinaContactId, ...fields } = c;
      await store.addCustomer(fields, { numinaContactId });
      added += 1;
    }
    return { added };
  }

  // Henter betalingsstatus fra Numina for fakturerede ture. Numina matcher selv bankens
  // indbetalinger med fakturaerne; her flyttes turene bare til "betalt".
  async function syncPayments() {
    const api = requireNumina();
    const pending = store.data.tours.filter((t) => t.status === 'faktureret' && t.numinaInvoiceId);
    const byInvoice = new Map();
    for (const t of pending) byInvoice.set(t.numinaInvoiceId, [...(byInvoice.get(t.numinaInvoiceId) ?? []), t]);
    let paid = 0;
    const errors = [];
    for (const [invoiceId, tours] of byInvoice) {
      try {
        const inv = await api.getInvoice(invoiceId);
        if (inv.invoice_number && tours.some((t) => t.invoiceRef !== `Faktura ${inv.invoice_number}`)) {
          for (const t of tours) t.invoiceRef = `Faktura ${inv.invoice_number}`;
        }
        if (isPaid(inv)) {
          await store.setStatus(tours.map((t) => t.id), 'betalt');
          paid += tours.length;
        }
      } catch (err) {
        errors.push(err.message);
      }
    }
    await store.updateSync({ lastPaymentSync: now().toISOString(), lastError: errors[0] ?? null });
    return { checked: byInvoice.size, paid, errors };
  }

  async function archive() {
    const info = await runArchive({ numina: requireNumina(), dataDir: store.dir, storeFile: store.file, today: cphDate(now()), timestamp: now() });
    await store.updateSync({ lastArchive: info.tidspunkt, archiveInfo: info });
    return info;
  }

  // Kaldes hver time: betalinger hver 6. time, arkiv én gang i døgnet efter kl. 2.
  let ticking = false;
  async function tick() {
    if (!numina || ticking) return;
    ticking = true;
    try {
      const sync = store.data.sync;
      const t = now();
      if (!sync.lastPaymentSync || t - new Date(sync.lastPaymentSync) >= PAYMENT_SYNC_MS) await syncPayments();
      const archivedToday = sync.lastArchive && cphDate(new Date(sync.lastArchive)) === cphDate(t);
      if (!archivedToday && cphHour(t) >= 2) await archive();
    } catch (err) {
      console.error('Baggrundskørsel fejlede:', err.message);
      await store.updateSync({ lastError: err.message }).catch(() => {});
    } finally {
      ticking = false;
    }
  }

  async function archiveZip() {
    const dir = path.join(store.dir, 'arkiv');
    await mkdir(dir, { recursive: true });
    await copyFile(store.file, path.join(dir, 'turregister.json'));
    return zipDirectory(dir, `yourguide-arkiv-${cphDate(now())}`);
  }

  async function api(req, res, url) {
    const [, , resource, id, action] = url.pathname.split('/');
    const method = req.method;
    const ip = req.socket.remoteAddress ?? '';
    const secure = req.headers['x-forwarded-proto'] === 'https';

    if (resource === 'login' && method === 'POST') {
      if (auth.locked(ip)) throw new HttpError(429, 'For mange forsøg - prøv igen om 15 minutter');
      const cookie = auth.login(ip, (await readJson(req)).password, secure);
      if (!cookie) throw new HttpError(401, 'Forkert adgangskode');
      return send(res, 200, { ok: true }, { 'Set-Cookie': cookie });
    }
    if (!auth.check(req.headers.cookie)) throw new HttpError(401, 'Log ind');
    if (resource === 'logout' && method === 'POST') return send(res, 200, { ok: true }, { 'Set-Cookie': auth.logoutCookie() });
    if (resource === 'state' && method === 'GET') return send(res, 200, state());

    if (resource === 'customers' || resource === 'tours') {
      const kind = resource === 'customers' ? 'Customer' : 'Tour';
      if (method === 'POST' && !id) return send(res, 201, await store[`add${kind}`](await readJson(req)));
      if (method === 'PUT' && id) {
        const updated = await store[`update${kind}`](id, await readJson(req));
        if (!updated) throw new HttpError(404, 'Findes ikke');
        return send(res, 200, updated);
      }
      if (method === 'DELETE' && id) {
        if (!(await store[`delete${kind}`](id))) throw new HttpError(404, 'Findes ikke');
        return send(res, 200, { ok: true });
      }
    }
    if (resource === 'invoices' && method === 'POST') return send(res, 200, await createInvoice(await readJson(req)));
    if (resource === 'settings' && method === 'PUT') return send(res, 200, await store.updateSettings(await readJson(req)));
    if (resource === 'ics-token' && method === 'POST') return send(res, 200, { icsToken: await store.rotateIcsToken() });
    if (resource === 'numina' && !action) {
      if (id === 'options' && method === 'GET') return send(res, 200, await requireNumina().options());
      if (id === 'import-customers' && method === 'POST') return send(res, 200, await importCustomers());
      if (id === 'sync' && method === 'POST') return send(res, 200, await syncPayments());
      if (id === 'archive' && method === 'POST') return send(res, 200, await archive());
    }
    if (resource === 'archive.zip' && method === 'GET') {
      return send(res, 200, await archiveZip(), {
        'Content-Type': 'application/zip',
        'Content-Disposition': `attachment; filename="yourguide-arkiv-${cphDate(now())}.zip"`,
      });
    }
    throw new HttpError(404, 'Findes ikke');
  }

  async function serveStatic(res, pathname) {
    const rel = pathname === '/' ? 'index.html' : pathname.slice(1);
    const file = path.join(PUBLIC_DIR, rel);
    if (!file.startsWith(PUBLIC_DIR + path.sep)) throw new HttpError(404, 'Findes ikke');
    try {
      const body = await readFile(file);
      send(res, 200, body, { 'Content-Type': MIME[path.extname(file)] ?? 'application/octet-stream', 'Cache-Control': 'no-cache' });
    } catch {
      throw new HttpError(404, 'Findes ikke');
    }
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      const cal = /^\/cal\/([0-9a-f]+)\.ics$/.exec(url.pathname);
      if (cal && req.method === 'GET') {
        if (!safeEqual(cal[1], store.data.secrets.icsToken)) throw new HttpError(404, 'Findes ikke');
        const body = buildCalendar({ tours: store.data.tours, customers: store.data.customers, businessName: store.data.settings.businessName });
        return send(res, 200, body, { 'Content-Type': 'text/calendar; charset=utf-8' });
      }
      if (url.pathname.startsWith('/api/')) return await api(req, res, url);
      if (req.method !== 'GET') throw new HttpError(405, 'Ikke tilladt');
      return await serveStatic(res, url.pathname);
    } catch (err) {
      if (err instanceof HttpError) return send(res, err.status, { error: err.message });
      if (err instanceof ValidationError) return send(res, 400, { error: err.message });
      if (err instanceof NuminaError) return send(res, err.status && err.status < 500 ? 400 : 502, { error: err.message });
      console.error(err);
      return send(res, 500, { error: 'Intern fejl' });
    }
  });

  return { server, store, tick, syncPayments, archive };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { APP_PASSWORD, PORT = '3000', DATA_DIR = './data', NUMINA_API_KEY } = process.env;
  if (!APP_PASSWORD || APP_PASSWORD.length < 8) {
    console.error('Sæt APP_PASSWORD (mindst 8 tegn) før start.');
    process.exit(1);
  }
  const numina = NUMINA_API_KEY ? new Numina({ apiKey: NUMINA_API_KEY }) : null;
  const { server, tick } = await createApp({ dataDir: DATA_DIR, password: APP_PASSWORD, numina });
  server.listen(Number(PORT), () => console.log(`YourGuide kører på port ${PORT}${numina ? ' (Numina tilsluttet)' : ''}`));
  if (numina) {
    setTimeout(tick, 60 * 1000);
    setInterval(tick, 3600 * 1000);
  }
}
