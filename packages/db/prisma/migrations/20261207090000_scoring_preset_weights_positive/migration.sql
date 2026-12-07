-- Hand-written. An active scoring preset must be able to produce a score.
--
-- The engine normalises weights by their sum, so an all-zero preset cannot
-- score anyone. One could be saved and made active; the next approval then
-- failed after the candidate was already marked APPROVED, leaving an approved
-- candidate with no score.
--
-- Only the ACTIVE preset is constrained. Inactive presets are history, kept
-- so old scores stay recomputable, and a bad active preset must still be
-- allowed to become inactive when a good one replaces it.

CREATE OR REPLACE FUNCTION scoring_weights_total(w jsonb) RETURNS numeric AS $$
  SELECT COALESCE((w->>'qualification')::numeric, 0)
       + COALESCE((w->>'education')::numeric, 0)
       + COALESCE((w->>'totalExp')::numeric, 0)
       + COALESCE((w->>'relevantExp')::numeric, 0)
       + COALESCE((w->>'language')::numeric, 0)
       + COALESCE((w->>'locationFlexibility')::numeric, 0)
$$ LANGUAGE sql IMMUTABLE;

-- An active preset that cannot score is switched off rather than left to fail
-- every approval. Approvals then refuse with "no active scoring preset" until
-- Ops saves a usable one, which also scores anyone left without a score.
DO $$
DECLARE bad bigint;
BEGIN
  UPDATE "ScoringPreset" SET "active" = false
   WHERE "active" AND scoring_weights_total("weights") <= 0;
  GET DIAGNOSTICS bad = ROW_COUNT;
  IF bad > 0 THEN
    RAISE WARNING 'deactivated % active scoring preset(s) whose weights sum to zero; save a new preset before approving candidates', bad;
  END IF;
END $$;

ALTER TABLE "ScoringPreset"
  ADD CONSTRAINT "ScoringPreset_active_weights_positive"
  CHECK (NOT "active" OR scoring_weights_total("weights") > 0);
