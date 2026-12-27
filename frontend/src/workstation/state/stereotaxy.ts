/** Coordinates relative to the line between the anterior and posterior commissure. */
import type { PlanData, Vec3 } from '@/lib/api/types';
import { cross, dot, lerp, normalize, scale, sub } from '@/lib/vec';
import { changeData, planData } from './plan';
import { view } from './view';

export type AcPc = NonNullable<PlanData['acpc']>;
/** Millimetres right, anterior and superior of the midcommissural point. */
export function acpcCoordinates(point: Vec3, { ac, pc, midline }: AcPc): Vec3 {
  const anterior = normalize(sub(ac, pc));
  // World axes are right, anterior, superior: the normal of the midsagittal plane points to the right.
  const normal = normalize(cross(anterior, sub(midline, pc)));
  const right = normal[0] < 0 ? scale(normal, -1) : normal;
  const d = sub(point, lerp(ac, pc, 0.5));
  return [dot(d, right), dot(d, anterior), dot(d, cross(right, anterior))];
}
export const formatAcPc = (c: Vec3): string => c.map((v, i) => `${Math.abs(v).toFixed(1)} ${['RL', 'AP', 'SI'][i][v >= 0 ? 0 : 1]}`).join(', ');

/** Points marked so far; the plan keeps them once all three are there. */
let marked: Partial<AcPc> = {};
export const markedAcPc = (): Partial<AcPc> => planData().acpc ?? marked;
/** Returns false when the points cannot define the planes. */
export function markAcPc(which: keyof AcPc): boolean {
  const next = { ...markedAcPc(), [which]: view().cursor };
  marked = next;
  const { ac, pc, midline } = next;
  if (!ac || !pc || !midline) return true;
  const axis = sub(ac, pc);
  const across = Math.hypot(...cross(normalize(axis), sub(midline, pc)));
  if (Math.hypot(...axis) < 5 || across < 5) return false;
  changeData('Set AC and PC', (data) => ({ ...data, acpc: { ac, pc, midline } }));
  marked = {};
  return true;
}
export function clearAcPc(): void {
  marked = {};
  if (planData().acpc) changeData('Remove AC and PC', (data) => ({ ...data, acpc: null }));
}
