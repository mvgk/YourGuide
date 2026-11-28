// Scanning af indbakken. Nye mails læses med Claude; en booking-forespørgsel bliver til
// en tur med status "forespørgsel", som Eva bekræfter eller afviser i appen.
// Uden ANTHROPIC_API_KEY lægges mailene på listen "Mails at se på" til manuel behandling.
import Anthropic from '@anthropic-ai/sdk';
import { betaZodOutputFormat } from '@anthropic-ai/sdk/helpers/beta/zod';
import { z } from 'zod';
import { readMessage } from './google.js';

const MODEL = 'claude-opus-5-5';
const QUERY = 'in:inbox newer_than:7d -from:me -category:promotions -category:social -category:forums';
const MAX_BODY = 30_000;
// Automatiske afsendere (kvitteringer, systembeskeder) er aldrig forespørgsler.
const SYSTEM_SENDER = /^(no-?reply|noreply|do-?not-?reply|notify|notifications?|mailer-daemon|postmaster|bounce)[^@]*@/i;
const FREE_MAIL = /@(gmail|googlemail|hotmail|outlook|live|yahoo|icloud|me|mac|aol|gmx|web|t-online)\./i;

export const Booking = z.object({
  is_booking_request: z.boolean().describe('Sand hvis mailen beder om at booke, reservere eller få tilbud på en guidet tur'),
  agency_name: z.string().nullable().describe('Rejsebureau, firma eller gruppe, der skriver'),
  contact_name: z.string().nullable(),
  contact_email: z.string().nullable(),
  customer_language: z.enum(['da', 'en', 'de']).describe('Sproget kunden skriver på; andre sprog → en'),
  title: z.string().nullable().describe('Kort dansk titel på turen, fx "Byvandring København"'),
  date: z.string().nullable().describe('Turens dato som ÅÅÅÅ-MM-DD, kun hvis den fremgår'),
  start: z.string().nullable().describe('Starttid som TT:MM (24 timer)'),
  end: z.string().nullable().describe('Sluttid som TT:MM (24 timer)'),
  pax: z.number().int().nullable().describe('Antal deltagere'),
  tour_language: z.string().nullable().describe('Sproget turen skal foregå på, på dansk, fx "Tysk"'),
  meeting_point: z.string().nullable(),
  reference: z.string().nullable().describe('Bureauets booking- eller referencenummer'),
  notes: z.string().describe('Øvrige ønsker og praktiske oplysninger, kort og på dansk'),
});

const SYSTEM = `Du læser mails til en dansk turistguide (enkeltmandsvirksomhed, guider i København og resten af Danmark, mest for rejsebureauer, mange tyske).
Afgør om mailen er en forespørgsel om en guidet tur, og træk oplysningerne ud. Opfind intet: felter der ikke fremgår af mailen er null.
Datoer uden årstal ligger i den nærmeste fremtid i forhold til modtagelsesdatoen. Nyhedsbreve, kvitteringer, fakturaer og systemmails er ikke forespørgsler.`;

export async function extractBooking(env, mail) {
  const client = new Anthropic({ apiKey: env.ANTHROPIC_API_KEY });
  const body = mail.body.length > MAX_BODY ? `${mail.body.slice(0, MAX_BODY)}\n[... resten af mailen er udeladt ...]` : mail.body;
  const res = await client.beta.messages.parse({
    model: MODEL,
    max_tokens: 4000,
    betas: ['server-side-fallback-2026-07-01'],
    fallbacks: 'default',
    output_config: { effort: 'low', format: betaZodOutputFormat(Booking) },
    system: SYSTEM,
    messages: [{
      role: 'user',
      content: `Modtaget: ${mail.received}\nFra: ${mail.fromName} <${mail.fromAddr}>\nEmne: ${mail.subject}\n\n${body}`,
    }],
  });
  if (res.stop_reason === 'refusal') throw new Error('Modellen afviste at læse mailen');
  if (!res.parsed_output) throw new Error(`Uventet svar fra modellen (${res.stop_reason})`);
  return res.parsed_output;
}

async function findOrCreateCustomer(repo, b, mail) {
  const email = (b.contact_email || mail.fromAddr || '').toLowerCase();
  const domain = email.split('@')[1];
  const customers = await repo.customers();
  const byEmail = customers.find((c) => c.email && c.email === email);
  if (byEmail) return byEmail;
  if (domain && !FREE_MAIL.test(email)) {
    const byDomain = customers.find((c) => c.email && c.email.split('@')[1] === domain);
    if (byDomain) return byDomain;
  }
  const name = b.agency_name || mail.fromName || email;
  const byName = customers.find((c) => c.name.toLowerCase() === String(name).toLowerCase());
  if (byName) return byName;
  return repo.addCustomer({ name, contact: b.contact_name || mail.fromName, email, language: b.customer_language, currency: b.customer_language === 'da' ? 'DKK' : 'EUR' });
}

const validDate = (d) => /^\d{4}-\d{2}-\d{2}$/.test(d ?? '') && !Number.isNaN(Date.parse(d));
const validTime = (t) => /^([01]\d|2[0-3]):[0-5]\d$/.test(t ?? '');

export async function scanInbox({ env, repo, google, onTour }) {
  const mailbox = env.MAILBOX;
  const listed = await google.listMessages(mailbox, QUERY, 25);
  const seen = await repo.mailSeen(listed.map((m) => m.id));
  const summary = { checked: listed.length, new: 0, bookings: 0, manual: 0, errors: 0 };
  for (const { id } of listed) {
    if (seen.has(id)) continue;
    summary.new += 1;
    const mail = readMessage(await google.getMessage(mailbox, id));
    const base = { id: mail.id, threadId: mail.threadId, messageIdHeader: mail.messageIdHeader, received: mail.received, fromAddr: mail.fromAddr, fromName: mail.fromName, subject: mail.subject, snippet: mail.snippet };
    if (SYSTEM_SENDER.test(mail.fromAddr)) {
      await repo.addMail({ ...base, kind: 'andet', note: 'Automatisk afsender' });
      continue;
    }
    if (!env.ANTHROPIC_API_KEY) {
      await repo.addMail({ ...base, kind: 'ubehandlet' });
      summary.manual += 1;
      continue;
    }
    try {
      const b = await extractBooking(env, mail);
      if (!b.is_booking_request) {
        await repo.addMail({ ...base, kind: 'andet' });
        continue;
      }
      if (!validDate(b.date)) {
        await repo.addMail({ ...base, kind: 'ubehandlet', note: 'Forespørgsel uden dato' });
        summary.manual += 1;
        continue;
      }
      const customer = await findOrCreateCustomer(repo, b, mail);
      const start = validTime(b.start) ? b.start : '';
      const end = start && validTime(b.end) && b.end > start ? b.end : '';
      const tour = await repo.addTour({
        customerId: customer.id,
        title: b.title || 'Guidet tur',
        date: b.date, start, end,
        pax: Number.isInteger(b.pax) && b.pax >= 0 ? b.pax : '',
        language: b.tour_language || '',
        meetingPoint: b.meeting_point || '',
        reference: b.reference || '',
        notes: b.notes || '',
        status: 'forespoergsel',
      }, { source: { type: 'mail', mailId: mail.id, threadId: mail.threadId, messageIdHeader: mail.messageIdHeader, from: mail.fromAddr, subject: mail.subject } });
      await repo.addMail({ ...base, kind: 'forespoergsel', tourId: tour.id });
      summary.bookings += 1;
      if (onTour) await onTour(tour);
    } catch (err) {
      await repo.addMail({ ...base, kind: 'fejl', note: err.message.slice(0, 300) });
      summary.errors += 1;
    }
  }
  return summary;
}
