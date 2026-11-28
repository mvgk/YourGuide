-- Push-abonnementer pr. enhed, beskeder der venter på at blive hentet af telefonen,
-- og en log, så den samme besked ikke sendes to gange.
CREATE TABLE push_subscriptions (
  endpoint TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX push_subscriptions_email ON push_subscriptions(email);

CREATE TABLE notifications (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  url TEXT,
  created_at TEXT NOT NULL,
  delivered INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX notifications_pending ON notifications(email, delivered);

CREATE TABLE notify_log (
  key TEXT PRIMARY KEY,
  created_at TEXT NOT NULL
);
