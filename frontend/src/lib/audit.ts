/** Words for the audit log. Unknown actions are shown as the server names them. */
import type { AuditEntry, Role } from './api/types';
import { formatBytes, formatDate, plural } from './format';
import { humanize, roleInfo } from './labels';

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
      member_second_factor_reset: 'Second factor of a member removed',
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
    actions: { started: 'Upload started', completed: 'Upload completed', imported: 'Files imported', aborted: 'Upload canceled' },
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
      approved: 'Model approved',
      review_withdrawn: 'Model review withdrawn',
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
  share: { label: 'Sharing', actions: { created: 'Case shared', refused: 'Sharing refused', updated: 'Access changed', deleted: 'Access ended' } },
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

/** Names of people and, for the owner of a case, of the things in it, by identifier. */
export type Names = ReadonlyMap<string, string>;

const isId = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}/.test(value);

function describeValue(value: unknown, names: Names): string {
  if (Array.isArray(value)) return value.map((entry) => describeValue(entry, names)).join(', ');
  if (typeof value === 'boolean') return value ? 'yes' : 'no';
  if (isId(value)) return names.get(value) ?? shortId(value);
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(value)) return formatDate(value);
  if (typeof value === 'object') return JSON.stringify(value);
  return typeof value === 'string' && /^[a-z]+(_[a-z]+)*$/.test(value) ? value.replaceAll('_', ' ') : String(value);
}

const counted = (one: string, many: string) => (value: unknown) => (typeof value === 'number' ? value > 0 && plural(value, one, many) : null);
const either = (yes: string, no: string | false) => (value: unknown) => (typeof value === 'boolean' ? (value ? yes : no) : null);
const formats: Record<string, string> = { nifti: 'NIfTI', 'dicom-seg': 'DICOM SEG', webp: 'WebP', webm: 'WebM' };
/** What a picture or a video from the workstation shows. */
const contents: Record<string, string> = { '3d': '3D view', panes: 'all panes', turn: 'turn', plan: 'whole plan' };

/** "Plan 1", or "plan 3f9a1c2b" where the names of a case are not shown. */
const planName = (id: unknown, names: Names): string => `${names.has(String(id)) ? '' : 'plan '}${describeValue(id, names)}`;
/** "step 3 of Plan 1". A plan that was never saved is not known. */
const ofPlan = (steps: string, id: unknown, names: Names): string => (id ? `${steps} of ${planName(id, names)}` : steps);
const isNumber = (value: unknown): value is number => typeof value === 'number';

/**
 * How a detail reads, if need be in one phrase with others of the same entry. False leaves it out;
 * null means that the value was not what was expected.
 */
const phrases: Record<string, (value: unknown, text: string, all: AuditEntry['detail'], names: Names) => string | false | null> = {
  account: (_, text) => `${text} account`,
  author_id: (_, text) => `written by ${text}`,
  by: (_, text) => `on the ${text}`,
  bytes: (value) => (typeof value === 'number' ? formatBytes(value) : null),
  combined: either('one file', 'separate files'),
  compared_plan_id: (value, _, all, names) => !isNumber(all.compared_step) && value !== all.plan_id && `compared with ${planName(value, names)}`,
  compared_stage_id: () => false,
  compared_step: (value, _, all, names) => (isNumber(value) ? `compared with ${ofPlan(`step ${value}`, all.compared_plan_id === all.plan_id ? null : all.compared_plan_id, names)}` : null),
  content: (value) => contents[String(value)] ?? null,
  coordinates: (_, text) => `${text} coordinates`,
  copy: () => false, // the copy has a log of its own
  copy_of: (_, text) => `copy of ${text}`,
  deidentified: either('identifying fields removed', 'identifying fields kept'),
  deidentify: either('identifying fields to be removed', 'identifying fields to be kept'),
  edited: counted('edited', 'edited'),
  expires_at: (_, text) => `until ${text}`,
  fields: (_, text) => text,
  files: counted('file', 'files'),
  format: (value, text) => formats[String(value)] ?? text.toUpperCase(),
  from: (_, text) => `from ${text}`,
  from_plan: (_, text) => `from ${text}`,
  from_stage: () => false,
  from_user_id: (_, text) => `from ${text}`,
  height: (_, __, all) => (isNumber(all.width) ? false : null),
  images: counted('picture', 'pictures'),
  made: () => false, // what the deleted segmentation said about itself, for edits of it that are stored later
  meshes: counted('model', 'models'),
  method: (value, text) => (value === 'app' ? 'authenticator app' : text),
  mode: (_, text) => text,
  models: counted('model', 'models'),
  origin: (_, text) => text,
  original: counted('original', 'original'),
  permission: (value) => (value === 'edit' ? 'can edit' : value === 'view' ? 'can view' : null),
  plan_id: (value, _, all, names) => !isNumber(all.step) && !isNumber(all.steps) && `from ${planName(value, names)}`,
  preferred: either('preferred plan', false),
  quality: (value) => ({ good: 'checks passed', review: 'needs a close look', failed: 'checks failed' })[String(value)] ?? null,
  rejected_files: counted('file rejected', 'files rejected'),
  restored_revision: (_, text) => `version ${text} restored`,
  restored_version: (_, text) => `version ${text} restored`,
  revision: (_, text) => `version ${text}`,
  revisions: counted('version', 'versions'),
  role: (value, text) => roleInfo[value as Role]?.label ?? text,
  sample: (_, text) => `${text} sample`,
  second_factor: (_, text) => `second factor ${text}`,
  segmentation_id: (_, text) => `from ${text}`,
  segmentation_version: (_, text) => `segmentation version ${text}`,
  segmentations: counted('segmentation', 'segmentations'),
  series: counted('series', 'series'),
  sessions_ended: counted('session ended', 'sessions ended'),
  simulated: counted('simulated', 'simulated'),
  skipped: (_, text) => `not found: ${text}`,
  stage_id: () => false, // nobody meets the identifier of a step anywhere else: its number says which one it is
  step: (value, _, all, names) => (isNumber(value) ? ofPlan(`step ${value}`, all.plan_id, names) : null),
  steps: (value, _, all, names) => (isNumber(value) ? ofPlan(plural(value, 'step'), all.plan_id, names) : null),
  structure: (_, text) => text,
  structures: (_, text) => text,
  to: (_, text) => `to ${text}`,
  to_user_id: (_, text) => `to ${text}`,
  tractograms: counted('tract file', 'tract files'),
  user_id: (_, text) => text,
  version: (_, text) => `version ${text}`,
  versions: counted('version', 'versions'),
  width: (value, _, all) => (isNumber(value) && isNumber(all.height) ? `${value} × ${all.height} pixels` : null),
  with_plans: either('with plans', 'without plans'),
  world: () => false, // entries of an earlier version: how it recognized deleted images that were added again
};

/** The order in which details are read, where the alphabet would be confusing. */
const first = [
  'user_id', 'from', 'from_user_id', 'to', 'to_user_id', 'from_plan', 'segmentation_id', 'structure', 'files', 'format', 'models', 'mode', 'series',
  'content', 'step', 'steps', 'plan_id', 'compared_step', 'compared_plan_id', 'width',
];
const rank = (key: string) => (key === 'by' ? 99 : first.indexOf(key) + 1 || first.length + 1);

/**
 * The details of an entry in words, after what it is about where that has a name. Details without
 * a phrase are shown as pairs, e.g. "Idle minutes: 30".
 */
export function describeDetail(entry: AuditEntry, known: Names = new Map()): { subject: string | null; details: string } {
  // People stay in the log after they have left the case, so their names come with the entry.
  const names: Names = new Map([...Object.entries(entry.people), ...known]);
  const subject = entry.resource_id && entry.resource_id !== entry.user?.id ? names.get(entry.resource_id) : undefined;
  const details = Object.entries(entry.detail)
    .filter(([, value]) => value !== null && value !== '' && !(Array.isArray(value) && !value.length))
    .sort(([a], [b]) => rank(a) - rank(b))
    .map(([key, value]) => {
      const text = describeValue(value, names);
      if (text.toLowerCase() === subject?.toLowerCase()) return false; // a model named like its segmentation
      const phrase = phrases[key]?.(value, text, entry.detail, names) ?? null;
      return phrase ?? `${humanize(key.replace(/_id$/, ''))}: ${text}`;
    })
    .filter((phrase) => phrase !== false);
  return { subject: subject ?? null, details: details.join(', ') };
}
