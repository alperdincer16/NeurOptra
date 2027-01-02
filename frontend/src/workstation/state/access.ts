/** Corridor and spinal bone removal before they are applied: what would be removed, shown as glass. */
import * as THREE from 'three';
import { create } from 'zustand';
import { toast } from '@/components/ui';
import type { StageObject, Trajectory, Vec3 } from '@/lib/api/types';
import { buildToolMesh } from '@/lib/geometry/tools';
import type { MeshData } from '@/lib/geometry/mesh';
import { corridorSolids, type Corridor } from '@/lib/surgery/corridor';
import { add, along, cross, dot, invertAffine, normalize, scale, sub, transformPoint } from '@/lib/vec';
import { dispose, live, setGhost } from '../engine/live';
import { bvhOf } from '../engine/mesh-prep';
import { solidMaterial } from '../engine/scene-renderer';
import { joinMeshes, shadedGeometry } from '../engine/shapes';
import { session } from '../session';
import { findMesh } from './case';
import { sayLocked } from './edit';
import { updateTrajectory } from './objects';
import { baseVersion, runOperation } from './operations';
import { currentStage, stageObjectOf } from './plan';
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

/** The selected approach, or the first one. An electrode or a screw has no corridor, also while it is selected. */
export function corridorPath(): Trajectory | undefined {
  const approaches = currentStage().trajectories.filter((t) => t.purpose === 'surgical');
  return approaches.find((t) => t.id === view().selectedTrajectory) ?? approaches[0];
}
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
/** What a corridor goes through: brain and lesion margins, but never vessels or nerves by itself. What lies in the brain moves with it when that is retracted. `locked`: what would be among them if the step had not locked it. */
export function corridorTargets(): { cut: StageObject[]; follow: StageObject[]; locked: StageObject[] } {
  const cut = objectsOf(['brain', 'edema']);
  const follow = options().corridor.method === 'retraction' ? objectsOf(['vessel', 'nerve', 'fluid', 'function']).filter((o) => findMesh(o.mesh_id)?.structure !== 'cavity') : [];
  const free = (o: StageObject): boolean => !o.locked;
  return { cut: cut.filter(free), follow: follow.filter(free), locked: [...cut, ...follow].filter((o) => o.locked) };
}
export async function applyCorridor(): Promise<void> {
  const corridor = currentCorridor();
  if (!corridor) return void toast.info('Place a trajectory first', { description: 'The corridor runs along the selected trajectory.' });
  const { method, channelMm, influence } = options().corridor;
  const { cut, follow, locked } = corridorTargets();
  if (!cut.length && locked.length) return sayLocked(...locked);
  await runOperation(makeCorridor, { ...corridor, method, channelMm, influence, targets: cut.map((o) => o.mesh_id), follow: follow.map((o) => o.mesh_id) }, method === 'retraction' ? 'Retracting' : 'Opening the corridor');
  setGhost('glass', 'corridor', null); // the opening itself is what matters now
}

// ------------------------------------------------------------------- spine

/** `level`: the vertebra that was clicked, if the levels are separate structures */
export const useSpineBox = create<{ box: SpineBox | null; level: string | null }>(() => ({ box: null, level: null }));

/** The canal, or the cord in its place, as reconstructed: an opened dural sac still tells where the canal runs. */
export function canalObject(): StageObject | null {
  const { objects } = currentStage();
  const found = ['spinal_canal', 'spinal_cord'].map((key) => objects.find((o) => findMesh(o.mesh_id)?.structure === key)).find(Boolean);
  return found ? { ...found, version_id: baseVersion(found.mesh_id) ?? found.version_id } : null;
}
/** Direction of the spinal canal and its middle at a height. */
export function canalAt(z: number): { center: Vec3; up: Vec3 } | null {
  const object = canalObject();
  const { meshes } = session();
  const mesh = object && (meshes.exact(object.version_id) ?? meshes.exact(stageObjectOf(object.mesh_id)?.version_id ?? ''));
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

/** The single vertebra at a point, on its surface or within the bone. */
function levelAt(at: Vec3): string | null {
  let level: string | null = null;
  let nearest = 6;
  for (const object of objectsOf(['bone'])) {
    const surface = session().meshes.peek(object.version_id);
    if (!surface || !/^(vertebra_|sacrum)/.test(findMesh(object.mesh_id)?.structure ?? '')) continue;
    const hit = bvhOf(surface.data, surface.gpu.prepared).closestPointToPoint(new THREE.Vector3(...transformPoint(invertAffine(object.transform), at)), undefined, 0, nearest);
    if (hit && hit.distance < nearest) [level, nearest] = [object.mesh_id, hit.distance];
  }
  return level;
}
/** Procedures on the arch of one vertebra; the others open a window between two. */
export const isLevelwise = (kind: LaminectomyParams['kind']): boolean => kind === 'laminectomy' || kind === 'hemilaminectomy' || kind === 'laminoplasty';
/** From where to where the arch and spinous process of a vertebra reach, along the canal and backwards from its middle. */
function archOf(level: string, center: Vec3, [lateral, back, up]: [Vec3, Vec3, Vec3], widthMm: number): { from: number; to: number; depth: number } | null {
  const object = stageObjectOf(level);
  const mesh = object && session().meshes.exact(object.version_id);
  if (!object || !mesh) return null;
  let [from, to, depth] = [Infinity, -Infinity, 0];
  for (let i = 0; i < mesh.positions.length; i += 3) {
    const q = sub(transformPoint(object.transform, [mesh.positions[i], mesh.positions[i + 1], mesh.positions[i + 2]]), center);
    const behind = dot(q, back);
    if (behind < 5 || Math.abs(dot(q, lateral)) > widthMm / 2) continue;
    const height = dot(q, up);
    from = Math.min(from, height);
    to = Math.max(to, height);
    depth = Math.max(depth, behind);
  }
  return to > from ? { from, to, depth } : null;
}

export function placeBox(at: Vec3, level = levelAt(at)): void {
  const { kind, side, widthMm, heightMm, depthMm } = options().laminectomy;
  const canal = canalAt(at[2]);
  if (!canal) toast.info('The spinal canal is not segmented', { description: 'The opening is placed at the point you clicked; check its direction on the slices.' });
  const up = canal?.up ?? [0, 0, 1];
  const lateral = normalize(sub([1, 0, 0], scale(up, up[0])));
  // Backwards from the canal: right × up points to the back in RAS (x × z = −y).
  const back = normalize(cross(lateral, up));
  const axes: SpineBox['axes'] = [lateral, back, up];
  const sign = side === 'right' ? 1 : -1;
  const sideways = kind === 'hemilaminectomy' ? (sign * widthMm) / 4 : kind === 'laminotomy' ? sign * 8 : kind === 'facetectomy' ? sign * 17 : 0;
  const width = kind === 'hemilaminectomy' ? widthMm / 2 : kind === 'laminotomy' || kind === 'facetectomy' ? Math.min(widthMm, 14) : widthMm;
  // One vertebra as a separate structure: the opening takes its whole arch.
  const arch = canal && level && isLevelwise(kind) ? archOf(level, canal.center, axes, widthMm) : null;
  const height = arch ? arch.to - arch.from + 2 : kind === 'laminotomy' ? Math.min(heightMm, 14) : heightMm;
  const depth = arch ? arch.depth + 2 : depthMm;
  const middle = canal ? along(canal.center, up, arch ? (arch.from + arch.to) / 2 : dot(sub(at, canal.center), up)) : along(at, back, -8);
  useSpineBox.setState({ level, box: { center: along(along(middle, back, depth / 2), lateral, sideways), axes, size: [width, depth, height] } });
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
/** The bone that an opening is cut out of, and what of it this step has locked */
export function spineTargets(): { cut: StageObject[]; locked: StageObject[] } {
  const { level } = useSpineBox.getState();
  const { kind, neighbors } = options().laminectomy;
  const bones = level && isLevelwise(kind) && !neighbors ? [stageObjectOf(level)].flatMap((o) => o ?? []) : objectsOf(['bone']).filter((o) => findMesh(o.mesh_id)?.structure !== 'bone_piece');
  return { cut: bones.filter((o) => !o.locked), locked: bones.filter((o) => o.locked) };
}
export async function applyBox(): Promise<void> {
  const { box } = useSpineBox.getState();
  if (!box) return;
  const { kind, side, openDeg } = options().laminectomy;
  const { cut, locked } = spineTargets();
  if (!cut.length && locked.length) return sayLocked(...locked);
  const params: LaminectomyParams = { targets: cut.map((o) => o.mesh_id), kind, side, openDeg, box };
  if (await runOperation(laminectomy, params, 'Removing bone')) {
    useSpineBox.setState({ box: null, level: null });
    showBox();
  }
}
/** Drops the previews when their tool is left. */
export function clearAccess(): void {
  useSpineBox.setState({ box: null, level: null });
  for (const key of ['corridor', 'spine']) {
    const object = live.glass.get(key);
    if (object) {
      dispose(object);
      live.glass.delete(key);
    }
  }
}
