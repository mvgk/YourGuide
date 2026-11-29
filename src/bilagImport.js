// Bilag, der ikke fotograferes i appen, kan hentes ind på to måder:
//  1. Læg filen i mappen "Bilag til import" i det delte drev "YourGuide regnskab".
//  2. Giv en mail mærket "Bilag" i Gmail, eller videresend den til eva+bilag@yourguide.dk.
// Begge kører gennem samme flow som bilag-ikonet (Numina, Drive-kopi, Claude, bogføring).
// Står "privat" eller "udlæg" i filnavnet eller emnet, behandles bilaget som udlæg.
import { receiveBilag, MIME, MAX_BYTES } from './bilag.js';
import { allowedEmails } from './auth.js';
import { notify } from './notify.js';

const PER_RUN = 5;            // Claude bruger ~10 sek. pr. bilag; resten tages ved næste kørsel
const MIN_IMAGE = 20 * 1024;  // mindre billeder i mails er logoer og signaturer
const DONE = 'Bilag/Importeret';
const NOFILE = 'Bilag/Uden fil';
const EXT = { pdf: 'application/pdf', jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png' };

const paidFrom = (text) => (/privat|udl[æa]e?g/i.test(text ?? '') ? 'privat' : 'bank');
function mimeOf(mime, name) {
  if (MIME[mime]) return mime;
  return EXT[String(name ?? '').toLowerCase().split('.').pop()] ?? null;
}

// Samme kilde giver altid samme bilags-id, så en fil aldrig importeres to gange.
async function stableId(key) {
  const h = [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(key)))].map((b) => b.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

export async function importFolders(ctx) {
  const { google, repo, env } = ctx;
  let f = await repo.kvGet('importFolders');
  if (!f) {
    const driveId = env.ARCHIVE_DRIVE_ID || null;
    const root = await google.ensureFolder(env.MAILBOX, 'Bilag til import', driveId, driveId);
    f = await repo.kvSet('importFolders', {
      root,
      done: await google.ensureFolder(env.MAILBOX, 'Importeret', root, driveId),
      failed: await google.ensureFolder(env.MAILBOX, 'Kunne ikke importeres', root, driveId),
    });
  }
  return f;
}

async function fromDrive(ctx, budget, out) {
  const { google, env } = ctx;
  const user = env.MAILBOX;
  const f = await importFolders(ctx);
  for (const file of await google.listFiles(user, f.root, env.ARCHIVE_DRIVE_ID || null)) {
    if (budget.left <= 0) break;
    const mime = mimeOf(file.mimeType, file.name);
    if (!mime || Number(file.size) > MAX_BYTES) {
      await google.moveFile(user, file.id, f.root, f.failed);
      out.afvist.push(`${file.name}: ${mime ? 'større end 10 MB' : 'kun PDF, JPG og PNG'}`);
      continue;
    }
    budget.left -= 1;
    const data = await google.download(user, file.id);
    const b = await receiveBilag(ctx, {
      id: await stableId(`drev:${file.id}`), data, mime, paid: paidFrom(file.name), user: 'drev',
      source: { type: 'drev', name: file.name },
    });
    await google.moveFile(user, file.id, f.root, f.done);
    out.drev.push(`${file.name}: ${b.duplicate ? 'allerede gemt' : b.status}`);
  }
}

function attachments(part, acc = []) {
  if (part.filename && part.body?.attachmentId) acc.push(part);
  for (const p of part.parts ?? []) attachments(p, acc);
  return acc;
}

async function fromGmail(ctx, budget, out) {
  const { google } = ctx;
  for (const user of allowedEmails(ctx.env)) {
    if (budget.left <= 0) break;
    await google.label(user, 'Bilag'); // findes, så det kan vælges i Gmail
    const [local, domain] = user.split('@');
    const q = `(label:bilag OR deliveredto:${local}+bilag@${domain}) -label:bilag-importeret -label:bilag-uden-fil newer_than:90d`;
    for (const { id } of await google.listMessages(user, q, 10)) {
      if (budget.left <= 0) break;
      const msg = await google.getMessage(user, id);
      const h = Object.fromEntries((msg.payload?.headers ?? []).map((x) => [x.name.toLowerCase(), x.value]));
      const files = attachments(msg.payload ?? {})
        .map((p) => ({ p, mime: mimeOf(p.mimeType, p.filename) }))
        .filter(({ p, mime }) => mime && !(mime.startsWith('image/') && (p.body.size ?? 0) < MIN_IMAGE) && (p.body.size ?? 0) <= MAX_BYTES);
      if (!files.length) {
        await google.addLabel(user, id, NOFILE);
        out.udenFil.push(h.subject ?? '(uden emne)');
        await notify(ctx, { type: 'bilag', title: 'Bilag-mail uden vedhæftet fil', body: `"${h.subject ?? ''}" havde ingen PDF eller billede. Gem kvitteringen som PDF og læg den i "Bilag til import".`, url: '/#bilag', key: `bilagmail:${id}` }).catch(() => {});
        continue;
      }
      for (const { p, mime } of files) {
        budget.left -= 1;
        const data = await google.getAttachment(user, id, p.body.attachmentId);
        const b = await receiveBilag(ctx, {
          id: await stableId(`mail:${user}:${id}:${p.partId}`), data, mime, paid: paidFrom(h.subject), user,
          source: { type: 'mail', subject: h.subject ?? '', from: h.from ?? '', file: p.filename },
        });
        out.mail.push(`${p.filename}: ${b.duplicate ? 'allerede gemt' : b.status}`);
      }
      // Mærkes først, når alle filer er modtaget. Afbrydes kørslen, tages mailen igen (id'erne er faste).
      await google.addLabel(user, id, DONE);
    }
  }
}

export async function runImport(ctx) {
  if (!ctx.google || !ctx.env.MAILBOX || !ctx.numina) return { skipped: true };
  const out = { drev: [], mail: [], afvist: [], udenFil: [] };
  const budget = { left: PER_RUN };
  await fromDrive(ctx, budget, out);
  await fromGmail(ctx, budget, out);
  return out;
}
