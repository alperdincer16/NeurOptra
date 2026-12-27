/** Words for the audit log. Unknown actions are shown as the server names them. */
import type { AuditEntry } from './api/types';
import { formatBytes, formatDate } from './format';
import { humanize } from './labels';

/** Grouped by the part before the dot, which the server also accepts as a filter for the whole group. */
const groups: Record<string, { label: string; actions: Record<string, string> }> = {
  auth: {
    label: 'Sign-in and passwords',
    actions: {
      login: 'Signed in',
      login_failed: 'Sign-in failed',
      login_refused: 'Sign-in refused',
      logout: 'Signed out',
      session_revoked: 'Session ended',
      registered: 'Account created',
      verified: 'Email address confirmed',
      password_changed: 'Password changed',
      password_refused: 'Password check failed',
      password_reset: 'Password reset',
      password_reset_requested: 'Password reset requested',
      second_factor_enabled: 'Second factor turned on',
      second_factor_disabled: 'Second factor turned off',
      second_factor_passed: 'Second factor accepted',
      second_factor_failed: 'Second factor refused',
      recovery_codes_replaced: 'Recovery codes replaced',
    },
  },
  account: { label: 'Profiles', actions: { updated: 'Profile changed' } },
  institution: {
    label: 'Institution and members',
    actions: {
      created: 'Institution created',
      settings_changed: 'Policy changed',
      member_invited: 'Member invited',
      invitation_revoked: 'Invitation withdrawn',
      member_joined: 'Member joined',
      member_role_changed: 'Role changed',
      member_disabled: 'Account disabled',
      member_enabled: 'Account enabled',
      audit_exported: 'Audit log exported',
    },
  },
  case: {
    label: 'Cases',
    actions: {
      accessed: 'Case opened',
      created: 'Case created',
      updated: 'Case details changed',
      archived: 'Case archived',
      reactivated: 'Case unarchived',
      duplicated: 'Case duplicated',
      transferred: 'Case transferred',
      deleted: 'Case deleted',
    },
  },
  upload: {
    label: 'Uploads',
    actions: { started: 'Upload started', completed: 'Upload completed', imported: 'Files imported', aborted: 'Upload cancelled' },
  },
  series: { label: 'Imaging', actions: { updated: 'Series changed', deleted: 'Series deleted' } },
  registration: {
    label: 'Registrations',
    actions: { created: 'Series registered', accepted: 'Registration accepted', rejected: 'Registration rejected' },
  },
  segmentation: {
    label: 'Segmentations',
    actions: {
      created: 'Segmentation created',
      automated: 'Segmented automatically',
      updated: 'Segmentation details changed',
      edited: 'Segmentation edited',
      approved: 'Segmentation approved',
      rejected: 'Segmentation rejected',
      review_withdrawn: 'Segmentation review withdrawn',
      reverted: 'Segmentation version restored',
      duplicated: 'Segmentation duplicated',
      deleted: 'Segmentation deleted',
    },
  },
  mesh: {
    label: 'Models',
    actions: {
      created: 'Model created',
      rebuilt: 'Model rebuilt',
      updated: 'Model details changed',
      edited: 'Model edited',
      restored: 'Model version restored',
      deleted: 'Model deleted',
    },
  },
  tractogram: { label: 'Tracts', actions: { updated: 'Tract details changed', deleted: 'Tract deleted' } },
  plan: {
    label: 'Plans',
    actions: {
      created: 'Plan created',
      updated: 'Plan saved',
      branched: 'Plan branched',
      duplicated: 'Plan duplicated',
      restored: 'Plan version restored',
      deleted: 'Plan deleted',
    },
  },
  export: {
    label: 'Exports',
    actions: {
      series: 'Series exported',
      segmentations: 'Segmentations exported',
      models: 'Models exported',
      measurements: 'Measurements exported',
      report: 'Report exported',
      presentation: 'Presentation exported',
      screenshot: 'Picture exported',
      video: 'Video exported',
    },
  },
  share: { label: 'Sharing', actions: { created: 'Case shared', updated: 'Access changed', deleted: 'Access ended' } },
  comment: { label: 'Comments', actions: { created: 'Comment added', updated: 'Comment changed', deleted: 'Comment deleted' } },
};

const actionLabels = new Map<string, string>(
  Object.entries(groups).flatMap(([group, { actions }]) => Object.entries(actions).map(([name, label]) => [`${group}.${name}`, label] as const)),
);

export const describeAction = (action: string): string => actionLabels.get(action) ?? humanize(action.replace('.', ': '));

/** Choices for a filter: every group as a whole, followed by its actions. */
export const actionChoices = Object.entries(groups).flatMap(([group, { label, actions }]) => {
  const single = Object.entries(actions);
  return single.length === 1
    ? [{ value: `${group}.${single[0][0]}`, label: single[0][1] }]
    : [{ value: group, label: `${label}: all` }, ...single.map(([name, text]) => ({ value: `${group}.${name}`, label: text }))];
});

/** The first part of an identifier is enough to recognize it; the whole one is in the title and the CSV file. */
export const shortId = (id: string): string => (id.length > 12 ? id.slice(0, 8) : id);

const isId = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}/.test(value);

function describeValue(key: string, value: unknown, people: Map<string, string>): string {
  if (Array.isArray(value)) return value.map((entry) => describeValue(key, entry, people)).join(', ');
  if (typeof value === 'boolean') return value ? 'yes' : 'no';
  if (key === 'bytes' && typeof value === 'number') return formatBytes(value);
  if (isId(value)) return people.get(value) ?? shortId(value);
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(value)) return formatDate(value);
  if (typeof value === 'object') return JSON.stringify(value);
  return typeof value === 'string' && /^[a-z]+(_[a-z]+)*$/.test(value) ? value.replaceAll('_', ' ') : String(value);
}

/**
 * The details of an entry as short pairs, e.g. "Format: stl". Identifiers of members become their
 * names, and an administrator's action on somebody else's account says whose it was.
 */
export function describeDetail(entry: AuditEntry, people: Map<string, string> = new Map()): string {
  const concerned = entry.resource_type === 'user' && entry.resource_id && entry.resource_id !== entry.user?.id ? people.get(entry.resource_id) : undefined;
  const pairs = Object.entries(entry.detail)
    .filter(([, value]) => value !== null && value !== '' && !(Array.isArray(value) && !value.length))
    .map(([key, value]) => `${humanize(key.replace(/(_user)?_id$/, ''))}: ${describeValue(key, value, people)}`);
  return [...(concerned ? [concerned] : []), ...pairs].join('; ');
}
