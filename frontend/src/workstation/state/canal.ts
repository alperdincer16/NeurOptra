/** Cross-section of the spinal canal at the height of the crosshair. */
import type { StageObject, Vec3 } from '@/lib/api/types';
import { cross, dot, normalize, scale, sub } from '@/lib/vec';
import { session } from '../session';
import { canalAt } from './access';
import { worldMesh } from './analysis';
import { tissueOf } from './anatomy';
import { findMesh } from './case';
import { currentStage } from './plan';

export interface CanalSection {
  at: Vec3;
  areaMm2: number;
  /** Front to back and side to side */
  apMm: number;
  widthMm: number;
  cordMm2: number | null;
  /** Lesion inside the canal at this height */
  lesionMm2: number | null;
}
export const canalObject = (objects: StageObject[]): StageObject | undefined => objects.find((o) => findMesh(o.mesh_id)?.structure === 'spinal_canal');

export async function measureCanal(at: Vec3): Promise<CanalSection> {
  const { objects } = currentStage();
  const canal = canalObject(objects);
  const place = canalAt(at[2]);
  if (!canal || !place) throw new Error('The crosshair is above or below the segmented canal.');
  const { center, up } = place;
  const plane = { normal: up, constant: -dot(up, center) };
  const { background } = session();
  const { loops, areaMm2 } = await background.section(await worldMesh(canal), plane);
  if (areaMm2 === null || !loops.length) throw new Error('The surface of the canal is open here, so its area cannot be measured.');
  const right = normalize(sub([1, 0, 0], scale(up, up[0])));
  const back = cross(right, up);
  const extent = (axis: Vec3): number => {
    let [low, high] = [Infinity, -Infinity];
    for (const { points } of loops) for (let i = 0; i < points.length; i += 3) {
      const v = points[i] * axis[0] + points[i + 1] * axis[1] + points[i + 2] * axis[2];
      low = Math.min(low, v);
      high = Math.max(high, v);
    }
    return high - low;
  };
  const areaOf = async (test: (structure: string) => boolean): Promise<number | null> => {
    const found = objects.filter((o) => o.visible && test(findMesh(o.mesh_id)?.structure ?? ''));
    if (!found.length) return null;
    const areas = await Promise.all(found.map(async (o) => (await background.section(await worldMesh(o), plane)).areaMm2 ?? 0));
    return areas.reduce((a, b) => a + b, 0);
  };
  return { at: center, areaMm2, apMm: extent(back), widthMm: extent(right), cordMm2: await areaOf((s) => s === 'spinal_cord'), lesionMm2: await areaOf((s) => tissueOf(s) === 'tumor') };
}
