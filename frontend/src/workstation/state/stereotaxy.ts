/** Coordinates relative to the line between the anterior and posterior commissure. */
import { create } from 'zustand';
import type { PlanData, Vec3 } from '@/lib/api/types';
import { cross, dot, lerp, normalize, scale, sub } from '@/lib/vec';
import { changeData, planData } from './plan';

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

/** Points marked so far, and the one the next click sets. The plan keeps them once all three are there. */
export const useAcPc = create<{ marked: Partial<AcPc>; next: keyof AcPc | null }>(() => ({ marked: {}, next: null }));
export const resetAcPc = (): void => useAcPc.setState({ marked: {}, next: null });
export const markedAcPc = (): Partial<AcPc> => planData().acpc ?? useAcPc.getState().marked;

/** Returns false when the points cannot define the planes. */
export function markAcPc(which: keyof AcPc, at: Vec3): boolean {
  const marked = { ...markedAcPc(), [which]: at };
  const { ac, pc, midline } = marked;
  if (ac && pc && Math.hypot(...sub(ac, pc)) < 5) return false;
  if (ac && pc && midline) {
    // The third point has to lie clear of the line through the other two.
    if (Math.hypot(...cross(normalize(sub(ac, pc)), sub(midline, pc))) < 5) return false;
    changeData('Set AC and PC', (data) => ({ ...data, acpc: { ac, pc, midline } }));
    useAcPc.setState({ marked: {} });
  } else useAcPc.setState({ marked });
  return true;
}
export function clearAcPc(): void {
  resetAcPc();
  if (planData().acpc) changeData('Remove AC and PC', (data) => ({ ...data, acpc: null }));
}
