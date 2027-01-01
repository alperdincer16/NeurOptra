import type { PlanData } from '@/lib/api/types';

/**
 * What the server asks of a plan before it stores it (`check_document` in services/plans.py). The
 * workstation relies on it without looking whether it is there, and a plan without it could not be
 * saved again. What the server has from before it asked is given out as it is.
 */
type Check = (value: unknown) => boolean;
const text: Check = (value) => typeof value === 'string';
const number: Check = (value) => Number.isFinite(value);
const moment: Check = (value) => text(value) && !Number.isNaN(Date.parse(value as string));
const orNone = (...checks: Check[]): Check => (value) => value === null || value === undefined || checks.some((check) => check(value));
const list = (check: Check, least = 0, most = Infinity): Check => (value) => Array.isArray(value) && value.length >= least && value.length <= most && value.every((item) => check(item));
const having = (parts: Record<string, Check>): Check => (value) =>
  typeof value === 'object' && value !== null && !Array.isArray(value) && Object.entries(parts).every(([name, check]) => check((value as Record<string, unknown>)[name]));

const point = list(number, 3, 3);
// A pane without a size has a camera that is not finite. JSON writes null there, which does no harm.
const vector = list(orNone(number), 3, 3);
const camera = orNone(having({ position: vector, target: vector, up: vector }));
const screw = having({ kind: (value) => value === 'screw', diameter_mm: number, length_mm: number });
const electrode = having({ kind: (value) => value === 'electrode', diameter_mm: number, contacts: number, contact_length_mm: number, contact_spacing_mm: number });
const stage = having({
  id: (value) => text(value) && (value as string).length > 0 && (value as string).length <= 100, name: orNone(text), camera,
  objects: list(having({ mesh_id: text, version_id: text, visible: (value) => typeof value === 'boolean', opacity: (value) => number(value) && (value as number) >= 0 && (value as number) <= 1, color: text, transform: list(number, 16, 16) })),
  operations: list(having({
    label: orNone(text), params: having({}), metrics: list(having({ label: orNone(text) })),
    changes: list(having({ before_version_id: orNone(text), after_version_id: orNone(text) })),
    hand: orNone(list(having({ mesh_id: text, version_id: orNone(text) }))), // the server does not look at it
  })),
  measurements: list(having({ label: orNone(text), points: list(point), value: number, mesh_version_ids: list(text), created_at: moment })),
  annotations: list(having({ text, point })),
  trajectories: list(having({ name: text, color: text, points: list(point, 2), corridor: having({}), implant: orNone(screw, electrode) })),
  clips: list(having({ name: orNone(text), normal: vector, scope: orNone(list(text)) })),
});
const plan = having({
  schema: (value) => value === 1, stages: list(stage), viewpoints: list(having({ name: orNone(text), camera })),
  critical_mesh_ids: list(text), acpc: orNone(having({ ac: point, pc: point, midline: point })),
});
export const isReadable = (data: unknown): data is PlanData => plan(data) && new Set((data as PlanData).stages.map((s) => s.id)).size === (data as PlanData).stages.length;
