-- AlterTable
ALTER TABLE "Requirement" ADD COLUMN     "minExperienceMonths" INTEGER,
ADD COLUMN     "requiredLanguages" TEXT[] DEFAULT ARRAY[]::TEXT[],
ADD COLUMN     "roleCategory" TEXT;

-- Hand-written from here.

-- The API validates these fields; the checks below are what the database
-- itself refuses, whoever writes.
--
-- Language codes are a fixed list (ISO 639-1), so the list is checked here.
-- Role categories are a starter list still to be confirmed by the business,
-- so only their shape is checked: the list lives in @ursainyk/contracts and
-- can change without a migration.
ALTER TABLE "Requirement"
  ADD CONSTRAINT "Requirement_min_experience_range"
    CHECK ("minExperienceMonths" IS NULL OR "minExperienceMonths" BETWEEN 0 AND 600),
  ADD CONSTRAINT "Requirement_role_category_shape"
    CHECK ("roleCategory" IS NULL OR "roleCategory" ~ '^[A-Z][A-Z_]{1,39}$'),
  ADD CONSTRAINT "Requirement_required_languages_known"
    CHECK (
      "requiredLanguages" IS NOT NULL
      AND cardinality("requiredLanguages") <= 5
      AND "requiredLanguages" <@ ARRAY['kn','hi','en','ta','te','ml','mr','bn','gu','pa','or','ur','as']::TEXT[]
    );

-- Candidate languages were free text ("Kannada", "kn", " Hindi"). Matching
-- compares them with a requirement's codes, so existing values are brought to
-- the stored form the API now writes: trimmed, lower case, a known name
-- replaced by its code, duplicates removed, order kept. A language outside
-- the list is kept as typed.
DO $$
BEGIN
  -- "Candidate" has FORCE row level security: without a scope a
  -- non-superuser role would update zero rows.
  PERFORM set_config('app.territory_ids', '*', true);

  WITH alias(name, code) AS (
    VALUES ('kannada','kn'), ('hindi','hi'), ('english','en'), ('tamil','ta'),
           ('telugu','te'), ('malayalam','ml'), ('marathi','mr'),
           ('bengali','bn'), ('bangla','bn'), ('gujarati','gu'),
           ('punjabi','pa'), ('odia','or'), ('oriya','or'), ('urdu','ur'),
           ('assamese','as')
  ),
  stored AS (
    SELECT c."id",
           COALESCE(
             (SELECT array_agg(v ORDER BY first_at)
                FROM (SELECT COALESCE(a.code, lower(btrim(u.l))) AS v,
                             min(u.ord) AS first_at
                        FROM unnest(c."languages") WITH ORDINALITY AS u(l, ord)
                        LEFT JOIN alias a ON a.name = lower(btrim(u.l))
                       WHERE btrim(u.l) <> ''
                       GROUP BY 1) d),
             ARRAY[]::TEXT[]) AS languages
      FROM "Candidate" c
  )
  UPDATE "Candidate" c SET "languages" = s.languages
    FROM stored s
   WHERE s."id" = c."id" AND c."languages" IS DISTINCT FROM s.languages;
END $$;
