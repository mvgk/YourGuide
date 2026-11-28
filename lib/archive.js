// Natligt arkiv: en lokal kopi af bogføringen i Numina (posteringer, fakturaer, bilag)
// plus turregistret. Kopien er Evas egen sikkerhed for de 5 års opbevaring, hvis
// Numina lukker eller hun skifter system. Den kan hentes som zip fra appen.
import { mkdir, writeFile, readFile, readdir, stat, copyFile } from 'node:fs/promises';
import { deflateRawSync, crc32 } from 'node:zlib';
import path from 'node:path';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const safe = (s) => String(s ?? '').replace(/[^\p{L}\p{N}._ -]/gu, '_').slice(0, 120) || 'fil';

async function readJson(file, fallback) {
  try { return JSON.parse(await readFile(file, 'utf8')); } catch { return fallback; }
}

function csv(rows, cols) {
  const cell = (v) => {
    const s = v == null ? '' : String(v);
    return /[";\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return `﻿${[cols.join(';'), ...rows.map((r) => cols.map((c) => cell(r[c])).join(';'))].join('\r\n')}\r\n`;
}

export async function runArchive({ numina, dataDir, storeFile, today, timestamp = new Date(), pdfDelayMs = 1100 }) {
  const dir = path.join(dataDir, 'arkiv');
  await mkdir(path.join(dir, 'fakturaer'), { recursive: true });
  await mkdir(path.join(dir, 'bilag'), { recursive: true });
  const manifestFile = path.join(dir, '.hentet.json');
  const manifest = await readJson(manifestFile, { files: {} });
  const saveManifest = () => writeFile(manifestFile, JSON.stringify(manifest));
  const summary = { posteringer: 0, fakturaer: 0, nyePdf: 0, nyeBilag: 0 };

  const entries = await numina.paged('/v1/ledger-entries', 'entries', { from: '2000-01-01', to: today, include_reversed: 'true' }, 1000);
  summary.posteringer = entries.length;
  await writeFile(path.join(dir, 'posteringer.json'), JSON.stringify(entries, null, 1));
  await writeFile(path.join(dir, 'posteringer.csv'), csv(entries, [
    'date', 'entry_number', 'account_number', 'account_name', 'text', 'amount', 'currency', 'amount_dkk',
    'vat_code', 'attachment_number', 'entry_type', 'reverses', 'reversed_by', 'id', 'transaction_id',
  ]));

  const invoices = await numina.paged('/v1/invoices', 'invoices');
  summary.fakturaer = invoices.length;
  await writeFile(path.join(dir, 'fakturaer.json'), JSON.stringify(invoices, null, 1));
  for (const inv of invoices) {
    if (inv.status === 'draft' || inv.type === 'offer' || !inv.invoice_number) continue;
    const key = `pdf:${inv.id}`;
    if (manifest.files[key]) continue;
    const name = `${inv.type === 'creditNote' ? 'kreditnota' : 'faktura'}-${inv.invoice_number}.pdf`;
    await writeFile(path.join(dir, 'fakturaer', name), await numina.binary(`/v1/invoices/${inv.id}/pdf`));
    manifest.files[key] = name;
    summary.nyePdf += 1;
    await saveManifest();
    await sleep(pdfDelayMs); // Numina tillader 60 PDF'er i minuttet
  }

  const attachments = await numina.paged('/v1/attachments', 'attachments', { is_empty: 'false' });
  for (const a of attachments) {
    const files = a.files ?? (await numina.request('GET', `/v1/attachments/${a.id}`)).files ?? [];
    const folder = safe(`${a.booked_accounting_year ?? a.year ?? 'uden-aar'}-${a.attachment_number ?? 'x'}-${a.id.slice(0, 8)}`);
    for (const f of files) {
      const key = `bilag:${a.id}:${f.id}`;
      if (manifest.files[key]) continue;
      await mkdir(path.join(dir, 'bilag', folder), { recursive: true });
      const name = safe(f.file_name ?? f.name ?? f.id);
      await writeFile(path.join(dir, 'bilag', folder, name), await numina.binary(`/v1/attachments/${a.id}/files/${f.id}`));
      manifest.files[key] = `${folder}/${name}`;
      summary.nyeBilag += 1;
      await saveManifest();
    }
  }
  await writeFile(path.join(dir, 'bilag.json'), JSON.stringify(attachments, null, 1));

  await copyFile(storeFile, path.join(dir, 'turregister.json'));
  const info = { tidspunkt: timestamp.toISOString(), ...summary };
  await writeFile(path.join(dir, 'sidst-opdateret.json'), JSON.stringify(info, null, 1));
  await saveManifest();
  return info;
}

// ---- Minimal zip-skriver (deflate), så arkivet kan hentes uden ekstra afhængigheder ----

async function walk(root, rel = '') {
  const out = [];
  for (const name of (await readdir(path.join(root, rel))).sort()) {
    if (name.startsWith('.')) continue;
    const r = rel ? `${rel}/${name}` : name;
    const s = await stat(path.join(root, r));
    if (s.isDirectory()) out.push(...(await walk(root, r)));
    else out.push({ rel: r, mtime: s.mtime });
  }
  return out;
}

function dosTime(d) {
  return {
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2),
    date: ((Math.max(d.getFullYear(), 1980) - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
  };
}

export async function zipDirectory(root, prefix = 'arkiv') {
  const parts = [];
  const central = [];
  let offset = 0;
  for (const f of await walk(root)) {
    const data = await readFile(path.join(root, f.rel));
    const packed = deflateRawSync(data);
    const name = Buffer.from(`${prefix}/${f.rel}`, 'utf8');
    const { time, date } = dosTime(f.mtime);
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(8, 8); local.writeUInt16LE(time, 10); local.writeUInt16LE(date, 12);
    local.writeUInt32LE(crc, 14); local.writeUInt32LE(packed.length, 18); local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26); local.writeUInt16LE(0, 28);
    parts.push(local, name, packed);
    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0); cd.writeUInt16LE(20, 4); cd.writeUInt16LE(20, 6); cd.writeUInt16LE(0x0800, 8);
    cd.writeUInt16LE(8, 10); cd.writeUInt16LE(time, 12); cd.writeUInt16LE(date, 14); cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(packed.length, 20); cd.writeUInt32LE(data.length, 24); cd.writeUInt16LE(name.length, 28);
    cd.writeUInt32LE(offset, 42);
    central.push(cd, name);
    offset += local.length + name.length + packed.length;
  }
  const cdBuf = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(central.length / 2, 8); end.writeUInt16LE(central.length / 2, 10);
  end.writeUInt32LE(cdBuf.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, cdBuf, end]);
}
