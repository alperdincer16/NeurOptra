/** Corridor and spinal bone removal before they are applied: what would be removed, shown as glass. */
import * as THREE from 'three';
import { create } from 'zustand';
import { toast } from '@/components/ui';
import type { StageObject, Trajectory, Vec3 } from '@/lib/api/types';
import { buildToolMesh } from '@/lib/geometry/tools';
import type { MeshData } from '@/lib/geometry/mesh';
import { corridorSolids, type Corridor } from '@/lib/surgery/corridor';
import { add, along, cross, dot, normalize, scale, sub, transformPoint } from '@/lib/vec';
import { dispose, live, setGhost } from '../engine/live';
import { solidMaterial } from '../engine/scene-renderer';
import { joinMeshes, shadedGeometry } from '../engine/shapes';
import { session } from '../session';
import { findMesh } from './case';
import { findTrajectory, updateTrajectory } from './objects';
import { runOperation } from './operations';
import { currentStage } from './plan';
import { boxMatrix, laminectomy, makeCorridor, objectsOf, type LaminectomyParams, type SpineBox } from './surgery';
import { options, setOptions, type ToolOptions } from './tool-options';
import { view } from './view';

const glass = (mesh: MeshData, color: string, opacity: number, matrix?: number[]): THREE.Object3D => {
  const object = new THREE.Mesh(shadedGeometry(mesh), solidMaterial(color, { opacity, material: 'matte' }));
  object.frustumCulled = false;
  if (matrix) {
    object.matrixAutoUpdate = false;
    object.matrix.fromArray(matrix);
  }
  return object;
};

// ---------------------------------------------------------------- corridor

export const corridorPath = (): Trajectory | undefined => findTrajectory(view().selectedTrajectory) ?? currentStage().trajectories.find((t) => t.purpose === 'surgical');
type Size = Pick<ToolOptions['corridor'], 'shape' | 'entryMm' | 'targetMm'>;
const hasOwn = (t: Trajectory): boolean => t.corridor.shape !== 'none';
/** The size planned for a path belongs to the path. Without one, the tool's last size is used. */
export function corridorSize(trajectory: Trajectory | undefined): Size {
  if (!trajectory || !hasOwn(trajectory)) return options().corridor;
  const { shape, entry_radius_mm, target_radius_mm } = trajectory.corridor;
  return { shape: shape as Size['shape'], entryMm: entry_radius_mm * 2, targetMm: target_radius_mm * 2 };
}
export function resizeCorridor(trajectory: Trajectory, change: Partial<Size>): void {
  if (hasOwn(trajectory)) updateTrajectory(trajectory.id, { corridor: withSize({ ...corridorSize(trajectory), ...change }) }, 'Change corridor');
  else setOptions('corridor', change);
  showCorridor();
}
const withSize = ({ shape, entryMm, targetMm }: Size): Trajectory['corridor'] => ({ shape, entry_radius_mm: entryMm / 2, target_radius_mm: (shape === 'cone' ? targetMm : entryMm) / 2 });
/** While a corridor is being sized, margins count from its walls and not from the line in its middle. */
export const withCorridor = (trajectory: Trajectory, tool: string): Trajectory =>
  (tool === 'corridor' && trajectory.purpose === 'surgical' && !hasOwn(trajectory) ? { ...trajectory, corridor: withSize(options().corridor) } : trajectory);

export function currentCorridor(): Corridor | null {
  const trajectory = corridorPath();
  if (!trajectory) return null;
  const { entry_radius_mm, target_radius_mm } = withSize(corridorSize(trajectory));
  return { path: trajectory.points, entryRadiusMm: entry_radius_mm, targetRadiusMm: target_radius_mm };
}
export function showCorridor(): void {
  const corridor = currentCorridor();
  const trajectory = corridorPath();
  // A path with a corridor of its own is drawn with it anyway.
  if (view().tool !== 'corridor' || !corridor || !trajectory || (hasOwn(trajectory) && trajectory.visible)) return setGhost('glass', 'corridor', null);
  setGhost('glass', 'corridor', glass(joinMeshes(corridorSolids(corridor).map((solid) => buildToolMesh(solid))), '#f2c14e', 0.35));
}
/** What a corridor goes through: brain and lesion margins, but never vessels or nerves by itself. */
export function corridorTargets(): { cut: StageObject[]; follow: StageObject[] } {
  return { cut: objectsOf(['brain', 'edema']), follow: objectsOf(['vessel', 'nerve', 'fluid']).filter((o) => findMesh(o.mesh_id)?.structure !== 'cavity') };
}
export async function applyCorridor(): Promise<void> {
  const corridor = currentCorridor();
  if (!corridor) return void toast.info('Place a trajectory first', { description: 'The corridor runs along the selected trajectory.' });
  const { method, channelMm, influence } = options().corridor;
  const { cut, follow } = corridorTargets();
  await runOperation(makeCorridor, { ...corridor, method, channelMm, influence, targets: cut.map((o) => o.mesh_id), follow: method === 'retraction' ? follow.map((o) => o.mesh_id) : [] }, method === 'retraction' ? 'Retracting' : 'Opening the corridor');
  setGhost('glass', 'corridor', null); // the opening itself is what matters now
}

// ------------------------------------------------------------------- spine

export const useSpineBox = create<{ box: SpineBox | null }>(() => ({ box: null }));

/** Direction of the spinal canal and its middle at a height, from the canal or the cord. */
export function canalAt(z: number): { center: Vec3; up: Vec3 } | null {
  const object = currentStage().objects.find((o) => findMesh(o.mesh_id)?.structure === 'spinal_canal') ?? currentStage().objects.find((o) => findMesh(o.mesh_id)?.structure === 'spinal_cord');
  const mesh = object && session().meshes.exact(object.version_id);
  if (!object || !mesh) return null;
  const middle = (from: number, to: number): Vec3 | null => {
    let [sum, count]: [Vec3, number] = [[0, 0, 0], 0];
    for (let i = 0; i < mesh.positions.length; i += 3) {
      const p = transformPoint(object.transform, [mesh.positions[i], mesh.positions[i + 1], mesh.positions[i + 2]]);
      if (p[2] >= from && p[2] < to) {
        sum = add(sum, p);
        count++;
      }
    }
    return count > 5 ? scale(sum, 1 / count) : null;
  };
  const center = middle(z - 5, z + 5);
  if (!center) return null;
  const above = middle(z + 8, z + 18) ?? center;
  const below = middle(z - 18, z - 8) ?? center;
  const up = sub(above, below);
  return { center, up: normalize(up, [0, 0, 1]) };
}

export function placeBox(at: Vec3): void {
  const { kind, side, widthMm, heightMm, depthMm } = options().laminectomy;
  const canal = canalAt(at[2]);
  if (!canal) toast.info('The spinal canal is not segmented', { description: 'The opening is placed at the point you clicked; check its direction on the slices.' });
  const up = canal?.up ?? [0, 0, 1];
  const lateral = normalize(sub([1, 0, 0], scale(up, up[0])));
  // Backwards from the canal: right × up points to the back in RAS (x × z = −y).
  const back = normalize(cross(lateral, up));
  const middle = canal ? add(canal.center, scale(up, dot(sub(at, canal.center), up))) : along(at, back, -8);
  const sign = side === 'right' ? 1 : -1;
  const sideways = kind === 'hemilaminectomy' ? (sign * widthMm) / 4 : kind === 'laminotomy' ? sign * 8 : kind === 'facetectomy' ? sign * 17 : 0;
  const width = kind === 'hemilaminectomy' ? widthMm / 2 : kind === 'laminotomy' || kind === 'facetectomy' ? Math.min(widthMm, 14) : widthMm;
  const height = kind === 'laminotomy' ? Math.min(heightMm, 14) : heightMm;
  useSpineBox.setState({ box: { center: along(along(middle, back, depthMm / 2), lateral, sideways), axes: [lateral, back, up], size: [width, depthMm, height] } });
  showBox();
}
export function setBox(change: Partial<SpineBox>): void {
  const { box } = useSpineBox.getState();
  if (!box) return;
  useSpineBox.setState({ box: { ...box, ...change } });
  showBox();
}
export function showBox(): void {
  const { box } = useSpineBox.getState();
  if (!box) return setGhost('glass', 'spine', null);
  setGhost('glass', 'spine', glass(buildToolMesh({ kind: 'box', matrix: boxMatrix({ center: [0, 0, 0], axes: [[1, 0, 0], [0, 1, 0], [0, 0, 1]], size: [1, 1, 1] }) }), '#f2c14e', 0.35, boxMatrix(box)));
}
export async function applyBox(): Promise<void> {
  const { box } = useSpineBox.getState();
  if (!box) return;
  const { kind, side, openDeg } = options().laminectomy;
  const targets = objectsOf(['bone']).filter((o) => findMesh(o.mesh_id)?.structure !== 'bone_piece').map((o) => o.mesh_id);
  const params: LaminectomyParams = { targets, kind, side, openDeg, box };
  if (await runOperation(laminectomy, params, 'Removing bone')) {
    useSpineBox.setState({ box: null });
    showBox();
  }
}
/** Drops the previews when their tool is left. */
export function clearAccess(): void {
  useSpineBox.setState({ box: null });
  for (const key of ['corridor', 'spine']) {
    const object = live.glass.get(key);
    if (object) {
      dispose(object);
      live.glass.delete(key);
    }
  }
}
