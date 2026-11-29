// Hele API'et som én fetch-handler: kaldes fra Cloudflare Pages Functions og fra tests.
import { Repo } from './db.js';
import { ValidationError, INVOICEABLE, cleanSettings, cphDate, cphHour } from './model.js';
import { Google, GoogleError } from './google.js';
import { Numina, NuminaError, invoiceLines, invoiceMemo, invoiceKey, addDays, isPaid } from './numina.js';
import { buildCalendar } from './ics.js';
import { startLogin, finishLogin, googleLogin, logoutCookie, sessionUser, safeEqual, GOOGLE_DOMAIN } from './auth.js';
import { syncTour, conflicts, resyncAll } from './calendar.js';
import { NOTIFY_TYPES, getPrefs, setPrefs, notify, nextNotification, subscribe, unsubscribe, deviceCount, scheduled } from './notify.js';
import { scanInbox } from './inbox.js';
import { runArchive } from './archive.js';
import { runImport } from './bilagImport.js';
import { receiveBilag, bookBilag, runBilag, monthlyReport, fileFromNumina, MIME, MAX_BYTES } from './bilag.js';

const PAYMENT_SYNC_MS = 6 * 3600 * 1000;
const LOCKED = ['faktureret', 'betalt'];
const deliveryFor = (customer) => (customer.ean ? { e_invoice: { number: customer.ean, save_to_contact: true } } : { email: {} });

export class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

const json = (status, body, headers = {}) => new Response(JSON.stringify(body), {
  status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...headers },
});

async function readJson(req) {
  if (!/^application\/json/.test(req.headers.get('content-type') ?? '')) throw new HttpError(415, 'Forventede JSON');
  const text = await req.text();
  if (text.length > 1_000_000) throw new HttpError(413, 'For stor forespørgsel');
  try { return JSON.parse(text || '{}'); } catch { throw new HttpError(400, 'Ugyldig JSON'); }
}

// Google-klienten genbruges mellem kald i samme isolat, så adgangstokens caches.
let googleCache = { key: null, client: null };
function googleFor(env) {
  if (!env.GOOGLE_SA_JSON) return null;
  if (googleCache.key !== env.GOOGLE_SA_JSON) googleCache = { key: env.GOOGLE_SA_JSON, client: new Google(env.GOOGLE_SA_JSON) };
  return googleCache.client;
}

export function context(env, now = () => new Date()) {
  const repo = new Repo(env.DB);
  const google = googleFor(env);
  const numina = env.NUMINA_API_KEY ? new Numina({ apiKey: env.NUMINA_API_KEY }) : null;
  const cal = { google: env.MAILBOX ? google : null, repo, mailbox: env.MAILBOX, appUrl: env.APP_URL };
  return { env, repo, google, numina, cal, now };
}

const requireNumina = (ctx) => {
  if (!ctx.numina) throw new HttpError(400, 'Numina er ikke sat op');
  return ctx.numina;
};

// ---------------- Fakturering og betalinger ----------------

async function createInvoice(ctx, body) {
  const { repo } = ctx;
  const ids = Array.isArray(body.tourIds) ? [...new Set(body.tourIds)] : [];
  const tours = await Promise.all(ids.map((id) => repo.tour(id)));
  if (!tours.length || tours.some((t) => !t)) throw new HttpError(400, 'Vælg mindst én tur');
  if (tours.some((t) => !INVOICEABLE.includes(t.status))) throw new HttpError(400, 'Kun bekræftede eller gennemførte ture kan faktureres');
  if (new Set(tours.map((t) => t.customerId)).size > 1) throw new HttpError(400, 'Turene skal høre til samme kunde');
  tours.sort((a, b) => (a.date + a.start).localeCompare(b.date + b.start));
  const stamp = new Date().toISOString();

  if (body.manual) {
    for (const t of tours) await repo.saveTour({ ...t, status: 'faktureret', invoiceRef: null, numinaInvoiceId: null, invoicedAt: stamp });
    return { invoiceRef: null };
  }

  const api = requireNumina(ctx);
  const s = await repo.settings();
  const customer = await repo.customer(tours[0].customerId);
  if (!s.numina.salesAccountNumber) throw new HttpError(400, 'Vælg salgskonto under Opsætning');
  const mode = s.numina.mode;
  if (mode === 'send' && !customer.email && !customer.ean) throw new HttpError(400, `${customer.name} mangler e-mail eller EAN-nummer`);

  const contactId = await api.ensureContact(customer);
  await repo.setNuminaContact(customer.id, contactId);

  const issueDate = cphDate(ctx.now());
  const refs = [...new Set(tours.map((t) => t.reference).filter(Boolean))].join(', ').slice(0, 200);
  const invoiceBody = {
    contact_id: contactId,
    issue_date: issueDate,
    due_date: addDays(issueDate, customer.paymentDays ?? s.paymentDays),
    currency: customer.currency || 'DKK',
    sales_account_number: s.numina.salesAccountNumber,
    // null betyder ingen moms; det skal sendes eksplicit, ellers bruges kontoens standardkode.
    items: tours.flatMap((t) => invoiceLines(t)).map((l) => ({ ...l, vat_code: s.numina.vatCode })),
    memo: invoiceMemo(tours, { guideName: s.senderName, extra: s.invoiceMemo }),
    ...(refs ? { order_reference: refs } : {}),
    ...(s.numina.bankAccountId ? { bank_account_id: s.numina.bankAccountId } : {}),
    book: mode !== 'draft',
    ...(mode === 'send' ? { delivery: deliveryFor(customer) } : {}),
  };
  const invoice = await api.createInvoice(invoiceBody, await invoiceKey(ids, invoiceBody));

  const invoiceRef = invoice.invoice_number ? `Faktura ${invoice.invoice_number}` : 'Kladde i Numina';
  for (const t of tours) await repo.saveTour({ ...t, status: 'faktureret', invoiceRef, numinaInvoiceId: invoice.id, invoicedAt: stamp });
  const sendFailed = mode === 'send' && (invoice.delivery_status === 'failed' || invoice.e_invoice_status === 'failed');
  return { invoiceRef, warning: sendFailed ? `${invoiceRef} er bogført, men afsendelsen fejlede. Send den igen fra Numina.` : null };
}

// ---------------- Fakturerede ture ----------------

async function toursOnInvoice(repo, invoiceId) {
  return (await repo.tours()).filter((t) => t.numinaInvoiceId === invoiceId);
}

async function unlockTours(repo, tours, note) {
  for (const t of tours) {
    await repo.saveTour({
      ...t, status: 'gennemfoert', invoiceRef: null, numinaInvoiceId: null, invoicedAt: null,
      invoiceHistory: [...(t.invoiceHistory ?? []), { ...note, ref: t.invoiceRef, at: new Date().toISOString() }],
    });
  }
}

async function invoiceDetails(ctx, invoiceId) {
  const inv = await requireNumina(ctx).getInvoice(invoiceId);
  const pick = (o, keys) => Object.fromEntries(keys.map((k) => [k, o[k] ?? null]));
  return {
    ...pick(inv, ['id', 'invoice_number', 'type', 'status', 'payment_state', 'is_overdue', 'issue_date', 'due_date', 'currency', 'subtotal', 'vat', 'total', 'outstanding_balance', 'delivery_status', 'e_invoice_status', 'memo', 'order_reference']),
    items: (inv.items ?? []).map((l) => pick(l, ['description', 'quantity', 'unit_price'])),
    tours: (await toursOnInvoice(ctx.repo, invoiceId)).map((t) => ({ id: t.id, title: t.title, date: t.date })),
  };
}

async function invoiceAction(ctx, invoiceId, action) {
  const { repo } = ctx;
  const tours = await toursOnInvoice(repo, invoiceId);
  if (!tours.length) throw new HttpError(404, 'Ingen ture på denne faktura');
  if (action === 'paid') {
    for (const t of tours) await repo.saveTour({ ...t, status: 'betalt' });
    return { ok: true };
  }
  const api = requireNumina(ctx);
  const customer = await repo.customer(tours[0].customerId);
  const s = await repo.settings();
  if (action === 'send') {
    const r = await api.sendInvoice(invoiceId, deliveryFor(customer));
    return { ok: true, delivery_status: r.delivery_status ?? null };
  }
  if (action === 'credit') {
    const cn = await api.creditInvoice(invoiceId, { delivery: s.numina.mode === 'send' ? deliveryFor(customer) : undefined });
    await unlockTours(repo, tours, { action: 'krediteret', creditNote: cn.invoice_number ?? cn.id });
    return { ok: true, creditNote: cn.invoice_number ?? null };
  }
  if (action === 'delete-draft') {
    await api.deleteDraft(invoiceId);
    await unlockTours(repo, tours, { action: 'kladde slettet' });
    return { ok: true };
  }
  throw new HttpError(404, 'Findes ikke');
}

async function syncPayments(ctx) {
  const { repo } = ctx;
  const api = requireNumina(ctx);
  const pending = (await repo.toursByStatus('faktureret')).filter((t) => t.numinaInvoiceId);
  const byInvoice = new Map();
  for (const t of pending) byInvoice.set(t.numinaInvoiceId, [...(byInvoice.get(t.numinaInvoiceId) ?? []), t]);
  let paid = 0;
  const errors = [];
  for (const [invoiceId, tours] of byInvoice) {
    try {
      const inv = await api.getInvoice(invoiceId);
      const who = (await ctx.repo.customer(tours[0].customerId))?.name ?? '';
      const label = inv.invoice_number ? `Faktura ${inv.invoice_number}` : 'Faktura';
      if (isPaid(inv)) await notify(ctx, { type: 'betaling', title: `Betalt: ${label}`, body: who, url: `/#tur=${tours[0].id}`, key: `betalt:${invoiceId}` });
      else if (inv.is_overdue) await notify(ctx, { type: 'forfalden', title: `Forfalden: ${label}`, body: `${who} · forfald ${inv.due_date ?? ''}`, url: `/#tur=${tours[0].id}`, key: `forfalden:${invoiceId}` });
      const ref = inv.invoice_number ? `Faktura ${inv.invoice_number}` : null;
      for (const t of tours) {
        const next = { ...t, ...(ref ? { invoiceRef: ref } : {}), ...(isPaid(inv) ? { status: 'betalt' } : {}) };
        if (next.status !== t.status || next.invoiceRef !== t.invoiceRef) await repo.saveTour(next);
      }
      if (isPaid(inv)) paid += tours.length;
    } catch (err) {
      errors.push(err.message);
    }
  }
  await repo.updateSync({ lastPaymentSync: ctx.now().toISOString(), lastError: errors[0] ?? null });
  return { checked: byInvoice.size, paid, errors };
}

async function importCustomers(ctx) {
  const { repo } = ctx;
  const known = new Set((await repo.customers()).map((c) => c.numinaContactId).filter(Boolean));
  let added = 0;
  for (const c of await requireNumina(ctx).customers()) {
    if (known.has(c.numinaContactId) || !c.name) continue;
    const { numinaContactId, ...fields } = c;
    await repo.addCustomer(fields, { numinaContactId });
    added += 1;
  }
  return { added };
}

async function archive(ctx) {
  if (!ctx.google || !ctx.env.MAILBOX) throw new HttpError(400, 'Google er ikke sat op');
  const info = await runArchive({ env: ctx.env, repo: ctx.repo, google: ctx.google, numina: ctx.numina, today: cphDate(ctx.now()) });
  await ctx.repo.updateSync({ lastArchive: ctx.now().toISOString(), archiveInfo: info });
  return info;
}

async function inbox(ctx) {
  if (!ctx.google || !ctx.env.MAILBOX) throw new HttpError(400, 'Google er ikke sat op');
  const info = await scanInbox({
    env: ctx.env, repo: ctx.repo, google: ctx.google,
    onTour: async (t) => {
      await syncTour(ctx.cal, t);
      const c = await ctx.repo.customer(t.customerId);
      await notify(ctx, { type: 'ny_forespoergsel', title: `Ny forespørgsel: ${t.title}`, body: [c?.name, t.date, t.pax && `${t.pax} pers.`].filter(Boolean).join(' · '), url: `/#tur=${t.id}`, key: `ny:${t.id}` });
    },
  });
  await ctx.repo.updateSync({ lastInboxScan: ctx.now().toISOString(), inboxInfo: info });
  return info;
}

// Kaldes af cron-workeren hvert kvarter.
export async function cron(ctx) {
  const out = {};
  const sync = await ctx.repo.sync();
  const t = ctx.now();
  const step = async (name, fn) => {
    try { out[name] = await fn(); } catch (err) {
      out[name] = { error: err.message };
      await ctx.repo.updateSync({ lastError: `${name}: ${err.message}` });
      await notify(ctx, { type: 'fejl', title: `YourGuide: fejl i ${name}`, body: err.message.slice(0, 200), url: '/', key: `fejl:${name}:${cphDate(t)}` }).catch(() => {});
    }
  };
  if (ctx.google && ctx.env.MAILBOX) await step('inbox', () => inbox(ctx));
  if (ctx.numina && (!sync.lastPaymentSync || t - new Date(sync.lastPaymentSync) >= PAYMENT_SYNC_MS)) await step('payments', () => syncPayments(ctx));
  const archivedToday = sync.lastArchive && cphDate(new Date(sync.lastArchive)) === cphDate(t);
  if (ctx.google && ctx.env.MAILBOX && !archivedToday && cphHour(t) >= 2) await step('archive', () => archive(ctx));
  if (ctx.numina) await step('bilagimport', () => runImport(ctx));
  if (ctx.numina) await step('bilag', () => runBilag(ctx));
  await step('bilagsliste', () => monthlyReport(ctx));
  await step('notify', () => scheduled(ctx));
  return out;
}

// ---------------- Router ----------------

async function state(ctx, user) {
  const { repo, env } = ctx;
  return {
    user,
    customers: await repo.customers(),
    tours: await repo.tours(),
    settings: await repo.settings(),
    sync: await repo.sync(),
    mails: await repo.openMails(),
    bilag: await repo.bilagList({ limit: 150 }),
    icsToken: await repo.icsToken(),
    prefs: await getPrefs(repo, user),
    notifyTypes: Object.fromEntries(Object.entries(NOTIFY_TYPES).map(([k, v]) => [k, v.label])),
    pushDevices: await deviceCount(repo.db, user),
    vapidPublicKey: env.VAPID_PUBLIC_KEY ?? null,
    mailbox: env.MAILBOX ?? null,
    numinaConfigured: Boolean(ctx.numina),
    googleConfigured: Boolean(ctx.google && env.MAILBOX),
    aiConfigured: Boolean(env.ANTHROPIC_API_KEY),
  };
}

async function api(ctx, req, url) {
  const { repo, env } = ctx;
  const parts = url.pathname.split('/').filter(Boolean); // ['api', resource, id, action]
  const [, resource, id, action] = parts;
  const method = req.method;
  const secure = url.protocol === 'https:';

  if (resource === 'cron' && method === 'POST') {
    if (!env.CRON_KEY || !(await safeEqual(req.headers.get('x-cron-key') ?? '', env.CRON_KEY))) throw new HttpError(401, 'Forkert nøgle');
    return json(200, await cron(ctx));
  }
  if (resource === 'auth' && id === 'config' && method === 'GET') {
    return json(200, { googleClientId: env.GOOGLE_CLIENT_ID || null, googleDomain: GOOGLE_DOMAIN });
  }
  if (resource === 'auth' && id === 'google' && method === 'POST') {
    const body = await readJson(req);
    const cookie = await googleLogin({ env, credential: body.credential, nonce: body.nonce, secure });
    if (!cookie) throw new HttpError(401, 'Google-login kunne ikke bekræftes. Brug en @yourguide.dk-konto med adgang.');
    return json(200, { ok: true }, { 'Set-Cookie': cookie });
  }
  if (resource === 'login' && method === 'POST') {
    const body = await readJson(req);
    if (body.code == null) {
      await startLogin({ env, repo, google: ctx.google, email: body.email });
      return json(200, { ok: true });
    }
    const cookie = await finishLogin({ env, repo, email: body.email, code: body.code, secure });
    if (!cookie) throw new HttpError(401, 'Forkert eller udløbet kode');
    return json(200, { ok: true }, { 'Set-Cookie': cookie });
  }

  const user = await sessionUser(env, req.headers.get('cookie'));
  if (!user) throw new HttpError(401, 'Log ind');
  if (resource === 'logout' && method === 'POST') return json(200, { ok: true }, { 'Set-Cookie': logoutCookie() });
  if (resource === 'state' && method === 'GET') return json(200, await state(ctx, user));
  if (resource === 'prefs' && method === 'PUT') return json(200, await setPrefs(repo, user, await readJson(req)));
  if (resource === 'push') {
    if (id === 'next' && method === 'GET') return json(200, (await nextNotification(repo.db, user)) ?? { title: 'YourGuide', body: 'Der er nyt i appen.', url: '/' });
    if (id === 'subscribe' && (method === 'POST' || method === 'DELETE')) {
      const { endpoint } = await readJson(req);
      if (!/^https:\/\//.test(endpoint ?? '')) throw new HttpError(400, 'Ugyldigt abonnement');
      if (method === 'POST') await subscribe(repo.db, user, endpoint); else await unsubscribe(repo.db, user, endpoint);
      return json(200, { devices: await deviceCount(repo.db, user) });
    }
    if (id === 'test' && method === 'POST') {
      const r = await notify(ctx, { type: 'test', title: 'Test fra YourGuide', body: 'Notifikationer virker på denne enhed.', url: '/', users: [user], force: true });
      return json(200, r);
    }
  }
  if (resource === 'calendar' && id === 'resync' && method === 'POST') return json(200, await resyncAll(ctx.cal));

  if (resource === 'customers') {
    if (method === 'POST' && !id) return json(201, await repo.addCustomer(await readJson(req)));
    if (method === 'PUT' && id) {
      const c = await repo.updateCustomer(id, await readJson(req));
      if (!c) throw new HttpError(404, 'Findes ikke');
      return json(200, c);
    }
    if (method === 'DELETE' && id) {
      if (!(await repo.deleteCustomer(id))) throw new HttpError(404, 'Findes ikke');
      return json(200, { ok: true });
    }
  }

  if (resource === 'tours') {
    if (method === 'POST' && !id) {
      const t = await repo.addTour(await readJson(req));
      await syncTour(ctx.cal, t);
      return json(201, t);
    }
    if (method === 'PUT' && id && !action) {
      const input = await readJson(req);
      const current = await repo.tour(id);
      if (!current) throw new HttpError(404, 'Findes ikke');
      if (LOCKED.includes(current.status)) {
        // En faktureret tur rettes med en kreditnota. Her må kun noter og "betalt" ændres.
        const status = input.status ?? current.status;
        const statusOk = status === current.status || (current.status === 'faktureret' && status === 'betalt');
        const other = Object.keys(input).filter((k) => !['notes', 'status'].includes(k) && JSON.stringify(input[k] ?? '') !== JSON.stringify(current[k] ?? ''));
        if (!statusOk || other.length) throw new HttpError(409, 'Turen er faktureret. Kreditér fakturaen for at rette den.');
        return json(200, await repo.saveTour({ ...current, status, notes: input.notes != null ? String(input.notes).slice(0, 4000) : current.notes }));
      }
      const t = await repo.updateTour(id, input);
      if (!t) throw new HttpError(404, 'Findes ikke');
      await syncTour(ctx.cal, t);
      return json(200, t);
    }
    if (method === 'DELETE' && id) {
      const t = await repo.tour(id);
      if (t && LOCKED.includes(t.status)) throw new HttpError(409, 'En faktureret tur kan ikke slettes. Kreditér fakturaen først.');
      if (!t || !(await repo.deleteTour(id))) throw new HttpError(404, 'Findes ikke');
      await syncTour(ctx.cal, t, { deleted: true });
      return json(200, { ok: true });
    }
    if (method === 'POST' && id && action === 'unlock') {
      // Kun for ture, der er markeret som faktureret manuelt (ingen faktura i Numina).
      const t = await repo.tour(id);
      if (!t) throw new HttpError(404, 'Findes ikke');
      if (t.status !== 'faktureret' || t.numinaInvoiceId) throw new HttpError(409, 'Turen har en faktura i Numina. Kreditér den i stedet.');
      await unlockTours(repo, [t], { action: 'manuel markering fortrudt' });
      return json(200, { ok: true });
    }
    if (method === 'POST' && id && action === 'draft') {
      if (!ctx.google || !env.MAILBOX) throw new HttpError(400, 'Gmail er ikke sat op');
      const t = await repo.tour(id);
      if (!t) throw new HttpError(404, 'Findes ikke');
      const b = await readJson(req);
      if (!b.to) throw new HttpError(400, 'Kunden har ingen e-mail');
      const draft = await ctx.google.createDraft(env.MAILBOX, {
        from: env.MAILBOX, to: String(b.to), subject: String(b.subject ?? ''), text: String(b.text ?? ''),
        inReplyTo: t.source?.messageIdHeader ?? null,
      }, t.source?.threadId);
      return json(200, { draftId: draft.id, url: `https://mail.google.com/mail/u/${encodeURIComponent(env.MAILBOX)}/#drafts` });
    }
  }

  if (resource === 'conflicts' && method === 'GET') {
    const date = url.searchParams.get('date') ?? '';
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new HttpError(400, 'Ugyldig dato');
    return json(200, await conflicts(ctx.cal, {
      date, start: url.searchParams.get('start') || '', end: url.searchParams.get('end') || '', excludeTourId: url.searchParams.get('exclude'),
    }));
  }

  if (resource === 'mails' && id && method === 'POST' && action === 'ignore') {
    await repo.setMailKind(id, 'ignoreret');
    return json(200, { ok: true });
  }
  if (resource === 'mails' && id && method === 'POST' && action === 'linked') {
    const { tourId } = await readJson(req);
    const m = await repo.mail(id);
    if (!m || !(await repo.tour(tourId))) throw new HttpError(404, 'Findes ikke');
    await repo.patchTour(tourId, { source: { type: 'mail', mailId: m.id, threadId: m.thread_id, messageIdHeader: m.message_id_header, from: m.from_addr, subject: m.subject } });
    await repo.setMailKind(id, 'forespoergsel', tourId);
    return json(200, { ok: true });
  }

  if (resource === 'invoices' && method === 'POST' && !id) return json(200, await createInvoice(ctx, await readJson(req)));
  if (resource === 'invoices' && id && method === 'GET' && !action) return json(200, await invoiceDetails(ctx, id));
  if (resource === 'invoices' && id && method === 'GET' && action === 'pdf') {
    if (!(await toursOnInvoice(repo, id)).length) throw new HttpError(404, 'Findes ikke');
    const pdf = await requireNumina(ctx).binary(`/v1/invoices/${encodeURIComponent(id)}/pdf`);
    return new Response(pdf, { headers: { 'Content-Type': 'application/pdf', 'Content-Disposition': 'inline; filename="faktura.pdf"', 'Cache-Control': 'no-store' } });
  }
  if (resource === 'invoices' && id && method === 'POST' && ['send', 'credit', 'delete-draft', 'paid'].includes(action)) {
    return json(200, await invoiceAction(ctx, id, action));
  }
  if (resource === 'settings' && method === 'PUT') {
    const input = await readJson(req);
    const cur = await repo.settings();
    return json(200, await repo.kvSet('settings', cleanSettings({ ...cur, ...input, bilag: { ...cur.bilag, ...input.bilag } })));
  }
  if (resource === 'bilag') {
    const out = await bilagRoute(ctx, req, user, id, action);
    return out instanceof Response ? out : json(200, out);
  }
  if (resource === 'ics-token' && method === 'POST') return json(200, { icsToken: await repo.rotateIcsToken() });
  if (resource === 'inbox' && method === 'POST') return json(200, await inbox(ctx));
  if (resource === 'archive' && method === 'POST') return json(200, await archive(ctx));
  if (resource === 'numina' && !action) {
    if (id === 'options' && method === 'GET') return json(200, await requireNumina(ctx).options());
    if (id === 'import-customers' && method === 'POST') return json(200, await importCustomers(ctx));
    if (id === 'sync' && method === 'POST') return json(200, await syncPayments(ctx));
  }
  throw new HttpError(404, 'Findes ikke');
}

// ---------------- Bilag ----------------

const BILAG_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

async function bilagRoute(ctx, req, user, id, action) {
  const { repo } = ctx;
  const method = req.method;
  if (!id && method === 'GET') return { bilag: await repo.bilagList({ limit: 150 }) };
  if (!id && method === 'POST') {
    requireNumina(ctx);
    const bid = (req.headers.get('x-bilag-id') ?? '').toLowerCase();
    if (!BILAG_ID.test(bid)) throw new HttpError(400, 'Mangler bilags-id');
    const mime = (req.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
    if (!MIME[mime]) throw new HttpError(415, 'Kun billeder (JPG, PNG) og PDF');
    const data = new Uint8Array(await req.arrayBuffer());
    if (!data.length) throw new HttpError(400, 'Tom fil');
    if (data.length > MAX_BYTES) throw new HttpError(413, 'Filen er større end 10 MB');
    return receiveBilag(ctx, { id: bid, data, mime, paid: req.headers.get('x-paid'), user });
  }
  if (id === 'import' && method === 'POST') {
    requireNumina(ctx);
    const imported = await runImport(ctx);
    return { imported, booking: await runBilag(ctx) };
  }
  const b = id && (await repo.bilag(id));
  if (!b) throw new HttpError(404, 'Bilaget findes ikke');
  const editable = ['gemt', 'kladde'].includes(b.status);
  if (action === 'file' && method === 'GET') {
    if (!b.numina_attachment_id) throw new HttpError(404, 'Filen er ikke gemt endnu');
    const data = await fileFromNumina(requireNumina(ctx), b.numina_attachment_id);
    return new Response(data, { headers: { 'Content-Type': b.mime, 'Content-Disposition': 'inline', 'Cache-Control': 'private, max-age=3600', 'X-Content-Type-Options': 'nosniff' } });
  }
  if (!action && method === 'PUT') {
    if (!editable) throw new HttpError(409, 'Bilaget er bogført eller ikke læst og kan ikke rettes her');
    const body = await readJson(req);
    const accounts = (await repo.settings()).bilag.accounts;
    const account = body.account == null ? b.data.account : Number(body.account);
    if (account != null && !accounts.some((a) => a.number === account)) throw new HttpError(400, 'Ukendt konto');
    const tourId = body.tourId === undefined ? b.data.tourId : body.tourId || null;
    if (tourId && !(await repo.tour(tourId))) throw new HttpError(400, 'Turen findes ikke');
    return repo.updateBilag(b.id, { paid: body.paid === undefined ? b.paid : body.paid === 'privat' ? 'privat' : 'bank', data: { account, tourId } });
  }
  if (action === 'book' && method === 'POST') {
    if (!editable) throw new HttpError(409, 'Bilaget kan ikke bogføres');
    requireNumina(ctx);
    const out = await bookBilag(ctx, { ...b, status: 'kladde' }, { manual: true });
    if (out.status === 'kladde' && out.data.reason) throw new HttpError(409, out.data.reason);
    return out;
  }
  if (action === 'discard' && method === 'POST') {
    if (!['ulaeselig', 'kladde', 'gemt', 'modtaget'].includes(b.status)) throw new HttpError(409, 'Bogførte bilag kan ikke kasseres');
    return repo.updateBilag(b.id, { status: 'kasseret', data: { discardedBy: user } });
  }
  throw new HttpError(404, 'Findes ikke');
}

async function ics(ctx, url) {
  const m = /^\/cal\/([0-9a-f]+)\.ics$/.exec(url.pathname);
  if (!m || !(await safeEqual(m[1], await ctx.repo.icsToken()))) throw new HttpError(404, 'Findes ikke');
  const body = buildCalendar({ tours: await ctx.repo.tours(), customers: await ctx.repo.customers(), businessName: (await ctx.repo.settings()).businessName, appUrl: ctx.env.APP_URL });
  return new Response(body, { headers: { 'Content-Type': 'text/calendar; charset=utf-8', 'Cache-Control': 'no-store' } });
}

export async function handle(req, env, now) {
  const ctx = context(env, now);
  const url = new URL(req.url);
  try {
    if (url.pathname.startsWith('/cal/') && req.method === 'GET') return await ics(ctx, url);
    if (url.pathname.startsWith('/api/')) return await api(ctx, req, url);
    throw new HttpError(404, 'Findes ikke');
  } catch (err) {
    if (err instanceof HttpError) return json(err.status, { error: err.message });
    if (err instanceof ValidationError) return json(400, { error: err.message });
    if (err instanceof NuminaError) return json(err.status && err.status < 500 ? 400 : 502, { error: err.message });
    if (err instanceof GoogleError) return json(502, { error: err.message });
    console.error(err);
    return json(500, { error: 'Intern fejl' });
  }
}
