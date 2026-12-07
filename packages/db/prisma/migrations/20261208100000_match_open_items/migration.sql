-- AddForeignKey
ALTER TABLE "MatchPolicyState" ADD CONSTRAINT "MatchPolicyState_activeModelId_fkey" FOREIGN KEY ("activeModelId") REFERENCES "MatchModel"("id") ON DELETE SET NULL ON UPDATE CASCADE;


-- Hand-written from here (ADR-0021).

-- A decided suggestion also keeps who proposed it and the showing it stood
-- for. (Its reasons and its note may still be erased.)
CREATE OR REPLACE FUNCTION match_suggestion_guard() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'MatchSuggestion rows are never deleted (ADR-0021)';
  END IF;

  IF NEW."requirementId" <> OLD."requirementId" OR NEW."candidateId" <> OLD."candidateId" THEN
    RAISE EXCEPTION 'MatchSuggestion: the pair cannot change (ADR-0021)';
  END IF;

  IF NEW."status" <> OLD."status" THEN
    IF NOT (OLD."status" = 'SUGGESTED'
            OR (OLD."status" IN ('EXPIRED', 'WITHDRAWN') AND NEW."status" = 'SUGGESTED')) THEN
      RAISE EXCEPTION 'MatchSuggestion: % to % is not allowed (ADR-0021)', OLD."status", NEW."status";
    END IF;
  ELSIF OLD."status" IN ('ACCEPTED', 'DISMISSED') THEN
    IF NEW."decidedById" IS DISTINCT FROM OLD."decidedById"
       OR NEW."decidedAt" IS DISTINCT FROM OLD."decidedAt"
       OR NEW."dismissReasonCode" IS DISTINCT FROM OLD."dismissReasonCode"
       OR NEW."source" IS DISTINCT FROM OLD."source"
       OR NEW."territoryId" IS DISTINCT FROM OLD."territoryId"
       OR NEW."rank" IS DISTINCT FROM OLD."rank"
       OR NEW."suggestedById" IS DISTINCT FROM OLD."suggestedById"
       OR NEW."currentExposureId" IS DISTINCT FROM OLD."currentExposureId"
       OR (NEW."dismissNote" IS DISTINCT FROM OLD."dismissNote" AND NEW."dismissNote" IS NOT NULL)
       OR (NEW."explanation" IS DISTINCT FROM OLD."explanation" AND NEW."explanation" IS NOT NULL) THEN
      RAISE EXCEPTION 'MatchSuggestion: a decided suggestion is not changed (ADR-0021)';
    END IF;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
