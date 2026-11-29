// Notifikationer som web push. Pushet er tomt: telefonens service worker henter selve
// beskeden fra /api/push/next med brugerens login. Så skal indholdet ikke krypteres.
import { allowedEmails } from './auth.js';
import { cphDate, cphHour } from './model.js';

export const NOTIFY_TYPES = {
  ny_forespoergsel: { label: 'Ny forespørgsel fra indbakken', default: true },
  tur_i_morgen: { label: 'Tur i morgen (aftenen før)', default: true },
  ubesvaret: { label: 'Forespørgsel ubesvaret i 2 dage', default: true },
  klar_til_faktura: { label: 'Tur klar til faktura', default: true },
  betaling: { label: 'Betaling modtaget', default: false },
  forfalden: { label: 'Faktura forfalden', default: true },
  bilag: { label: 'Bilag der skal tages stilling til', default: true },
  fejl: { label: 'Fejl i synkronisering', default: true },
};

export function defaultPrefs() {
  return { types: Object.fromEntries(Object.entries(NOTIFY_TYPES).map(([k, v]) => [k, v.default])), tomorrowHour: 18 };
}

export async function getPrefs(repo, email) {
  const p = await repo.kvGet(`prefs:${email}`, {});
  const d = defaultPrefs();
  return { ...d, ...p, types: { ...d.types, ...p.types } };
}

export async function setPrefs(repo, email, input) {
  const d = defaultPrefs();
  const types = Object.fromEntries(Object.keys(NOTIFY_TYPES).map((k) => [k, Boolean(input?.types?.[k] ?? d.types[k])]));
  const h = Number(input?.tomorrowHour);
  return repo.kvSet(`prefs:${email}`, { types, tomorrowHour: Number.isInteger(h) && h >= 6 && h <= 22 ? h : d.tomorrowHour });
}

const b64url = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const encJson = (o) => b64url(new TextEncoder().encode(JSON.stringify(o)));

async function vapidAuth(env, endpoint) {
  const key = await crypto.subtle.importKey('jwk', JSON.parse(env.VAPID_PRIVATE_JWK), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const unsigned = `${encJson({ typ: 'JWT', alg: 'ES256' })}.${encJson({ aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: `mailto:${env.MAILBOX}` })}`;
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, new TextEncoder().encode(unsigned));
  return `vapid t=${unsigned}.${b64url(sig)}, k=${env.VAPID_PUBLIC_KEY}`;
}

async function pushTo(env, db, email) {
  const { results } = await db.prepare('SELECT endpoint FROM push_subscriptions WHERE email = ?').bind(email).all();
  let sent = 0;
  for (const { endpoint } of results) {
    try {
      const res = await fetch(endpoint, { method: 'POST', headers: { Authorization: await vapidAuth(env, endpoint), TTL: '86400', Urgency: 'normal', 'Content-Length': '0' } });
      if (res.status === 404 || res.status === 410) await db.prepare('DELETE FROM push_subscriptions WHERE endpoint = ?').bind(endpoint).run();
      else if (res.ok) sent += 1;
    } catch { /* en enhed, der ikke svarer, må ikke stoppe resten */ }
  }
  return sent;
}

// Sender en besked til brugere, der har typen slået til. `key` gør, at samme besked
// kun sendes én gang pr. bruger (fx "tomorrow:<tur>:<dato>").
export async function notify(ctx, { type, title, body, url = '/', key = null, users = null, force = false }) {
  const { env, repo } = ctx;
  if (!env.VAPID_PRIVATE_JWK || !env.VAPID_PUBLIC_KEY) return { sent: 0 };
  const db = repo.db;
  let sent = 0;
  for (const email of users ?? allowedEmails(env)) {
    if (!force && !(await getPrefs(repo, email)).types[type]) continue;
    const logKey = key ? `${email}|${key}` : null;
    if (logKey && (await db.prepare('SELECT 1 FROM notify_log WHERE key = ?').bind(logKey).first())) continue;
    if (logKey) await db.prepare('INSERT OR IGNORE INTO notify_log (key, created_at) VALUES (?, ?)').bind(logKey, new Date().toISOString()).run();
    // Uden tilmeldt enhed gemmes intet i køen; ellers ville gamle beskeder dukke op senere.
    if (!(await deviceCount(db, email))) continue;
    await db.prepare('INSERT INTO notifications (email, title, body, url, created_at) VALUES (?, ?, ?, ?, ?)')
      .bind(email, title.slice(0, 120), body.slice(0, 400), url, new Date().toISOString()).run();
    sent += await pushTo(env, db, email);
  }
  return { sent };
}

export async function nextNotification(db, email) {
  const row = await db.prepare('SELECT id, title, body, url FROM notifications WHERE email = ? AND delivered = 0 ORDER BY id LIMIT 1').bind(email).first();
  if (!row) return null;
  await db.prepare('UPDATE notifications SET delivered = 1 WHERE id = ?').bind(row.id).run();
  return { title: row.title, body: row.body, url: row.url };
}

export async function subscribe(db, email, endpoint) {
  await db.prepare('INSERT INTO push_subscriptions (endpoint, email, created_at) VALUES (?, ?, ?) ON CONFLICT(endpoint) DO UPDATE SET email = excluded.email')
    .bind(endpoint, email, new Date().toISOString()).run();
}
export async function unsubscribe(db, email, endpoint) {
  await db.prepare('DELETE FROM push_subscriptions WHERE endpoint = ? AND email = ?').bind(endpoint, email).run();
}
export async function deviceCount(db, email) {
  return (await db.prepare('SELECT COUNT(*) AS n FROM push_subscriptions WHERE email = ?').bind(email).first()).n;
}

const tourUrl = (t) => `/#tur=${t.id}`;
const addDays = (iso, n) => { const d = new Date(`${iso}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };

// Tidsstyrede beskeder. Køres af cron hvert kvarter; notify_log sørger for, at intet sendes to gange.
export async function scheduled(ctx) {
  const { repo, env } = ctx;
  const now = ctx.now();
  const today = cphDate(now);
  const hour = cphHour(now);
  const tours = await repo.tours();
  const customers = new Map((await repo.customers()).map((c) => [c.id, c]));
  let sent = 0;

  // Tur i morgen: pr. bruger på det valgte klokkeslæt.
  const tomorrow = addDays(today, 1);
  const tomorrowTours = tours.filter((t) => t.date === tomorrow && ['forespoergsel', 'bekraeftet'].includes(t.status));
  for (const email of allowedEmails(env)) {
    if (hour < (await getPrefs(repo, email)).tomorrowHour) continue;
    for (const t of tomorrowTours) {
      const c = customers.get(t.customerId);
      const parts = [t.start && `kl. ${t.start}${t.end ? `–${t.end}` : ''}`, t.meetingPoint, t.pax && `${t.pax} pers.`, c?.name, c?.phone && `tlf. ${c.phone}`].filter(Boolean);
      sent += (await notify(ctx, { type: 'tur_i_morgen', title: `I morgen: ${t.title}${t.status === 'forespoergsel' ? ' (ikke bekræftet)' : ''}`, body: parts.join(' · '), url: tourUrl(t), key: `tomorrow:${t.id}:${t.date}`, users: [email] })).sent;
    }
  }

  // Dagens tjek fra kl. 9.
  if (hour >= 9) {
    const twoDaysAgo = new Date(now.getTime() - 2 * 86400_000).toISOString();
    for (const t of tours.filter((x) => x.status === 'forespoergsel' && x.createdAt && x.createdAt < twoDaysAgo)) {
      sent += (await notify(ctx, { type: 'ubesvaret', title: `Ubesvaret forespørgsel: ${t.title}`, body: `${customers.get(t.customerId)?.name ?? ''} · ${t.date}`, url: tourUrl(t), key: `ubesvaret:${t.id}` })).sent;
    }
    for (const t of tours.filter((x) => x.status === 'gennemfoert' || (x.status === 'bekraeftet' && x.date < today))) {
      sent += (await notify(ctx, { type: 'klar_til_faktura', title: `Klar til faktura: ${t.title}`, body: `${customers.get(t.customerId)?.name ?? ''} · ${t.date}`, url: tourUrl(t), key: `faktura:${t.id}` })).sent;
    }
  }
  return { sent };
}
