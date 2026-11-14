-- UniteX match-result imports and rating provenance.
-- Match data is append-only and keyed by the browser-computed source fingerprint.

CREATE TABLE matches (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source_fingerprint TEXT NOT NULL UNIQUE,
  winner_side TEXT NOT NULL CHECK (winner_side IN ('left', 'right')),
  left_score INTEGER NOT NULL,
  right_score INTEGER NOT NULL,
  observed_at TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'ocr',
  confirmed_at TEXT,
  rating_updated INTEGER NOT NULL DEFAULT 0 CHECK (rating_updated IN (0, 1)),
  raw_payload TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE match_players (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  match_id INTEGER NOT NULL REFERENCES matches (id) ON DELETE CASCADE,
  side TEXT NOT NULL CHECK (side IN ('left', 'right')),
  slot INTEGER NOT NULL CHECK (slot BETWEEN 1 AND 5),
  player_id INTEGER REFERENCES players (id) ON DELETE SET NULL,
  player_name TEXT NOT NULL,
  pokemon TEXT,
  level INTEGER,
  score INTEGER,
  kos INTEGER,
  assists INTEGER,
  performance INTEGER,
  damage_dealt INTEGER,
  damage_dealt_pct REAL,
  damage_taken INTEGER,
  damage_taken_pct REAL,
  healing INTEGER,
  healing_pct REAL,
  raw_payload TEXT,
  UNIQUE (match_id, side, slot)
);

CREATE INDEX idx_matches_created ON matches (created_at DESC, id DESC);
CREATE INDEX idx_match_players_match ON match_players (match_id, side, slot);
CREATE INDEX idx_match_players_player ON match_players (player_id, match_id);

ALTER TABLE player_ratings ADD COLUMN match_id INTEGER REFERENCES matches (id) ON DELETE SET NULL;
ALTER TABLE player_ratings ADD COLUMN source TEXT NOT NULL DEFAULT 'profile';
CREATE INDEX idx_player_ratings_match ON player_ratings (match_id);
