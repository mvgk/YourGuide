// Bilag fotograferet i appen: gemmes i Numinas bilagsindbakke og som kopi i Drive, læses af
// Claude og bogføres automatisk, når det er sikkert. Ellers bliver det en kladde, Eva tager
// stilling til i appen.
//
// "Papiret må smides ud" (grønt flueben) kræver tre ting: Numina har filen, Drive har en kopi,
// og Claude har kunnet læse dato, beløb og leverandør. Se PAPER_SAFE.
import Anthropic from '@anthropic-ai/sdk';
import { betaZodOutputFormat } from '@anthropic-ai/sdk/helpers/beta/zod';
import { z } from 'zod';
import { folders } from './archive.js';
import { addDays } from './numina.js';
import { cphDate, cphHour } from './model.js';
import { notify } from './notify.js';

const MODEL = 'claude-opus-5-5';
export const MIME = { 'image/jpeg': 'jpg', 'image/png': 'png', 'application/pdf': 'pdf' };
export const MAX_BYTES = 10 * 1024 * 1024;
const MAX_IMAGE_BYTES = 5 * 1024 * 1024; // Claudes grænse for billeder
export const PAPER_SAFE = ['gemt', 'kladde', 'numina_kladde', 'bogfoert'];
const FX_TOLERANCE = 0.04; // kortkurs og ECB-kurs ligger sjældent mere end et par procent fra hinanden

export const Receipt = z.object({
  readable: z.boolean().describe('Sand når dato, samlet beløb og leverandør kan læses sikkert'),
  problem: z.string().nullable().describe('Hvis ikke læsbart eller ikke et bilag: kort dansk forklaring til Eva, fx "Billedet er uskarpt" eller "Beløbet er skåret af"'),
  receipt_count: z.number().int().describe('Antal forskellige kvitteringer/fakturaer på billedet'),
  document_type: z.enum(['kvittering', 'faktura', 'kortnota', 'ordrebekraeftelse', 'kontoudtog', 'andet']),
  supplier: z.string().nullable().describe('Leverandørens navn'),
  date: z.string().nullable().describe('Købsdato som ÅÅÅÅ-MM-DD'),
  total: z.number().nullable().describe('Samlet betalt beløb inkl. moms, positivt tal'),
  currency: z.string().nullable().describe('Valuta som ISO-kode, fx DKK, EUR, SEK'),
  description: z.string().describe('Hvad der er købt, kort og på dansk, fx "Togbillet København–Roskilde"'),
  payment: z.enum(['kort', 'kontant', 'mobilepay', 'bankoverfoersel', 'ukendt']),
  card_last4: z.string().nullable().describe('Sidste fire cifre af betalingskortet, hvis de står der'),
  account_number: z.number().int().nullable().describe('Den udgiftskonto fra listen, der passer bedst'),
  account_confident: z.boolean().describe('Sand kun når kontoen er oplagt ud fra bilaget'),
  private_suspect: z.boolean().describe('Sand hvis købet ligner en privat udgift (fx dagligvarer til hjemmet)'),
  tour_id: z.string().nullable().describe('Id på den tur fra listen, udgiften hører til, hvis det er tydeligt'),
});

const SYSTEM = `Du læser bilag (kvitteringer og fakturaer) for en dansk turistguide, der driver enkeltmandsvirksomhed og er momsfritaget.
Bilaget er fotograferet med telefonen. Papiroriginalen smides ud, når du har godkendt billedet, så vær streng:
readable er kun sand, hvis dato, samlet beløb og leverandør står tydeligt og helt på billedet. Gæt aldrig et tal.
Vælg udgiftskonto ud fra listen. account_confident er kun sand, når kontoen er oplagt.
Hvis købet hører til en bestemt tur på listen (fx entré eller transport samme dag), så angiv turens id.`;

function b64(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

export async function sha256(bytes) {
  const d = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export async function readReceipt(env, { data, mime, accounts, tours }) {
  if (mime.startsWith('image/') && data.length > MAX_IMAGE_BYTES) throw new Error('Billedet er for stort til at blive læst');
  const client = new Anthropic({ apiKey: env.ANTHROPIC_API_KEY });
  const file = mime === 'application/pdf'
    ? { type: 'document', source: { type: 'base64', media_type: mime, data: b64(data) } }
    : { type: 'image', source: { type: 'base64', media_type: mime, data: b64(data) } };
  const res = await client.beta.messages.parse({
    model: MODEL,
    max_tokens: 4000,
    betas: ['server-side-fallback-2026-07-01'],
    fallbacks: 'default',
    output_config: { effort: 'medium', format: betaZodOutputFormat(Receipt) },
    system: SYSTEM,
    messages: [{
      role: 'user',
      content: [
        file,
        { type: 'text', text: `Udgiftskonti:\n${accounts.map((a) => `${a.number} ${a.name}: ${a.hint}`).join('\n')}\n\nTure omkring datoen:\n${tours.map((t) => `${t.id} ${t.date} ${t.title}`).join('\n') || '(ingen)'}` },
      ],
    }],
  });
  if (res.stop_reason === 'refusal') throw new Error('Modellen afviste at læse bilaget');
  if (!res.parsed_output) throw new Error(`Uventet svar fra modellen (${res.stop_reason})`);
  return res.parsed_output;
}

const validDate = (d) => /^\d{4}-\d{2}-\d{2}$/.test(d ?? '') && !Number.isNaN(Date.parse(d));
const round2 = (n) => Math.round(n * 100) / 100;

// Er det læste godt nok til, at papiret kan smides ud?
export function verdict(r) {
  if (!r.readable) return r.problem || 'Bilaget kunne ikke læses sikkert';
  if (r.receipt_count > 1) return 'Der er flere bilag på billedet. Tag et billede af hvert.';
  if (!validDate(r.date)) return 'Datoen kan ikke læses';
  if (!(typeof r.total === 'number' && r.total > 0)) return 'Beløbet kan ikke læses';
  if (!r.supplier) return 'Leverandøren kan ikke læses';
  return null;
}

// Turene, Claude kan koble udgiften til: de seneste tre uger og i morgen.
async function readAndStore(ctx, b, data) {
  const { repo, env } = ctx;
  const settings = (await repo.settings()).bilag;
  const today = cphDate(ctx.now());
  const tours = (await repo.tours()).filter((t) => t.date >= addDays(today, -21) && t.date <= addDays(today, 1) && t.status !== 'aflyst').slice(-40);
  const r = await readReceipt(env, { data, mime: b.mime, accounts: settings.accounts, tours });
  if (r.tour_id && !tours.some((t) => t.id === r.tour_id)) r.tour_id = null;
  if (r.account_number && !settings.accounts.some((a) => a.number === r.account_number)) { r.account_number = null; r.account_confident = false; }
  r.currency = String(r.currency || 'DKK').toUpperCase();
  const problem = verdict(r);
  return repo.updateBilag(b.id, {
    status: problem ? 'ulaeselig' : 'gemt',
    data: { read: r, problem, account: r.account_number, tourId: r.tour_id, error: null },
  });
}

async function driveCopy(ctx, b, data) {
  const { google, repo, env } = ctx;
  if (!google || !env.MAILBOX) return b;
  const f = await folders({ google, repo, user: env.MAILBOX, driveId: env.ARCHIVE_DRIVE_ID || null });
  const name = `app-${cphDate(new Date(b.created_at))}-${b.id.slice(0, 8)}.${MIME[b.mime]}`;
  const driveId = await google.uploadFile(env.MAILBOX, { name, parent: f.bilag, mimeType: b.mime, data });
  if (b.numina_attachment_id) await repo.markArchived(`bilag-att:${b.numina_attachment_id}`, driveId, name);
  return repo.updateBilag(b.id, { drive_id: driveId });
}

// Det, telefonen kalder. Kaster kun, hvis Numina ikke har fået filen; så beholder telefonen
// billedet og prøver igen. Fejler Drive eller læsningen, svares "modtaget", og cron prøver igen.
export async function receiveBilag(ctx, { id, data, mime, paid, user, source = { type: 'app' } }) {
  const { repo, numina } = ctx;
  let b = await repo.bilag(id);
  if (b && b.status !== 'modtaget') return b;
  const sha = await sha256(data);
  const dup = await repo.bilagBySha(sha);
  if (dup && dup.id !== id) return { ...dup, duplicate: true };
  if (!b) b = await repo.addBilag({ id, createdAt: ctx.now().toISOString(), createdBy: user, status: 'modtaget', sha256: sha, mime, size: data.length, paid: paid === 'privat' ? 'privat' : 'bank', data: { source } });

  if (!b.numina_attachment_id) {
    const up = await numina.uploadAttachment({ data, mime, name: `bilag-${id.slice(0, 8)}.${MIME[mime]}` });
    b = await repo.updateBilag(id, { numina_attachment_id: up.attachment.id });
  }
  return finish(ctx, b, data);
}

async function finish(ctx, b, data) {
  const { repo, env } = ctx;
  try {
    if (!b.drive_id) b = await driveCopy(ctx, b, data);
    if (!env.ANTHROPIC_API_KEY) return repo.updateBilag(b.id, { data: { error: 'Claude er ikke sat op, så bilaget er ikke læst' } });
    b = await readAndStore(ctx, b, data);
  } catch (err) {
    return repo.updateBilag(b.id, { data: { error: err.message.slice(0, 300) } });
  }
  if (b.status === 'gemt') {
    try { b = await bookBilag(ctx, b); } catch (err) { b = await repo.updateBilag(b.id, { data: { error: err.message.slice(0, 300) } }); }
  }
  return b;
}

// ---------------- Bogføring ----------------

async function dkkAmount(ctx, r) {
  if (r.currency === 'DKK') return { dkk: round2(r.total), rate: 1 };
  const res = await fetch(`https://api.frankfurter.dev/v1/${r.date}?from=${encodeURIComponent(r.currency)}&to=DKK`);
  const rate = res.ok ? (await res.json())?.rates?.DKK : null;
  if (!rate) throw new Error(`Ingen kurs for ${r.currency} den ${r.date}`);
  return { dkk: round2(r.total * rate), rate };
}

const kladde = async (ctx, b, reason, extra = {}) => {
  const out = await ctx.repo.updateBilag(b.id, { status: 'kladde', data: { reason, waiting: null, ...extra } });
  const r = b.data.read ?? {};
  await notify(ctx, {
    type: 'bilag', title: 'Bilag: tag stilling', body: `${r.supplier ?? 'Bilag'} ${r.total ?? ''} ${r.currency ?? ''}: ${reason}`.slice(0, 200),
    url: '/#bilag', key: `bilag:${b.id}:${reason}`,
  }).catch(() => {});
  return out;
};

function journalText(r) {
  return `${r.supplier}: ${r.description}`.replace(/\s+/g, ' ').slice(0, 500);
}

async function createOrFindJournal(numina, b, body) {
  try {
    return await numina.createJournal({ ...body, external_reference: `bilag-${b.id}` }, `bilag-${b.id}-${b.updated_at}`);
  } catch (err) {
    if (!(err.status === 409 && err.body?.id)) throw err;
    // Findes allerede (fx efter et afbrudt forsøg): er den stadig en kladde, får den de nye linjer.
    const j = await numina.getJournal(err.body.id);
    if (j.state === 'draft') await numina.updateJournal(j.id, { date: body.date, text: body.text, lines: body.lines });
    return j;
  }
}

async function attachAndBook(ctx, b, journal, { book }) {
  const { numina } = ctx;
  if (!journal.attachment || journal.attachment.id !== b.numina_attachment_id) {
    await numina.updateJournal(journal.id, { attachment_id: b.numina_attachment_id });
  }
  if (!book) return { journal };
  const booked = await numina.bookJournal(journal.id);
  return { journal: booked, attachmentNumber: booked.attachment?.attachment_number ?? null };
}

// Bankposter, der kan være betalingen af bilaget: samme beløb (DKK) eller samme valuta og beløb,
// fra 3 dage før købet til `matchDays` efter, og ikke allerede brugt af et andet bilag.
async function bankCandidates(ctx, r, dkk, matchDays) {
  const txs = await ctx.numina.bankTransactions({ from_date: addDays(r.date, -3), to_date: addDays(r.date, matchDays), state: 'unreconciled' });
  const used = new Set((await ctx.repo.bilagList({ status: ['bogfoert', 'numina_kladde'], limit: 500 })).map((x) => x.data.bankTxId).filter(Boolean));
  return txs.filter((t) => {
    if (used.has(t.id) || !(t.amount < 0)) return false;
    const out = -t.amount;
    if (t.currency === r.currency) return Math.abs(out - r.total) < 0.005;
    if (t.currency === 'DKK') return r.currency === 'DKK' ? Math.abs(out - dkk) < 0.005 : Math.abs(out - dkk) <= dkk * FX_TOLERANCE;
    return false;
  });
}

// Samme køb kan komme ind to gange, fx som foto og som mail. Samme dato, beløb og valuta og
// samme første ord i leverandørens navn regnes som en mulig dublet; Eva afgør det.
const firstWord = (x) => String(x ?? '').toLowerCase().match(/[\p{L}\p{N}]+/u)?.[0] ?? '';
async function sameContent(repo, b) {
  const r = b.data.read;
  const others = await repo.bilagList({ status: ['gemt', 'kladde', 'numina_kladde', 'bogfoert'], limit: 500 });
  return others.find((o) => o.id !== b.id && o.created_at <= b.created_at && o.data.read
    && o.data.read.date === r.date && o.data.read.total === r.total && o.data.read.currency === r.currency
    && firstWord(o.data.read.supplier) === firstWord(r.supplier)) ?? null;
}

// `manual`: Eva har godkendt kladden i appen; så springes kontrollen af konto og bilagstype over.
export async function bookBilag(ctx, b, { manual = false } = {}) {
  const { repo, numina } = ctx;
  if (!numina) return b;
  if (!['gemt', 'kladde'].includes(b.status) || (b.status === 'kladde' && !manual)) return b;
  const settings = (await repo.settings()).bilag;
  const r = b.data.read;
  const account = b.data.account;
  if (!account) return kladde(ctx, b, 'Vælg konto');
  if (manual && !b.data.approved) b = await repo.updateBilag(b.id, { data: { approved: true } });
  if (!manual && !b.data.approved) {
    const twin = await sameContent(repo, b);
    if (twin) return kladde(ctx, b, `Ligner et bilag, der allerede er gemt (${twin.data.read.supplier}, ${twin.created_at.slice(0, 10)}). Kassér det, hvis det er det samme.`, { twinId: twin.id });
    if (!settings.autoBook) return kladde(ctx, b, 'Automatisk bogføring er slået fra');
    if (r.private_suspect) return kladde(ctx, b, 'Ligner en privat udgift');
    if (!['kvittering', 'faktura', 'kortnota'].includes(r.document_type)) return kladde(ctx, b, `Bilaget er en ${r.document_type.replace('ae', 'æ')}, ikke en kvittering eller faktura`);
    if (!r.account_confident) return kladde(ctx, b, 'Kontoen er ikke oplagt');
  }
  const { dkk, rate } = await dkkAmount(ctx, r);
  const text = journalText(r);

  if (b.paid === 'privat') {
    if (!settings.udlaegAccount) return kladde(ctx, b, 'Vælg konto til udlæg under Opsætning');
    const j = await createOrFindJournal(numina, b, { date: r.date, text: `Udlæg ${text}`.slice(0, 500), lines: [{ account_number: account, amount: dkk }, { account_number: settings.udlaegAccount, amount: -dkk }] });
    const done = await attachAndBook(ctx, b, j, { book: true });
    return repo.updateBilag(b.id, { status: 'bogfoert', data: { journalId: j.id, attachmentNumber: done.attachmentNumber, amountDkk: dkk, rate, bookedAt: ctx.now().toISOString(), reason: null, waiting: null, error: null } });
  }

  const cands = await bankCandidates(ctx, r, dkk, settings.matchDays);
  if (!cands.length) {
    const age = (ctx.now() - new Date(`${r.date}T12:00:00Z`)) / 86400000;
    if (age < settings.matchDays) return repo.updateBilag(b.id, { status: 'gemt', data: { waiting: 'Venter på bankposten', reason: null } });
    return kladde(ctx, b, `Ingen bankpost fundet efter ${settings.matchDays} dage. Betalt privat?`);
  }
  if (cands.length > 1) return kladde(ctx, b, `${cands.length} bankposter passer. Bogfør den i Numina.`, { candidates: cands.map((t) => ({ id: t.id, date: t.date, amount: t.amount, text: t.counterparty || t.payment_reference })) });

  const tx = cands[0];
  const bankAccount = tx.ledger_account_number ?? settings.bankLedgerAccount;
  const out = -tx.amount; // DKK på en dansk konto
  const drafts = (tx.journal_entries ?? []).filter((e) => e.state === 'draft');
  if (drafts.length === 1 && tx.currency === 'DKK' && bankAccount) {
    // Numina har lavet en kladde på bankposten: den får bilag og konto og bogføres, så posten er afstemt.
    const j = await numina.getJournal(drafts[0].id);
    await numina.updateJournal(j.id, { text, lines: [{ account_number: account, amount: out }, { account_number: bankAccount, amount: -out }] });
    const done = await attachAndBook(ctx, b, j, { book: true });
    return repo.updateBilag(b.id, { status: 'bogfoert', data: { journalId: j.id, bankTxId: tx.id, attachmentNumber: done.attachmentNumber, amountDkk: out, rate, bookedAt: ctx.now().toISOString(), reason: null, waiting: null, error: null } });
  }
  if (!bankAccount) return kladde(ctx, b, 'Bankkontoen har ingen konto i kontoplanen. Vælg den under Opsætning.');
  // Ingen kladde på bankposten: lav en kladde med bilaget, som afstemmes med bankposten i Numina.
  const amount = tx.currency === 'DKK' ? out : dkk;
  const j = await createOrFindJournal(numina, b, { date: tx.date ?? r.date, text, lines: [{ account_number: account, amount }, { account_number: bankAccount, amount: -amount }] });
  await attachAndBook(ctx, b, j, { book: false });
  return repo.updateBilag(b.id, { status: 'numina_kladde', data: { journalId: j.id, bankTxId: tx.id, amountDkk: amount, rate, reason: 'Afstem med bankposten i Numina', waiting: null, error: null } });
}

// ---------------- Cron ----------------

export async function fileFromNumina(numina, attachmentId) {
  const a = await numina.request('GET', `/v1/attachments/${encodeURIComponent(attachmentId)}`);
  const f = (a.files ?? [])[0];
  if (!f) throw new Error('Numina har ingen fil på bilaget');
  return numina.binary(`/v1/attachments/${encodeURIComponent(attachmentId)}/files/${encodeURIComponent(f.id)}`);
}

export async function runBilag(ctx) {
  const { repo, numina } = ctx;
  if (!numina) return { skipped: 'Numina mangler' };
  const out = { retried: 0, booked: 0, kladder: 0, venter: 0 };
  for (const b of await repo.bilagList({ status: ['modtaget'], limit: 10 })) {
    if (!b.numina_attachment_id) continue; // telefonen prøver selv igen
    out.retried += 1;
    await finish(ctx, b, await fileFromNumina(numina, b.numina_attachment_id));
  }
  for (const b of await repo.bilagList({ status: ['gemt'], limit: 25 })) {
    let n;
    try { n = await bookBilag(ctx, b); } catch (err) { n = await repo.updateBilag(b.id, { data: { error: err.message.slice(0, 300) } }); }
    if (n.status === 'bogfoert') out.booked += 1;
    else if (n.status === 'kladde') out.kladder += 1;
    else out.venter += 1;
  }
  return out;
}

const fmtAmount = (n, cur) => `${new Intl.NumberFormat('da-DK', { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(n)} ${cur}`;
const STATUS_TEXT = { bogfoert: 'Bogført', kladde: 'Kladde, kræver svar', numina_kladde: 'Skal afstemmes i Numina', gemt: 'Venter på bankpost', modtaget: 'Ikke læst endnu', ulaeselig: 'Ulæselig, tag nyt billede', kasseret: 'Kasseret' };

// Månedsliste til Eva den 1. i måneden: hendes kontrol af det, der er bogført automatisk.
export async function monthlyReport(ctx) {
  const { repo, google, env } = ctx;
  const now = ctx.now();
  const today = cphDate(now);
  if (today.slice(8) !== '01' || cphHour(now) < 7 || !google || !env.MAILBOX) return { skipped: true };
  const month = addDays(today, -1).slice(0, 7);
  const sync = await repo.sync();
  if (sync.bilagReport === month) return { skipped: true };
  const list = await repo.bilagSince(`${month}-01`, `${today}`);
  const lines = list.filter((b) => b.status !== 'kasseret').map((b) => {
    const r = b.data.read ?? {};
    const acc = (b.data.account && `konto ${b.data.account}`) || '';
    return `- ${r.date ?? '?'}  ${r.supplier ?? '(ikke læst)'}  ${r.total != null ? fmtAmount(r.total, r.currency) : ''}  ${acc}  ${b.paid === 'privat' ? 'udlæg' : 'bank'}  → ${STATUS_TEXT[b.status] ?? b.status}${b.data.attachmentNumber ? ` (bilag ${b.data.attachmentNumber})` : ''}`;
  });
  const open = list.filter((b) => ['kladde', 'numina_kladde', 'ulaeselig', 'modtaget'].includes(b.status)).length;
  const text = [
    `Hej Eva`,
    '',
    `Her er bilagene fra ${month}, ${list.length} i alt.${open ? ` ${open} kræver stadig noget fra dig.` : ' Alle er på plads.'}`,
    'Se dem igennem: står der noget forkert, så sig til, så retter vi det med en modpostering.',
    '',
    ...(lines.length ? lines : ['(ingen bilag i måneden)']),
    '',
    `Åbn bilagene: ${env.APP_URL ?? ''}/#bilag`,
  ].join('\n');
  await google.sendMail(env.MAILBOX, { from: env.MAILBOX, to: env.MAILBOX, subject: `Bilag ${month}: ${list.length} stk.`, text });
  await repo.updateSync({ bilagReport: month });
  return { sent: list.length };
}
