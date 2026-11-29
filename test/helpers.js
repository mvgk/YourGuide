// Testhjælpere: D1 oven på node:sqlite og en efterlignet omverden (Google, Numina, Claude).
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { generateKeyPairSync } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

export function d1() {
  const db = new DatabaseSync(':memory:');
  for (const f of readdirSync(path.join(root, 'migrations')).sort()) db.exec(readFileSync(path.join(root, 'migrations', f), 'utf8'));
  const norm = (args) => args.map((a) => (a === undefined ? null : a));
  const stmt = (sql, args = []) => ({
    bind: (...a) => stmt(sql, norm(a)),
    first: async () => db.prepare(sql).get(...args) ?? null,
    all: async () => ({ results: db.prepare(sql).all(...args) }),
    run: async () => ({ meta: { changes: Number(db.prepare(sql).run(...args).changes) } }),
  });
  return { prepare: (sql) => stmt(sql), raw: db };
}

export function serviceAccount() {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
  return JSON.stringify({ type: 'service_account', client_email: 'yourguide-app@test.iam.gserviceaccount.com', private_key: privateKey });
}

const b64url = (s) => Buffer.from(s).toString('base64url');
export const decodeRaw = (raw) => Buffer.from(raw, 'base64url').toString('utf8');
export const mimeBody = (raw) => {
  const text = decodeRaw(raw);
  const body = text.split('\r\n\r\n').slice(1).join('\r\n\r\n').replace(/\r\n/g, '');
  return Buffer.from(body, 'base64').toString('utf8');
};

// En lille verden med postkasse, kalendere, Drive, Numina og Claude.
export function world() {
  const w = {
    calls: [],
    inbox: [],          // gmail-beskeder {id, threadId, from, subject, body, date}
    sent: [],
    drafts: [],
    calendars: [{ id: 'primary', summary: 'eva@yourguide.dk' }],
    events: new Map(),  // `${cal}/${id}` -> event
    busy: [],
    drive: new Map(),   // id -> {name, parents, mimeType, data}
    bilagMails: [],
    receipts: new Map(), // filindhold -> bilagsudtræk fra Claude
    fx: { EUR: 7.46 },
    failUpload: false,
    numina: { uploads: [], bank: [], journals: new Map(), paid: false, invoices: [], actions: [], ledger: [{ id: 'le-1', date: '2026-06-20', entry_number: 1, account_number: 1000, text: 'Faktura 1001', amount: -320, currency: 'EUR' }] },
    extractions: new Map(), // mail-id -> booking-udtræk
    failSend: false,
    idTokens: new Map(),
    pushes: [],
  };
  const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  let n = 0;

  w.fetch = async (input, init = {}) => {
    const req = input instanceof Request ? input : null;
    const url = new URL(req ? req.url : String(input));
    const method = (init.method ?? req?.method ?? 'GET').toUpperCase();
    const headers = new Headers(init.headers ?? req?.headers ?? {});
    let bodyText = null;
    let form = null;
    if (init.body instanceof FormData) {
      form = init.body;
      const f = form.get('file');
      form = { file: Buffer.from(await f.arrayBuffer()).toString('latin1'), type: f.type, name: f.name, run_ocr: form.get('run_ocr') };
    } else if (init.body != null) bodyText = typeof init.body === 'string' ? init.body : init.body instanceof URLSearchParams ? init.body.toString() : Buffer.from(init.body).toString('latin1');
    else if (req) bodyText = await req.text();
    const body = (() => { try { return JSON.parse(bodyText); } catch { return null; } })();
    const call = { method, host: url.host, path: url.pathname, query: Object.fromEntries(url.searchParams), headers: Object.fromEntries(headers), body, bodyText, form };
    w.calls.push(call);
    const key = `${method} ${url.host}${url.pathname}`;

    if (url.host === 'push.example' && method === 'POST') {
      w.pushes.push({ path: url.pathname, auth: headers.get('authorization') });
      return new Response(null, { status: url.pathname === '/gone' ? 410 : 201 });
    }
    // ---- Google ----
    if (key === 'GET oauth2.googleapis.com/tokeninfo') {
      const t = w.idTokens?.get(url.searchParams.get('id_token'));
      return t ? json(200, t) : json(400, { error: 'invalid_token' });
    }
    if (key === 'POST oauth2.googleapis.com/token') return json(200, { access_token: `tok-${++n}`, expires_in: 3600 });
    if (url.host === 'gmail.googleapis.com') {
      w.labels ??= [];
      if (url.pathname.endsWith('/labels')) {
        if (method === 'GET') return json(200, { labels: w.labels });
        const l = { id: `lbl-${++n}`, name: body.name, user: url.pathname }; w.labels.push(l); return json(200, l);
      }
      const mod = /\/messages\/([^/]+)\/modify$/.exec(url.pathname);
      if (mod) { const m = w.bilagMails.find((x) => x.id === mod[1]); const names = body.addLabelIds.map((i) => w.labels.find((l) => l.id === i).name); m.labels.push(...names); return json(200, {}); }
      const at = /\/messages\/([^/]+)\/attachments\/([^/]+)$/.exec(url.pathname);
      if (at) { const m = w.bilagMails.find((x) => x.id === at[1]); const f = m.files.find((x) => x.attId === at[2]); return json(200, { data: Buffer.from(f.data, 'latin1').toString('base64url'), size: f.data.length }); }
      if (method === 'GET' && url.pathname.endsWith('/messages') && /bilag/.test(url.searchParams.get('q') ?? '')) {
        w.lastBilagQuery = url.searchParams.get('q');
        const list = w.bilagMails.filter((m) => !m.labels.some((l) => l.startsWith('Bilag/')));
        return json(200, { messages: list.map((m) => ({ id: m.id, threadId: m.id })) });
      }
      const bm = /\/messages\/([^/]+)$/.exec(url.pathname);
      const bmsg = bm && w.bilagMails.find((x) => x.id === decodeURIComponent(bm[1]));
      if (bmsg) {
        return json(200, { id: bmsg.id, threadId: bmsg.id, payload: { mimeType: 'multipart/mixed', headers: [{ name: 'Subject', value: bmsg.subject }, { name: 'From', value: 'shop@example.com' }],
          parts: [{ partId: '0', mimeType: 'text/plain', filename: '', body: { data: b64url('Tak for købet') } },
            ...bmsg.files.map((f, i) => ({ partId: String(i + 1), mimeType: f.mime, filename: f.name, body: { attachmentId: f.attId, size: f.size ?? f.data.length } }))] } });
      }
      if (key.endsWith('/messages/send')) { w.sent.push(body); return json(200, { id: `sent-${++n}` }); }
      if (key.endsWith('/drafts')) { w.drafts.push(body); return json(200, { id: `draft-${++n}` }); }
      if (method === 'GET' && url.pathname.endsWith('/messages')) return json(200, { messages: w.inbox.map((m) => ({ id: m.id, threadId: m.threadId })) });
      const m = /\/messages\/([^/]+)$/.exec(url.pathname);
      if (m) {
        const msg = w.inbox.find((x) => x.id === decodeURIComponent(m[1]));
        return json(200, {
          id: msg.id, threadId: msg.threadId, snippet: msg.body.slice(0, 80), internalDate: String(Date.parse(msg.date)),
          payload: { mimeType: 'multipart/alternative', headers: [{ name: 'From', value: msg.from }, { name: 'Subject', value: msg.subject }, { name: 'Message-ID', value: `<${msg.id}@mail>` }],
            parts: [{ mimeType: 'text/plain', body: { data: b64url(msg.body) } }] },
        });
      }
    }
    if (url.host === 'www.googleapis.com' && url.pathname.startsWith('/calendar/v3')) {
      if (url.pathname.endsWith('/calendarList')) return json(200, { items: w.calendars });
      if (key.endsWith('/calendar/v3/calendars')) { const c = { id: `cal-${++n}`, summary: body.summary }; w.calendars.push(c); return json(200, c); }
      if (key.endsWith('/freeBusy')) return json(200, { calendars: { primary: { busy: w.busy } } });
      const ev = /\/calendars\/([^/]+)\/events(?:\/([^/]+))?$/.exec(url.pathname);
      if (ev) {
        const k = `${decodeURIComponent(ev[1])}/${ev[2] ?? body?.id}`;
        if (!/^[a-v0-9]{5,1024}$/.test(ev[2] ?? body?.id ?? '')) return json(400, { error: { message: 'Invalid resource id value.' } });
        if (method === 'PUT') { if (!w.events.has(k)) return json(404, { error: { message: 'Not Found' } }); w.events.set(k, body); return json(200, body); }
        if (method === 'POST') { w.events.set(k, body); return json(200, body); }
        if (method === 'DELETE') { if (!w.events.delete(k)) return json(410, { error: { message: 'Gone' } }); return new Response(null, { status: 204 }); }
      }
    }
    if (url.host === 'www.googleapis.com' && url.pathname.startsWith('/drive/v3/files')) {
      const fid = url.pathname.split('/')[4];
      if (method === 'GET' && fid && url.searchParams.get('alt') === 'media') return new Response(Buffer.from(w.drive.get(fid).data, 'latin1'), { status: 200 });
      if (method === 'PATCH' && fid) {
        const f = w.drive.get(fid);
        f.parents = [...(f.parents ?? []).filter((x) => x !== url.searchParams.get('removeParents')), url.searchParams.get('addParents')];
        return json(200, { id: fid });
      }
      if (method === 'GET' && /mimeType != /.test(url.searchParams.get('q') ?? '')) {
        const parent = /'([^']+)' in parents/.exec(url.searchParams.get('q'))[1];
        const files = [...w.drive].filter(([, f]) => f.parents?.includes(parent) && f.mimeType !== 'application/vnd.google-apps.folder').map(([id, f]) => ({ id, name: f.name, mimeType: f.mimeType, size: String(f.data?.length ?? 0) }));
        return json(200, { files });
      }
      if (method === 'GET') {
        const name = /name = '([^']+)'/.exec(url.searchParams.get('q'))?.[1];
        const files = [...w.drive].filter(([, f]) => f.name === name && f.mimeType === 'application/vnd.google-apps.folder').map(([id, f]) => ({ id, name: f.name }));
        return json(200, { files });
      }
      if (method === 'POST') { const id = `drv-${++n}`; w.drive.set(id, { ...body }); return json(200, { id }); }
    }
    if (url.host === 'www.googleapis.com' && url.pathname.startsWith('/upload/drive/v3/files')) {
      if (method === 'POST') {
        const meta = JSON.parse(/\r\n\r\n(\{.*?\})\r\n--/s.exec(bodyText)[1]);
        const id = `drv-${++n}`;
        w.drive.set(id, { ...meta, data: bodyText.split('\r\n\r\n').slice(2).join('\r\n\r\n').replace(/\r\n--yg[0-9a-f]+--$/, '') });
        return json(200, { id });
      }
      if (method === 'PATCH') { const id = url.pathname.split('/').pop(); w.drive.get(id).data = bodyText; return json(200, { id }); }
    }

    if (url.host === 'api.frankfurter.dev') {
      const cur = url.searchParams.get('from');
      return w.fx[cur] ? json(200, { base: cur, date: url.pathname.split('/').pop(), rates: { DKK: w.fx[cur] } }) : json(404, { message: 'not found' });
    }

    // ---- Numina ----
    if (url.host === 'api.numina.app') {
      const N = w.numina;
      if (key.endsWith('/v1/attachments') && method === 'POST') {
        if (w.failUpload) return json(503, { error: 'unavailable' });
        const dup = N.uploads.find((u) => u.file === form.file);
        if (dup) return json(200, { attachment: { id: dup.id }, duplicate: true });
        const a = { id: `att-${N.uploads.length + 1}`, file: form.file, type: form.type, name: form.name, ocr: form.run_ocr };
        N.uploads.push(a);
        return json(201, { attachment: { id: a.id }, duplicate: false });
      }
      const att = /\/v1\/attachments\/(att-\d+)(?:\/files\/(f-\d+))?$/.exec(url.pathname);
      if (att && method === 'GET') {
        const a = N.uploads.find((u) => u.id === att[1]);
        if (att[2]) return new Response(Buffer.from(a.file, 'latin1'), { status: 200 });
        return json(200, { id: a.id, files: [{ id: 'f-1', file_name: a.name }] });
      }
      if (key.endsWith('/v1/bank-transactions')) {
        const q = url.searchParams;
        const list = N.bank.filter((t) => (!q.get('from_date') || t.date >= q.get('from_date')) && (!q.get('to_date') || t.date <= q.get('to_date')) && (!q.get('state') || t.state === q.get('state')));
        return json(200, { bank_transactions: list, has_more: false, next_offset: null });
      }
      if (key.endsWith('/v1/journal-entries') && method === 'POST') {
        const ref = body.external_reference;
        const existing = ref && [...N.journals.values()].find((j) => j.external_reference === ref);
        if (existing) return json(409, { error: 'conflict', id: existing.id });
        const j = { id: `je-${N.journals.size + 1}`, state: 'draft', attachment: null, ...body };
        N.journals.set(j.id, j);
        return json(201, j);
      }
      const je = /\/v1\/journal-entries\/(je-\d+)(\/book)?$/.exec(url.pathname);
      if (je) {
        const j = N.journals.get(je[1]);
        if (method === 'GET') return json(200, j);
        if (method === 'PUT') {
          if (j.state !== 'draft') return json(409, { error: 'conflict' });
          const { attachment_id: aid, ...rest } = body;
          Object.assign(j, rest);
          if (aid) j.attachment = { id: aid, attachment_number: null };
          return json(200, j);
        }
        if (method === 'POST' && je[2]) {
          if (!j.attachment) return json(409, { error: 'attachment_required' });
          if (j.lines.reduce((a, l) => a + l.amount, 0) !== 0) return json(400, { error: 'validation_error' });
          j.state = 'booked';
          j.attachment.attachment_number = [...N.journals.values()].filter((x) => x.state === 'booked').length;
          const tx = N.bank.find((t) => t.journal_entries?.some((e) => e.id === j.id));
          if (tx) { tx.state = 'reconciled'; tx.journal_entries = [{ id: j.id, state: 'booked' }]; }
          return json(200, j);
        }
      }
      if (key.endsWith('/v1/contacts') && method === 'POST') return json(201, { id: 'nc-1' });
      if (key.endsWith('/v1/invoices') && method === 'POST') {
        const inv = { id: `ni-${w.numina.invoices.length + 1}`, invoice_number: 1001 + w.numina.invoices.length, status: 'sent', type: 'invoice', delivery_status: w.failSend ? 'failed' : 'sent', body, key: headers.get('idempotency-key') };
        w.numina.invoices.push(inv);
        return json(201, inv);
      }
      const act = /\/v1\/invoices\/(ni-\d+)\/(send|credit-notes)$/.exec(url.pathname);
      if (act && method === 'POST') {
        w.numina.actions.push({ id: act[1], action: act[2], body, key: headers.get('idempotency-key') });
        return json(act[2] === 'send' ? 200 : 201, act[2] === 'send' ? { delivery_status: 'sent' } : { id: 'cn-1', invoice_number: 2001, type: 'creditNote' });
      }
      if (method === 'DELETE' && /\/v1\/invoices\/ni-\d+$/.test(url.pathname)) { w.numina.actions.push({ id: url.pathname.split('/').pop(), action: 'delete' }); return new Response(null, { status: 204 }); }
      const gi = /\/v1\/invoices\/(ni-\d+)$/.exec(url.pathname);
      if (gi) return json(200, { id: gi[1], invoice_number: 1001, status: w.numina.paid ? 'paid' : 'sent', payment_state: w.numina.paid ? 'paid' : 'open', issue_date: '2026-06-20', due_date: '2026-07-10', currency: 'EUR', total: 320, items: [{ description: '14.06.26, Stadtführung', quantity: 1, unit_price: 320 }], delivery_status: 'sent' });
      if (key.endsWith('/v1/invoices') && method === 'GET') return json(200, { invoices: w.numina.invoices.map(({ id, invoice_number, status, type }) => ({ id, invoice_number, status, type })), has_more: false });
      if (/\/pdf$/.test(url.pathname)) return new Response('%PDF-1.7 test', { status: 200 });
      if (key.endsWith('/v1/ledger-entries')) return json(200, { entries: w.numina.ledger, has_more: false });
      if (key.endsWith('/v1/attachments') && method === 'GET') return json(200, { attachments: [{ id: 'a1', attachment_number: 7, booked_accounting_year: '2026', files: [{ id: 'f1', file_name: 'kvittering.pdf' }] }], has_more: false });
      if (/\/v1\/attachments\/a1\/files\/f1$/.test(url.pathname)) return new Response('bilagsdata', { status: 200 });
    }

    // ---- Claude ----
    if (url.host === 'api.anthropic.com' && url.pathname === '/v1/messages' && Array.isArray(body.messages[0].content)) {
      const file = Buffer.from(body.messages[0].content[0].source.data, 'base64').toString('latin1');
      w.receiptCalls = (w.receiptCalls ?? 0) + 1;
      w.lastReceiptPrompt = body.messages[0].content[1].text;
      const out = w.receipts.get(file) ?? { readable: false, problem: 'Billedet er uskarpt', receipt_count: 1, document_type: 'andet', supplier: null, date: null, total: null, currency: null, description: '', payment: 'ukendt', card_last4: null, account_number: null, account_confident: false, private_suspect: false, tour_id: null };
      return json(200, { id: `msg_${++n}`, type: 'message', role: 'assistant', model: body.model, content: [{ type: 'text', text: JSON.stringify(out) }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 10, output_tokens: 10 } });
    }
    if (url.host === 'api.anthropic.com' && url.pathname === '/v1/messages') {
      const content = body.messages[0].content;
      const id = [...w.extractions.keys()].find((k) => content.includes(k));
      const out = w.extractions.get(id) ?? { is_booking_request: false, agency_name: null, contact_name: null, contact_email: null, customer_language: 'en', title: null, date: null, start: null, end: null, pax: null, tour_language: null, meeting_point: null, reference: null, notes: '' };
      return json(200, { id: `msg_${++n}`, type: 'message', role: 'assistant', model: body.model, content: [{ type: 'text', text: JSON.stringify(out) }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 10, output_tokens: 10 } });
    }
    return json(404, { error: { message: `ukendt i test: ${key}` } });
  };
  return w;
}
