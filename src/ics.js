// iCalendar-feed, som Outlook/Google/Apple Kalender kan abonnere på.
const TZ = 'Europe/Copenhagen';

const VTIMEZONE = [
  'BEGIN:VTIMEZONE',
  `TZID:${TZ}`,
  'BEGIN:DAYLIGHT',
  'TZOFFSETFROM:+0100',
  'TZOFFSETTO:+0200',
  'TZNAME:CEST',
  'DTSTART:19700329T020000',
  'RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=-1SU',
  'END:DAYLIGHT',
  'BEGIN:STANDARD',
  'TZOFFSETFROM:+0200',
  'TZOFFSETTO:+0100',
  'TZNAME:CET',
  'DTSTART:19701025T030000',
  'RRULE:FREQ=YEARLY;BYMONTH=10;BYDAY=-1SU',
  'END:STANDARD',
  'END:VTIMEZONE',
];

const esc = (s) => String(s ?? '').replace(/\\/g, '\\\\').replace(/;/g, '\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n');

// Linjer må højst være 75 oktetter; fortsættelseslinjer starter med et mellemrum.
function fold(line) {
  const out = [];
  let cur = '';
  let bytes = 0;
  for (const ch of line) {
    const n = new TextEncoder().encode(ch).length;
    if (bytes + n > (out.length ? 74 : 75)) {
      out.push(cur);
      cur = '';
      bytes = 0;
    }
    cur += ch;
    bytes += n;
  }
  out.push(cur);
  return out.join('\r\n ');
}

const compactDate = (d) => d.replace(/-/g, '');
const compactTime = (t) => `${t.replace(':', '')}00`;

function nextDay(date) {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

function plusHours(time, hours) {
  const [h, m] = time.split(':').map(Number);
  // Holder sig inden for samme døgn, så en sen tur uden sluttid ikke ender før den starter.
  const total = Math.min(h * 60 + m + hours * 60, 23 * 60 + 59);
  return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
}

export function buildCalendar({ tours, customers, businessName = 'YourGuide', now = new Date(), appUrl = null }) {
  const byId = new Map(customers.map((c) => [c.id, c]));
  const stamp = `${now.toISOString().replace(/[-:]/g, '').slice(0, 15)}Z`;
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//YourGuide//Turregister//DA',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    `X-WR-CALNAME:${esc(businessName)} ture`,
    `X-WR-TIMEZONE:${TZ}`,
    ...VTIMEZONE,
  ];

  for (const t of tours) {
    if (t.status === 'aflyst') continue;
    const customer = byId.get(t.customerId);
    const tentative = t.status === 'forespoergsel';
    const summary = `${tentative ? '(?) ' : ''}${t.title}${customer ? ` – ${customer.name}` : ''}${t.pax ? ` (${t.pax} pers.)` : ''}`;
    const desc = [
      customer && `Kunde: ${customer.name}`,
      customer?.contact && `Kontakt: ${customer.contact}${customer.phone ? `, ${customer.phone}` : ''}`,
      t.language && `Sprog: ${t.language}`,
      t.reference && `Reference: ${t.reference}`,
      t.notes,
    ].filter(Boolean).join('\n');

    lines.push('BEGIN:VEVENT', `UID:${t.id}@yourguide.dk`, `DTSTAMP:${stamp}`);
    if (t.start) {
      lines.push(`DTSTART;TZID=${TZ}:${compactDate(t.date)}T${compactTime(t.start)}`);
      lines.push(`DTEND;TZID=${TZ}:${compactDate(t.date)}T${compactTime(t.end || plusHours(t.start, 2))}`);
    } else {
      lines.push(`DTSTART;VALUE=DATE:${compactDate(t.date)}`, `DTEND;VALUE=DATE:${compactDate(nextDay(t.date))}`);
    }
    lines.push(`SUMMARY:${esc(summary)}`);
    if (t.meetingPoint) lines.push(`LOCATION:${esc(t.meetingPoint)}`);
    if (appUrl) lines.push(`URL:${appUrl}/#tur=${t.id}`);
    if (desc) lines.push(`DESCRIPTION:${esc(desc)}`);
    lines.push(`STATUS:${tentative ? 'TENTATIVE' : 'CONFIRMED'}`, 'END:VEVENT');
  }

  lines.push('END:VCALENDAR');
  return `${lines.map(fold).join('\r\n')}\r\n`;
}
