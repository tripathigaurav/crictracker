-- CricTracker v2 — Cloudflare D1 (SQLite) Schema
-- Apply locally:  wrangler d1 execute crictracker --local --file=worker/schema.sql
-- Apply remote:   wrangler d1 execute crictracker --remote --file=worker/schema.sql

PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS players (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  name_lower TEXT NOT NULL UNIQUE,
  cricheroes_profile_id TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS matches (
  id TEXT PRIMARY KEY,
  date TEXT NOT NULL,
  cricheroes_url TEXT NOT NULL DEFAULT '',
  total_cost REAL NOT NULL DEFAULT 0,
  per_player_cost REAL NOT NULL DEFAULT 0,
  pay_to TEXT NOT NULL,
  pay_to_upi TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'checkin',
  write_token TEXT NOT NULL,
  split_mode TEXT NOT NULL DEFAULT 'equal',
  accent_color TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS match_players (
  match_id TEXT NOT NULL,
  player_id TEXT NOT NULL,
  amount_owed REAL NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  is_fixed INTEGER NOT NULL DEFAULT 0, -- 1 = organizer set this amount; others split the rest
  PRIMARY KEY (match_id, player_id),
  FOREIGN KEY (match_id) REFERENCES matches(id) ON DELETE CASCADE,
  FOREIGN KEY (player_id) REFERENCES players(id) ON DELETE RESTRICT
);

CREATE TABLE IF NOT EXISTS payment_events (
  id TEXT PRIMARY KEY,
  match_id TEXT NOT NULL,
  player_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  amount REAL NOT NULL DEFAULT 0,
  actor TEXT NOT NULL DEFAULT 'player',
  note TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  FOREIGN KEY (match_id) REFERENCES matches(id) ON DELETE CASCADE,
  FOREIGN KEY (player_id) REFERENCES players(id) ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS idx_match_players_player ON match_players(player_id);
CREATE INDEX IF NOT EXISTS idx_payment_events_match ON payment_events(match_id, created_at);
CREATE INDEX IF NOT EXISTS idx_payment_events_match_player ON payment_events(match_id, player_id, created_at);
CREATE INDEX IF NOT EXISTS idx_payment_events_player ON payment_events(player_id);
CREATE INDEX IF NOT EXISTS idx_matches_date ON matches(date DESC, created_at DESC);
