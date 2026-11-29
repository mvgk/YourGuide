// Natligt arkiv i Google Drive: posteringer, fakturaer og bilag fra Numina samt
// en kopi af turregistret. Kopien er Evas egen sikkerhed for de 5 års opbevaring.

const FOLDER = 'YourGuide arkiv';
const safe = (s) => String(s ?? '').replace(/[^\p{L}\p{N}._ -]/gu, '_').slice(0, 120) || 'fil';

function csv(rows, cols) {
  const cell = (v) => {
    const s = v == null ? '' : String(v);
    return /[";\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return `﻿${[cols.join(';'), ...rows.map((r) => cols.map((c) => cell(r[c])).join(';'))].join('\r\n')}\r\n`;
}

// Arkivet ligger i den delte drev "YourGuide regnskab" (ARCHIVE_DRIVE_ID), så det ejes af
// organisationen og ikke af en enkelt brugerkonto.
export async function folders({ google, repo, user, driveId }) {
  let f = await repo.kvGet('archiveFolders');
  if (!f) {
    const root = await google.ensureFolder(user, FOLDER, null, driveId);
    f = await repo.kvSet('archiveFolders', {
      root,
      fakturaer: await google.ensureFolder(user, 'Fakturaer', root, driveId),
      bilag: await google.ensureFolder(user, 'Bilag', root, driveId),
    });
  }
  return f;
}

// Fast fil, der overskrives ved hver kørsel (fx posteringer.csv).
async function putFixed(ctx, key, name, parent, mimeType, data) {
  const { google, repo, user } = ctx;
  const known = await repo.archived(key);
  if (known) {
    try {
      await google.replaceFile(user, known.drive_id, { mimeType, data });
      return;
    } catch (err) {
      if (err.status !== 404) throw err;
    }
  }
  await repo.markArchived(key, await google.uploadFile(user, { name, parent, mimeType, data }), name);
}

export async function runArchive({ env, repo, google, numina, today, pdfDelayMs = 1100 }) {
  const user = env.MAILBOX;
  const ctx = { google, repo, user, driveId: env.ARCHIVE_DRIVE_ID || null };
  const f = await folders(ctx);
  const summary = { posteringer: 0, fakturaer: 0, nyePdf: 0, nyeBilag: 0 };

  await putFixed(ctx, 'turregister', 'turregister.json', f.root, 'application/json', JSON.stringify(await repo.exportAll(), null, 1));

  if (numina) {
    const entries = await numina.paged('/v1/ledger-entries', 'entries', { from: '2000-01-01', to: today, include_reversed: 'true' }, 1000);
    summary.posteringer = entries.length;
    await putFixed(ctx, 'posteringer.csv', 'posteringer.csv', f.root, 'text/csv', csv(entries, [
      'date', 'entry_number', 'account_number', 'account_name', 'text', 'amount', 'currency', 'amount_dkk',
      'vat_code', 'attachment_number', 'entry_type', 'reverses', 'reversed_by', 'id', 'transaction_id',
    ]));

    const invoices = await numina.paged('/v1/invoices', 'invoices');
    summary.fakturaer = invoices.length;
    for (const inv of invoices) {
      if (inv.status === 'draft' || inv.type === 'offer' || !inv.invoice_number) continue;
      const key = `pdf:${inv.id}`;
      if (await repo.archived(key)) continue;
      const name = `${inv.type === 'creditNote' ? 'kreditnota' : 'faktura'}-${inv.invoice_number}.pdf`;
      const data = await numina.binary(`/v1/invoices/${inv.id}/pdf`);
      await repo.markArchived(key, await google.uploadFile(user, { name, parent: f.fakturaer, mimeType: 'application/pdf', data }), name);
      summary.nyePdf += 1;
      if (pdfDelayMs) await new Promise((r) => setTimeout(r, pdfDelayMs)); // Numina tillader 60 PDF'er i minuttet
    }

    const attachments = await numina.paged('/v1/attachments', 'attachments', { is_empty: 'false' });
    for (const a of attachments) {
      const files = a.files ?? (await numina.request('GET', `/v1/attachments/${a.id}`)).files ?? [];
      for (const file of files) {
        const key = `bilag:${a.id}:${file.id}`;
        if (await repo.archived(key)) continue;
        if (await repo.archived(`bilag-att:${a.id}`)) continue; // fotograferet i appen: kopien ligger der allerede
        const name = safe(`${a.booked_accounting_year ?? a.year ?? 'x'}-${a.attachment_number ?? 'x'}-${file.file_name ?? file.id}`);
        const data = await numina.binary(`/v1/attachments/${a.id}/files/${file.id}`);
        await repo.markArchived(key, await google.uploadFile(user, { name, parent: f.bilag, mimeType: 'application/octet-stream', data }), name);
        summary.nyeBilag += 1;
      }
    }
  }
  return { tidspunkt: new Date().toISOString(), folderId: f.root, ...summary };
}
