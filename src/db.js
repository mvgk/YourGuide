// Lager oven på Cloudflare D1. Datamængden er lille (få hundrede ture om året),
// så hele tilstanden kan læses på én gang; skrivninger rammer den enkelte række.
import { cleanCustomer, cleanTour, defaultSettings, ValidationError } from './model.js';

const parse = (row) => (row ? JSON.parse(row.data) : null);
const randomHex = (bytes) => [...crypto.getRandomValues(new Uint8Array(bytes))].map((b) => b.toString(16).padStart(2, '0')).join('');

export class Repo {
  constructor(db) { this.db = db; }

  // ---- kv ----
  async kvGet(key, fallback = null) {
    const row = await this.db.prepare('SELECT value FROM kv WHERE key = ?').bind(key).first();
    return row ? JSON.parse(row.value) : fallback;
  }
  async kvSet(key, value) {
    await this.db.prepare('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .bind(key, JSON.stringify(value)).run();
    return value;
  }
  async settings() {
    const base = defaultSettings();
    const s = await this.kvGet('settings', {});
    return { ...base, ...s, numina: { ...base.numina, ...s.numina }, bilag: { ...base.bilag, ...s.bilag } };
  }
  async sync() { return this.kvGet('sync', {}); }
  async updateSync(patch) { return this.kvSet('sync', { ...(await this.sync()), ...patch }); }
  async icsToken() {
    let t = await this.kvGet('icsToken');
    if (!t) t = await this.kvSet('icsToken', randomHex(24));
    return t;
  }
  rotateIcsToken() { return this.kvSet('icsToken', randomHex(24)); }

  // ---- kunder ----
  async customers() {
    const { results } = await this.db.prepare('SELECT data FROM customers ORDER BY name COLLATE NOCASE').all();
    return results.map(parse);
  }
  async customer(id) { return parse(await this.db.prepare('SELECT data FROM customers WHERE id = ?').bind(id).first()); }

  async saveCustomer(c) {
    await this.db.prepare('INSERT INTO customers (id, name, data) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET name = excluded.name, data = excluded.data')
      .bind(c.id, c.name, JSON.stringify(c)).run();
    return c;
  }
  addCustomer(input, { numinaContactId = null } = {}) {
    return this.saveCustomer({ id: crypto.randomUUID(), ...cleanCustomer(input), numinaContactId });
  }
  async updateCustomer(id, input) {
    const c = await this.customer(id);
    if (!c) return null;
    return this.saveCustomer({ ...c, ...cleanCustomer(input) });
  }
  async setNuminaContact(id, numinaContactId) {
    const c = await this.customer(id);
    if (c && c.numinaContactId !== numinaContactId) await this.saveCustomer({ ...c, numinaContactId });
  }
  async deleteCustomer(id) {
    const used = await this.db.prepare('SELECT 1 FROM tours WHERE customer_id = ? LIMIT 1').bind(id).first();
    if (used) throw new ValidationError('Kunden har ture og kan ikke slettes');
    const r = await this.db.prepare('DELETE FROM customers WHERE id = ?').bind(id).run();
    return r.meta.changes > 0;
  }

  // ---- ture ----
  async tours() {
    const { results } = await this.db.prepare('SELECT data FROM tours ORDER BY date').all();
    return results.map(parse);
  }
  async tour(id) { return parse(await this.db.prepare('SELECT data FROM tours WHERE id = ?').bind(id).first()); }
  async toursByStatus(status) {
    const { results } = await this.db.prepare('SELECT data FROM tours WHERE status = ?').bind(status).all();
    return results.map(parse);
  }
  async toursOn(date) {
    const { results } = await this.db.prepare("SELECT data FROM tours WHERE date = ? AND status != 'aflyst'").bind(date).all();
    return results.map(parse);
  }

  async saveTour(t) {
    await this.db.prepare('INSERT INTO tours (id, customer_id, date, status, data) VALUES (?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET customer_id = excluded.customer_id, date = excluded.date, status = excluded.status, data = excluded.data')
      .bind(t.id, t.customerId, t.date, t.status, JSON.stringify(t)).run();
    return t;
  }
  async #exists() {
    const ids = new Set((await this.db.prepare('SELECT id FROM customers').all()).results.map((r) => r.id));
    return (id) => ids.has(id);
  }
  async addTour(input, extra = {}) {
    const t = {
      id: crypto.randomUUID(),
      ...cleanTour(input, await this.#exists()),
      invoiceRef: null, numinaInvoiceId: null, invoicedAt: null, source: null,
      createdAt: new Date().toISOString(),
      ...extra,
    };
    return this.saveTour(t);
  }
  async updateTour(id, input) {
    const t = await this.tour(id);
    if (!t) return null;
    return this.saveTour({ ...t, ...cleanTour({ ...t, ...input }, await this.#exists()) });
  }
  async patchTour(id, patch) {
    const t = await this.tour(id);
    if (!t) return null;
    return this.saveTour({ ...t, ...patch });
  }
  async deleteTour(id) {
    const r = await this.db.prepare('DELETE FROM tours WHERE id = ?').bind(id).run();
    return r.meta.changes > 0;
  }

  // ---- mails ----
  async mailSeen(ids) {
    if (!ids.length) return new Set();
    const { results } = await this.db.prepare(`SELECT id FROM mails WHERE id IN (${ids.map(() => '?').join(',')})`).bind(...ids).all();
    return new Set(results.map((r) => r.id));
  }
  async addMail(m) {
    await this.db.prepare(`INSERT OR IGNORE INTO mails (id, thread_id, message_id_header, received, from_addr, from_name, subject, snippet, kind, tour_id, note, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .bind(m.id, m.threadId ?? null, m.messageIdHeader ?? null, m.received ?? null, m.fromAddr ?? null, m.fromName ?? null,
        m.subject ?? null, m.snippet ?? null, m.kind, m.tourId ?? null, m.note ?? null, new Date().toISOString()).run();
  }
  async openMails() {
    const { results } = await this.db.prepare("SELECT * FROM mails WHERE kind IN ('ubehandlet', 'fejl') ORDER BY received DESC LIMIT 50").all();
    return results;
  }
  async mail(id) { return this.db.prepare('SELECT * FROM mails WHERE id = ?').bind(id).first(); }
  async setMailKind(id, kind, tourId = null) {
    await this.db.prepare('UPDATE mails SET kind = ?, tour_id = COALESCE(?, tour_id) WHERE id = ?').bind(kind, tourId, id).run();
  }

  async updateMail(id, { category, summary, draftId, kind, tourId }) {
    await this.db.prepare('UPDATE mails SET category = COALESCE(?, category), summary = COALESCE(?, summary), draft_id = COALESCE(?, draft_id), kind = COALESCE(?, kind), tour_id = COALESCE(?, tour_id) WHERE id = ?')
      .bind(category ?? null, summary ?? null, draftId ?? null, kind ?? null, tourId ?? null, id).run();
  }
  async recentMails(limit = 20) {
    const { results } = await this.db.prepare("SELECT id, thread_id, received, from_addr, from_name, subject, kind, category, summary, tour_id, draft_id FROM mails WHERE kind != 'andet' OR category IS NOT NULL ORDER BY received DESC LIMIT ?").bind(limit).all();
    return results;
  }

  // ---- forslag ----
  async addSuggestion({ mailId, tourId, kind, summary, payload }) {
    const id = crypto.randomUUID();
    await this.db.prepare("INSERT INTO suggestions (id, mail_id, tour_id, kind, summary, payload, status, created_at) VALUES (?, ?, ?, ?, ?, ?, 'afventer', ?)")
      .bind(id, mailId ?? null, tourId ?? null, kind, summary, JSON.stringify(payload ?? {}), new Date().toISOString()).run();
    return id;
  }
  async pendingSuggestions() {
    const { results } = await this.db.prepare("SELECT * FROM suggestions WHERE status = 'afventer' ORDER BY created_at DESC").all();
    return results.map((r) => ({ ...r, payload: JSON.parse(r.payload) }));
  }
  async suggestion(id) {
    const r = await this.db.prepare('SELECT * FROM suggestions WHERE id = ?').bind(id).first();
    return r ? { ...r, payload: JSON.parse(r.payload) } : null;
  }
  async decideSuggestion(id, status) {
    await this.db.prepare("UPDATE suggestions SET status = ?, decided_at = ? WHERE id = ? AND status = 'afventer'").bind(status, new Date().toISOString(), id).run();
  }
  async recentDecisions(limit = 10) {
    const { results } = await this.db.prepare("SELECT kind, summary, status FROM suggestions WHERE status != 'afventer' ORDER BY decided_at DESC LIMIT ?").bind(limit).all();
    return results;
  }

  // ---- arkiv ----
  async archived(key) { return this.db.prepare('SELECT drive_id FROM archive_files WHERE key = ?').bind(key).first(); }
  async markArchived(key, driveId, name) {
    await this.db.prepare('INSERT OR REPLACE INTO archive_files (key, drive_id, name, created_at) VALUES (?, ?, ?, ?)')
      .bind(key, driveId, name, new Date().toISOString()).run();
  }

  // ---- bilag ----
  async bilag(id) { return bilagRow(await this.db.prepare('SELECT * FROM bilag WHERE id = ?').bind(id).first()); }
  async bilagBySha(sha) {
    return bilagRow(await this.db.prepare("SELECT * FROM bilag WHERE sha256 = ? AND status != 'kasseret' ORDER BY created_at LIMIT 1").bind(sha).first());
  }
  async bilagList({ status = null, limit = 100 } = {}) {
    const q = status
      ? this.db.prepare(`SELECT * FROM bilag WHERE status IN (${status.map(() => '?').join(',')}) ORDER BY created_at DESC LIMIT ?`).bind(...status, limit)
      : this.db.prepare('SELECT * FROM bilag ORDER BY created_at DESC LIMIT ?').bind(limit);
    return (await q.all()).results.map(bilagRow);
  }
  async bilagSince(fromIso, toIso) {
    const { results } = await this.db.prepare('SELECT * FROM bilag WHERE created_at >= ? AND created_at < ? ORDER BY created_at').bind(fromIso, toIso).all();
    return results.map(bilagRow);
  }
  async addBilag(b) {
    const t = b.createdAt ?? new Date().toISOString();
    await this.db.prepare('INSERT INTO bilag (id, created_at, created_by, status, sha256, mime, size, paid, data, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .bind(b.id, t, b.createdBy, b.status, b.sha256, b.mime, b.size, b.paid, JSON.stringify(b.data ?? {}), t).run();
    return this.bilag(b.id);
  }
  // `patch` kan indeholde kolonner og `data` (flettes ind i det eksisterende).
  async updateBilag(id, patch) {
    const cur = await this.bilag(id);
    if (!cur) return null;
    const next = { ...cur, ...patch, data: { ...cur.data, ...(patch.data ?? {}) } };
    await this.db.prepare('UPDATE bilag SET status = ?, paid = ?, numina_attachment_id = ?, drive_id = ?, data = ?, updated_at = ? WHERE id = ?')
      .bind(next.status, next.paid, next.numina_attachment_id ?? null, next.drive_id ?? null, JSON.stringify(next.data), new Date().toISOString(), id).run();
    return this.bilag(id);
  }

  // ---- login ----
  async putLoginCode(email, codeHash, expires) {
    await this.db.prepare('INSERT INTO login_codes (email, code_hash, expires, attempts) VALUES (?, ?, ?, 0) ON CONFLICT(email) DO UPDATE SET code_hash = excluded.code_hash, expires = excluded.expires, attempts = 0')
      .bind(email, codeHash, expires).run();
  }
  loginCode(email) { return this.db.prepare('SELECT * FROM login_codes WHERE email = ?').bind(email).first(); }
  async bumpLoginAttempt(email) { await this.db.prepare('UPDATE login_codes SET attempts = attempts + 1 WHERE email = ?').bind(email).run(); }
  async clearLoginCode(email) { await this.db.prepare('DELETE FROM login_codes WHERE email = ?').bind(email).run(); }

  // Hele registret som ét JSON-dokument (til arkiv og eksport).
  async exportAll() {
    return { exportedAt: new Date().toISOString(), customers: await this.customers(), tours: await this.tours(), settings: await this.settings() };
  }
}

function bilagRow(row) {
  if (!row) return null;
  const { data, ...rest } = row;
  return { ...rest, data: JSON.parse(data || '{}') };
}
