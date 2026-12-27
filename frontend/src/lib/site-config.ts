import 'server-only';

/**
 * Support address of this installation. Read at request time and through a computed name, so that a
 * prebuilt image can be configured by its environment instead of by a rebuild.
 */
export function supportEmail(): string | null {
  const name = 'NEXT_PUBLIC_SUPPORT_EMAIL';
  const value = process.env[name]?.trim();
  return value && /^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/.test(value) ? value : null;
}
