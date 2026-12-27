/** Words for the audit log. Unknown actions are shown as the server names them. */
import type { AuditEntry } from './api/types';
import { humanize } from './labels';

export const actionLabels: Record<string, string> = {};

export const describeAction = (action: string): string => actionLabels[action] ?? humanize(action.replace('.', ': '));

/** The details of an entry as short pairs, e.g. "Format: stl". */
export function describeDetail(detail: AuditEntry['detail']): string {
  return Object.entries(detail)
    .filter(([, value]) => value !== null && value !== '' && !(Array.isArray(value) && !value.length))
    .map(([key, value]) => `${humanize(key)}: ${typeof value === 'object' ? (Array.isArray(value) ? value.join(', ') : JSON.stringify(value)) : typeof value === 'boolean' ? (value ? 'yes' : 'no') : String(value)}`)
    .join('; ');
}
