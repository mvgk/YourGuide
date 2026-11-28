-- Forslag fra indbakken, som Eva skal godkende eller afvise (fx ændring af en bekræftet tur).
CREATE TABLE suggestions (
  id TEXT PRIMARY KEY,
  mail_id TEXT,
  tour_id TEXT,
  kind TEXT NOT NULL,          -- aendring | aflysning | info
  summary TEXT NOT NULL,
  payload TEXT NOT NULL,       -- JSON med ændringerne
  status TEXT NOT NULL,        -- afventer | godkendt | afvist
  created_at TEXT NOT NULL,
  decided_at TEXT
);
CREATE INDEX suggestions_status ON suggestions(status);

ALTER TABLE mails ADD COLUMN category TEXT;
ALTER TABLE mails ADD COLUMN summary TEXT;
ALTER TABLE mails ADD COLUMN draft_id TEXT;
