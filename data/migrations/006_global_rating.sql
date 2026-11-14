-- UniteX MMR is a global rating that persists across official UNITE seasons.
-- season_id on player_ratings is provenance (the season active when the row
-- was generated), NOT a partition key. There is exactly one current row per
-- player across all seasons.
--
-- Repair pre-existing violations before enforcing the new invariants:
-- 1. A player may hold several is_current=1 rows in different seasons
--    (the old partial index was per (player_id, season_id)).
--    Keep the newest row (max id) as the single current row.
UPDATE player_ratings SET is_current = 0
WHERE is_current = 1 AND id NOT IN (
  SELECT MAX(id) FROM player_ratings WHERE is_current = 1 GROUP BY player_id
);

-- 2. More than one season may be flagged active (no constraint existed).
--    Keep the earliest active season and deactivate the rest.
UPDATE seasons SET is_active = 0
WHERE is_active = 1 AND id NOT IN (
  SELECT MIN(id) FROM seasons WHERE is_active = 1
);

DROP INDEX IF EXISTS idx_player_ratings_current;
CREATE UNIQUE INDEX idx_player_ratings_current ON player_ratings (player_id) WHERE is_current = 1;

CREATE UNIQUE INDEX IF NOT EXISTS idx_seasons_single_active ON seasons (is_active) WHERE is_active = 1;
