-- Rating row roles: exactly one immutable profile seed per player, explicit
-- manual adjustments, and replay-generated match rows.
--
--   source = 'profile-seed'       creation-time baseline (1 per player, replay start)
--   source = 'manual-adjustment'  explicit admin/profile correction (replay event)
--   source = 'match'              chronological replay output
--
-- Legacy rows used source='profile' for both seeds and adjustments. Promote
-- the oldest non-match row per player to the seed and demote the rest to
-- adjustments so no correction is silently lost by future replays.
UPDATE player_ratings SET source = 'manual-adjustment'
WHERE match_id IS NULL AND source = 'profile';

UPDATE player_ratings SET source = 'profile-seed'
WHERE id IN (
  SELECT MIN(id) FROM player_ratings WHERE match_id IS NULL GROUP BY player_id
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_player_ratings_seed
  ON player_ratings (player_id) WHERE source = 'profile-seed';
