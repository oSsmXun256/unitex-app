-- Prefilter for logical-duplicate search (winner + scores narrow candidates
-- before roster comparison). No behavior change by itself.
CREATE INDEX IF NOT EXISTS idx_matches_winner_scores
  ON matches (winner_side, left_score, right_score);
