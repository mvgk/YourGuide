import fs from 'node:fs';
export function readCsv(file) {
  const t = fs.readFileSync(file, 'utf8');
  const rows = []; let row = []; let cell = ''; let q = false;
  for (let i = 0; i < t.length; i++) {
    const c = t[i];
    if (q) { if (c === '"') { if (t[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += c; }
    else if (c === '"') q = true;
    else if (c === ';') { row.push(cell); cell = ''; }
    else if (c === '\n') { row.push(cell.replace(/\r$/, '')); rows.push(row); row = []; cell = ''; }
    else cell += c;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  const [h, ...data] = rows.filter((r) => r.length > 1);
  return data.map((r) => Object.fromEntries(h.map((k, i) => [k, r[i] ?? ''])));
}
export const num = (s) => (s === '' || s == null ? 0 : parseFloat(String(s).replace(/\./g, '').replace(',', '.')));
export const iso = (d) => `${d.slice(6, 10)}-${d.slice(3, 5)}-${d.slice(0, 2)}`;
