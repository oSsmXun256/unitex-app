-- UniteX migration: enforce single current rating per player & season.
-- Application code archives the previous row before inserting a new current
-- one within a transaction; this index guarantees the invariant at DB level.
CREATE UNIQUE INDEX idx_player_ratings_current ON player_ratings (player_id, season_id) WHERE is_current = 1;
