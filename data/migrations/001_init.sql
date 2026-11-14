-- UniteX initial schema.
-- Identity / External Stats (history) / UniteX Rating (history) / Seasons.

CREATE TABLE seasons (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE,
  is_active INTEGER NOT NULL DEFAULT 0,
  started_at TEXT,
  ended_at TEXT
);

CREATE TABLE players (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  discord_user_id TEXT UNIQUE,
  uid TEXT UNIQUE,
  unite_name TEXT NOT NULL,
  unite_name_normalized TEXT NOT NULL,
  main_role TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX idx_players_name_norm ON players (unite_name_normalized);
CREATE UNIQUE INDEX idx_players_discord ON players (discord_user_id) WHERE discord_user_id IS NOT NULL;
CREATE UNIQUE INDEX idx_players_uid ON players (uid) WHERE uid IS NOT NULL;

CREATE TABLE external_stats (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  player_id INTEGER NOT NULL REFERENCES players (id) ON DELETE CASCADE,
  season_id INTEGER REFERENCES seasons (id),
  rank TEXT,
  rating REAL,
  win_rate REAL,
  battles INTEGER,
  observed_at TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'ocr',
  raw_payload TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX idx_external_stats_player ON external_stats (player_id, observed_at);

CREATE TABLE player_ratings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  player_id INTEGER NOT NULL REFERENCES players (id) ON DELETE CASCADE,
  season_id INTEGER REFERENCES seasons (id),
  mu REAL NOT NULL,
  sigma REAL NOT NULL,
  games INTEGER NOT NULL DEFAULT 0,
  is_current INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL
);

CREATE INDEX idx_player_ratings_player ON player_ratings (player_id, is_current);
