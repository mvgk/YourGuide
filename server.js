import http from 'node:http';
import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { Store, ValidationError } from './lib/store.js';
import { Auth, safeEqual } from './lib/auth.js';
import { buildCalendar } from './lib/ics.js';
import { Economic, EconomicError, invoiceLine } from './lib/economic.js';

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

export async function createApp({ dataDir, password, economic = null }) {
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
    economicConfigured: Boolean(economic),
  });

  async function createInvoice(body) {
    const ids = Array.isArray(body.tourIds) ? [...new Set(body.tourIds)] : [];
    const tours = ids.map((id) => store.tour(id));
    if (!tours.length || tours.some((t) => !t)) throw new HttpError(400, 'Vælg mindst én tur');
    if (tours.some((t) => !INVOICEABLE.includes(t.status))) throw new HttpError(400, 'Kun bekræftede eller gennemførte ture kan faktureres');
    if (new Set(tours.map((t) => t.customerId)).size > 1) throw new HttpError(400, 'Turene skal høre til samme kunde');
    tours.sort((a, b) => (a.date + a.start).localeCompare(b.date + b.start));

    let invoiceRef = null;
    if (!body.manual) {
      if (!economic) throw new HttpError(400, 'e-conomic er ikke sat op');
      const customer = store.customer(tours[0].customerId);
      if (!customer.economicCustomerNumber) throw new HttpError(400, `${customer.name} mangler e-conomic kundenummer`);
      const draftNumber = await economic.createDraft({
        customerNumber: customer.economicCustomerNumber,
        date: new Date().toISOString().slice(0, 10),
        reference: [...new Set(tours.map((t) => t.reference).filter(Boolean))].join(', '),
        lines: tours.map(invoiceLine),
        defaults: store.data.settings.economic,
      });
      invoiceRef = `Kladde ${draftNumber}`;
    }
    await store.markInvoiced(ids, invoiceRef);
    return { invoiceRef };
  }

  async function importCustomers() {
    if (!economic) throw new HttpError(400, 'e-conomic er ikke sat op');
    const known = new Set(store.data.customers.map((c) => c.economicCustomerNumber).filter(Boolean));
    let added = 0;
    for (const c of await economic.customers()) {
      if (known.has(c.economicCustomerNumber) || !c.name) continue;
      await store.addCustomer(c);
      added += 1;
    }
    return { added };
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
    if (resource === 'economic' && id === 'options' && method === 'GET') {
      if (!economic) throw new HttpError(400, 'e-conomic er ikke sat op');
      return send(res, 200, await economic.options());
    }
    if (resource === 'economic' && id === 'import-customers' && method === 'POST' && !action) return send(res, 200, await importCustomers());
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
      if (err instanceof EconomicError) return send(res, 502, { error: err.message });
      console.error(err);
      return send(res, 500, { error: 'Intern fejl' });
    }
  });

  return { server, store };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { APP_PASSWORD, PORT = '3000', DATA_DIR = './data', ECONOMIC_APP_SECRET_TOKEN, ECONOMIC_AGREEMENT_GRANT_TOKEN } = process.env;
  if (!APP_PASSWORD || APP_PASSWORD.length < 8) {
    console.error('Sæt APP_PASSWORD (mindst 8 tegn) før start.');
    process.exit(1);
  }
  const economic = ECONOMIC_APP_SECRET_TOKEN && ECONOMIC_AGREEMENT_GRANT_TOKEN
    ? new Economic({ appSecretToken: ECONOMIC_APP_SECRET_TOKEN, agreementGrantToken: ECONOMIC_AGREEMENT_GRANT_TOKEN })
    : null;
  const { server } = await createApp({ dataDir: DATA_DIR, password: APP_PASSWORD, economic });
  server.listen(Number(PORT), () => console.log(`YourGuide kører på port ${PORT}${economic ? ' (e-conomic tilsluttet)' : ''}`));
}
