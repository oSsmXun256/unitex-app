-- UniteX migration v2: extended external stats snapshots.
-- Additive-only extension of the OCR observation history:
-- - richer per-snapshot fields captured from the profile screen
--   (rank class/RP, battle record, MVP/KO totals, score, streaks, guild,
--   favorite Pokemon),
-- - source_fingerprint to detect duplicate screenshots of the same snapshot
--   (one screenshot == one external_stats row),
-- - match_history_json keeps the raw per-match list as JSON,
-- - external_pokemon_stats stores the season Pokemon table rows linked to the
--   snapshot they were read from.

ALTER TABLE external_stats ADD COLUMN rank_class INTEGER;
ALTER TABLE external_stats ADD COLUMN rank_points INTEGER;
ALTER TABLE external_stats ADD COLUMN mvp_rate REAL;
ALTER TABLE external_stats ADD COLUMN wins INTEGER;
ALTER TABLE external_stats ADD COLUMN losses INTEGER;
ALTER TABLE external_stats ADD COLUMN mvps INTEGER;
ALTER TABLE external_stats ADD COLUMN knockouts INTEGER;
ALTER TABLE external_stats ADD COLUMN score INTEGER;
ALTER TABLE external_stats ADD COLUMN streak_current INTEGER;
ALTER TABLE external_stats ADD COLUMN streak_loss INTEGER;
ALTER TABLE external_stats ADD COLUMN streak_best INTEGER;
ALTER TABLE external_stats ADD COLUMN guild TEXT;
ALTER TABLE external_stats ADD COLUMN favorite_pokemon TEXT;
ALTER TABLE external_stats ADD COLUMN source_fingerprint TEXT;
ALTER TABLE external_stats ADD COLUMN match_history_json TEXT;

-- Snapshot-linked season pokemon rows (same screenshot == same external_stats id).
CREATE TABLE external_pokemon_stats (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  external_stats_id INTEGER NOT NULL REFERENCES external_stats(id) ON DELETE CASCADE,
  slot INTEGER NOT NULL,
  pokemon_name TEXT,
  games INTEGER,
  win_rate REAL
);

CREATE INDEX idx_external_pokemon_stats_ext ON external_pokemon_stats(external_stats_id);
CREATE INDEX idx_external_stats_fingerprint ON external_stats(player_id, source_fingerprint);
