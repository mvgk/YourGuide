// Ture spejles til kalenderen "Ture" i postkassens Google Kalender.
// Appen er kilden: ændringer i kalenderen overskrives ved næste gem.

export const CALENDAR_NAME = 'Ture';
const TZ = 'Europe/Copenhagen';

// Google kræver id'er af tegnene a-v og 0-9 (base32hex).
export const eventId = (tourId) => `tur${tourId.replace(/-/g, '')}`;

function plusHours(time, hours) {
  const [h, m] = time.split(':').map(Number);
  const total = Math.min(h * 60 + m + hours * 60, 23 * 60 + 59);
  return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
}
const nextDay = (date) => {
  const d = new Date(`${date}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
};

export const tourLink = (appUrl, tourId) => `${appUrl ?? ''}/#tur=${tourId}`;

export function tourEvent(tour, customer, appUrl, reminderMinutes = null) {
  const tentative = tour.status === 'forespoergsel';
  const desc = [
    customer && `Kunde: ${customer.name}`,
    customer?.contact && `Kontakt: ${customer.contact}${customer.phone ? `, ${customer.phone}` : ''}${customer.email ? `, ${customer.email}` : ''}`,
    tour.pax && `Deltagere: ${tour.pax}`,
    tour.language && `Sprog: ${tour.language}`,
    tour.reference && `Reference: ${tour.reference}`,
    tour.notes,
    appUrl && `\nÅbn turen i YourGuide: ${tourLink(appUrl, tour.id)}`,
  ].filter(Boolean).join('\n');
  const when = tour.start
    ? { start: { dateTime: `${tour.date}T${tour.start}:00`, timeZone: TZ }, end: { dateTime: `${tour.date}T${tour.end || plusHours(tour.start, 2)}:00`, timeZone: TZ } }
    : { start: { date: tour.date }, end: { date: nextDay(tour.date) } };
  return {
    id: eventId(tour.id),
    summary: `${tentative ? '(?) ' : ''}${tour.title}${customer ? ` – ${customer.name}` : ''}${tour.pax ? ` (${tour.pax} pers.)` : ''}`,
    location: tour.meetingPoint || undefined,
    description: desc || undefined,
    status: tentative ? 'tentative' : 'confirmed',
    transparency: 'opaque',
    source: appUrl ? { title: 'YourGuide', url: tourLink(appUrl, tour.id) } : undefined,
    reminders: reminderMinutes ? { useDefault: false, overrides: [{ method: 'popup', minutes: reminderMinutes }] } : { useDefault: false },
    ...when,
  };
}

export async function calendarId({ google, repo, mailbox }) {
  let id = await repo.kvGet('calendarId');
  if (!id) id = await repo.kvSet('calendarId', await google.ensureCalendar(mailbox, CALENDAR_NAME));
  return id;
}

// Synkroniserer én tur. Fejl gemmes i sync-status i stedet for at stoppe brugerens handling.
export async function syncTour({ google, repo, mailbox, appUrl }, tour, { deleted = false } = {}) {
  if (!google) return;
  try {
    const cal = await calendarId({ google, repo, mailbox });
    if (deleted || tour.status === 'aflyst') {
      await google.deleteEvent(mailbox, cal, eventId(tour.id));
    } else {
      await google.upsertEvent(mailbox, cal, tourEvent(tour, await repo.customer(tour.customerId), appUrl, (await repo.settings()).calendarReminderMinutes));
    }
    if ((await repo.sync()).calendarError) await repo.updateSync({ calendarError: null });
  } catch (err) {
    await repo.updateSync({ calendarError: `${new Date().toISOString().slice(0, 16)}: ${err.message}` });
  }
}

// Andre aftaler i postkassens primære kalender samt andre ture samme dag.
export async function conflicts({ google, repo, mailbox }, { date, start, end, excludeTourId }) {
  const sameDay = (await repo.toursOn(date)).filter((t) => t.id !== excludeTourId);
  const overlaps = (a1, a2, b1, b2) => (!a1 || !b1) || (a1 < (b2 || '23:59') && b1 < (a2 || '23:59'));
  const tours = sameDay
    .filter((t) => overlaps(start, end, t.start, t.end))
    .map((t) => ({ title: t.title, start: t.start, end: t.end, status: t.status }));
  let busy = [];
  if (google) {
    const offset = (d) => new Intl.DateTimeFormat('en', { timeZone: TZ, timeZoneName: 'longOffset' }).formatToParts(new Date(`${d}T12:00:00Z`)).find((p) => p.type === 'timeZoneName').value.replace('GMT', '') || '+00:00';
    const off = offset(date);
    const from = `${date}T${start || '00:00'}:00${off}`;
    const to = `${date}T${end || (start ? plusHours(start, 2) : '23:59')}:00${off}`;
    try {
      busy = await google.busy(mailbox, from, to, ['primary']);
    } catch { /* kalenderopslag er kun en hjælp */ }
  }
  return { tours, busy };
}

// Opdaterer alle ture i kalenderen, fx efter ændret påmindelse eller nyt linkformat.
export async function resyncAll(cal) {
  if (!cal.google) return { synced: 0 };
  const tours = await cal.repo.tours();
  for (const t of tours) await syncTour(cal, t);
  return { synced: tours.length };
}
