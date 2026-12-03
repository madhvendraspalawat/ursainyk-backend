import type { Role } from '@ursainyk/rbac';

/**
 * The roles that work from head office: they approve money, read candidate
 * data across territories and read the audit log. Two-factor is mandatory
 * for all six (owner decision, 2026-12-03; ADR-0018). Centre and contractor
 * users are not in this list and sign in with a password alone.
 */
export const HEAD_OFFICE_ROLES: readonly Role[] = [
  'REVIEWER',
  'OPS',
  'FINANCE',
  'ESM_MANAGER',
  'SALES_BD',
  'SUPER_ADMIN',
];

export function isHeadOffice(roles: readonly Role[]): boolean {
  return roles.some((r) => HEAD_OFFICE_ROLES.includes(r));
}
