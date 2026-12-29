import 'server-only';

/** Support address of this installation. Read for every request, so that a prebuilt image can be configured by its environment. */
export function supportEmail(): string | null {
  const value = process.env.SUPPORT_EMAIL?.trim();
  return value && /^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/.test(value) ? value : null;
}

/** What only the operator of this installation can say on the pages Privacy and Terms of use, and the setting that holds it. */
export const STATEMENTS = {
  operator: 'SITE_OPERATOR',
  dataProtection: 'SITE_DATA_PROTECTION_CONTACT',
  legalBasis: 'SITE_LEGAL_BASIS',
  hosting: 'SITE_HOSTING',
  backups: 'SITE_BACKUP_PERIOD',
  authority: 'SITE_SUPERVISORY_AUTHORITY',
  liability: 'SITE_LIABILITY',
  law: 'SITE_APPLICABLE_LAW',
} as const;
export type Statement = keyof typeof STATEMENTS;
export const statement = (which: Statement): string | null => process.env[STATEMENTS[which]]?.trim() || null;
