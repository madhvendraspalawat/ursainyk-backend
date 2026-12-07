// Controlled vocabularies shared by candidates and requirements. Matching
// compares these values, so both sides must use the same ones.
//
// Changing a list is a contract change: clients render the options from the
// OpenAPI enum.

/** ISO 639-1 codes of the languages a candidate may speak or a job may need. */
export const LANGUAGE_CODES = [
  'kn',
  'hi',
  'en',
  'ta',
  'te',
  'ml',
  'mr',
  'bn',
  'gu',
  'pa',
  'or',
  'ur',
  'as',
] as const;
export type LanguageCode = (typeof LANGUAGE_CODES)[number];

/** Names people type, mapped to the code. Keys are lower case. */
const LANGUAGE_ALIASES: Record<string, LanguageCode> = {
  kannada: 'kn',
  hindi: 'hi',
  english: 'en',
  tamil: 'ta',
  telugu: 'te',
  malayalam: 'ml',
  marathi: 'mr',
  bengali: 'bn',
  bangla: 'bn',
  gujarati: 'gu',
  punjabi: 'pa',
  odia: 'or',
  oriya: 'or',
  urdu: 'ur',
  assamese: 'as',
};

/**
 * Candidate languages as stored: trimmed, lower case, a known name replaced
 * by its code, duplicates removed, order kept. A language outside the list
 * is kept as typed (lower case) rather than refused, so no one loses a
 * language they speak; it simply cannot satisfy a requirement.
 */
export function normaliseLanguages(languages: readonly string[]): string[] {
  const out: string[] = [];
  for (const raw of languages) {
    const key = raw.trim().toLowerCase();
    if (!key) continue;
    const value = LANGUAGE_ALIASES[key] ?? key;
    if (!out.includes(value)) out.push(value);
  }
  return out;
}

/**
 * What kind of job a requirement is for. A starter list, to be confirmed by
 * the business; `OTHER` covers what it does not.
 */
export const ROLE_CATEGORIES = [
  'SECURITY_GUARD',
  'ARMED_GUARD',
  'SECURITY_SUPERVISOR',
  'DRIVER',
  'FACILITY_SUPERVISOR',
  'FIRE_SAFETY',
  'TECHNICIAN',
  'HOUSEKEEPING',
  'OFFICE_ADMIN',
  'OTHER',
] as const;
export type RoleCategory = (typeof ROLE_CATEGORIES)[number];

/** Why a centre (or Ops) dismissed a suggestion. Codes, so they can be counted. */
export const DISMISS_REASONS = [
  'NOT_INTERESTED',
  'NOT_REACHABLE',
  'ALREADY_EMPLOYED',
  'LOCATION_TOO_FAR',
  'SALARY_MISMATCH',
  'SKILLS_MISMATCH',
  'REQUIREMENT_FILLED',
  'DUPLICATE',
  'OTHER',
] as const;
export type DismissReason = (typeof DISMISS_REASONS)[number];
