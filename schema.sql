-- The tracker creates and upgrades these itself on first use; this file is for
-- reference or for creating them by hand:
--   npx wrangler d1 execute ai-crawler-tracker --remote --file schema.sql

CREATE TABLE IF NOT EXISTS bot_daily (site TEXT NOT NULL, day TEXT NOT NULL, bot TEXT NOT NULL, operator TEXT NOT NULL, kind TEXT NOT NULL, checked INTEGER NOT NULL, requests INTEGER NOT NULL, real INTEGER NOT NULL, read INTEGER NOT NULL, blocked INTEGER NOT NULL, redirected INTEGER NOT NULL, not_found INTEGER NOT NULL, fake INTEGER NOT NULL, verified INTEGER NOT NULL DEFAULT 0, denied INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (site, day, bot)) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS bot_pages (site TEXT NOT NULL, day TEXT NOT NULL, bot TEXT NOT NULL, kind TEXT NOT NULL, path TEXT NOT NULL, read INTEGER NOT NULL, blocked INTEGER NOT NULL, other INTEGER NOT NULL, PRIMARY KEY (site, day, bot, path)) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS bot_runs (site TEXT NOT NULL, day TEXT NOT NULL, at INTEGER NOT NULL, groups INTEGER NOT NULL, truncated INTEGER NOT NULL, state TEXT NOT NULL DEFAULT 'complete', PRIMARY KEY (site, day)) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS bot_pages_day ON bot_pages (day);

CREATE TABLE IF NOT EXISTS tracker_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID;
-- The tracker records the schema version itself once it has checked the tables.

