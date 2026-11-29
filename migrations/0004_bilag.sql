-- Bilag fotograferet i appen. Filen ligger i Numina (bilagsindbakken) og som kopi i Drive;
-- her gemmes kun status, det Claude læste, og hvordan bilaget blev bogført.
CREATE TABLE bilag (
  id TEXT PRIMARY KEY,              -- telefonens id, så et genforsøg ikke giver to bilag
  created_at TEXT NOT NULL,
  created_by TEXT NOT NULL,
  status TEXT NOT NULL,             -- modtaget | ulaeselig | gemt | kladde | numina_kladde | bogfoert | kasseret
  sha256 TEXT NOT NULL,
  mime TEXT NOT NULL,
  size INTEGER NOT NULL,
  paid TEXT NOT NULL DEFAULT 'bank',-- bank | privat
  numina_attachment_id TEXT,
  drive_id TEXT,
  data TEXT NOT NULL DEFAULT '{}',  -- læst indhold, konto, tur, bankpost, posteringer og beskeder (JSON)
  updated_at TEXT NOT NULL
);
CREATE INDEX bilag_status ON bilag(status);
CREATE INDEX bilag_sha ON bilag(sha256);
