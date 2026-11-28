-- YourGuide turregister. Kunder og ture gemmes som JSON-dokumenter med de felter,
-- der søges/sorteres på, som rigtige kolonner.
CREATE TABLE customers (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  data TEXT NOT NULL
);

CREATE TABLE tours (
  id TEXT PRIMARY KEY,
  customer_id TEXT NOT NULL REFERENCES customers(id),
  date TEXT NOT NULL,
  status TEXT NOT NULL,
  data TEXT NOT NULL
);
CREATE INDEX tours_date ON tours(date);
CREATE INDEX tours_status ON tours(status);

-- Indstillinger, synkroniseringsstatus og hemmeligheder (ICS-token).
CREATE TABLE kv (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- Engangskoder til login. Koden gemmes kun som HMAC.
CREATE TABLE login_codes (
  email TEXT PRIMARY KEY,
  code_hash TEXT NOT NULL,
  expires INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0
);

-- Mails fra indbakken, som appen har set. Hver mail behandles én gang.
CREATE TABLE mails (
  id TEXT PRIMARY KEY,
  thread_id TEXT,
  message_id_header TEXT,
  received TEXT,
  from_addr TEXT,
  from_name TEXT,
  subject TEXT,
  snippet TEXT,
  kind TEXT NOT NULL,          -- forespoergsel | andet | ubehandlet | ignoreret | fejl
  tour_id TEXT,
  note TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX mails_kind ON mails(kind);

-- Filer, der allerede er lagt i arkivet i Google Drive.
CREATE TABLE archive_files (
  key TEXT PRIMARY KEY,
  drive_id TEXT NOT NULL,
  name TEXT NOT NULL,
  created_at TEXT NOT NULL
);
