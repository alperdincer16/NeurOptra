/**
 * Drill and aspirator strokes. The tool's effect is visible at once; the real cut around the tool
 * follows within a moment, and the exact result for the whole structure when the hand rests.
 */
import { create } from 'zustand';
import { toast } from '@/components/ui';
import type { StageKind, Vec3 } from '@/lib/api/types';
import type { ToolSolid } from '@/lib/geometry/contract';
import type { MeshData } from '@/lib/geometry/mesh';
import { live, setLive } from '../engine/live';
import { GpuMesh, type Capsule } from '../engine/scene-renderer';
import { session } from '../session';
import { redrawScenes } from '../views/panes';
import { worldMesh } from './analysis';
import { tissueOf } from './anatomy';
import { findMesh } from './case';
import { drillReference, referenceMesh, surfaceRemoved, type DrillReference } from './drill-reference';
import { commit, contextFor, pending, type MeshChange, type MeshCreation } from './operations';
import { currentStage, onFinalIds, planData, stageObjectOf } from './plan';
import { carveMetrics, intoCavity, packTools, type CarveParams } from './surgery';

/** Structures above this size are shown through a block around the tool while it moves */
const BLOCK_FROM = 90_000;
const BLOCK_MM = 27;
const PAUSE_MS = 1400;

interface Target {
  meshId: string;
  versionId: string;
  id: Promise<number>;
  /** The structure in the world as these strokes found it */
  before: Promise<MeshData>;
  /** Where drilling began on it in the step; the removed bone surface is measured on that surface */
  reference: DrillReference | null;
  volumeMm3: number;
  large: boolean;
  /** Not yet part of the shown surface */
  waiting: ToolSolid[];
  /** Since the last exact result */
  all: ToolSolid[];
  busy: boolean;
  focus: { min: Vec3; max: Vec3 } | null;
  shown: GpuMesh | null;
}
interface Job { stageId: string; label: string; step: StageKind; targets: Map<string, Target>; strokes: ToolSolid[] }
let job: Job | null = null;
let timer: ReturnType<typeof setTimeout> | undefined;
let finishing: Promise<void> | null = null;

/** Whether strokes are waiting to be stored, and what the last ones removed. */
export const useCarving = create<{ active: boolean; writing: boolean; lastRemovedMl: number | null }>(() => ({ active: false, writing: false, lastRemovedMl: null }));

onFinalIds((map) => {
  if (!job) return;
  const targets = [...job.targets.values()];
  for (const target of targets) {
    target.meshId = map.get(target.meshId) ?? target.meshId;
    target.versionId = map.get(target.versionId) ?? target.versionId;
  }
  job.targets = new Map(targets.map((target) => [target.meshId, target]));
});

const capsuleOf = (t: ToolSolid): Capsule[] => (t.kind === 'capsule' || t.kind === 'matchhead' ? [{ a: t.a, b: t.b, radius: t.radius }] : t.kind === 'frustum' ? [{ a: t.a, b: t.b, radius: Math.min(t.radiusA, t.radiusB) }] : []);

function open(meshId: string): Target | null {
  const object = stageObjectOf(meshId);
  if (!object || object.locked) return null;
  const data = session().meshes.exact(object.version_id);
  if (!data) return null;
  const before = worldMesh(object);
  const target: Target = {
    meshId, versionId: object.version_id, volumeMm3: 0, large: data.indices.length / 3 > BLOCK_FROM, waiting: [], all: [], busy: false, focus: null, shown: null,
    before, reference: drillReference(currentStage(), object.mesh_id),
    id: before.then(async (mesh) => {
      const { id, volumeMm3 } = await session().geometry.carverOpen(mesh, findMesh(meshId)?.name);
      target.volumeMm3 = volumeMm3;
      return id;
    }),
  };
  target.id.catch(() => undefined);
  return target;
}

/** Adds one movement of the tool to the structures it touches. */
export function carve(meshIds: string[], tool: ToolSolid, label: string, step: StageKind): void {
  const stage = currentStage();
  if (finishing) return;
  if (job && (job.stageId !== stage.id || job.label !== label)) return void finish();
  job ??= { stageId: stage.id, label, step, targets: new Map(), strokes: [] };
  pending.current = { finish, drop };
  clearTimeout(timer);
  useCarving.setState({ active: true });
  job.strokes.push(tool);
  for (const meshId of meshIds) {
    let target = job.targets.get(meshId);
    if (!target) {
      const opened = open(meshId);
      if (!opened) continue;
      job.targets.set(meshId, (target = opened));
    }
    target.waiting.push(tool);
    target.all.push(tool);
    preview(target);
    void work(job, target);
  }
}
/** The pointer was released; the result is stored after a short pause. */
export function rest(): void {
  clearTimeout(timer);
  if (job) timer = setTimeout(() => void finish(), PAUSE_MS);
}

function preview(target: Target): void {
  setLive(target.meshId, { carve: target.waiting.flatMap(capsuleOf).slice(-8) });
}
const inside = (box: { min: Vec3; max: Vec3 }, tool: ToolSolid): boolean =>
  capsuleOf(tool).every(({ a, b, radius }) => [a, b].every((p) => p.every((v, c) => v - radius - 1 > box.min[c] && v + radius + 1 < box.max[c])));

async function work(owner: Job, target: Target): Promise<void> {
  if (target.busy) return;
  target.busy = true;
  const { geometry } = session();
  const show = (mesh: MeshData, prepared: ConstructorParameters<typeof GpuMesh>[1]) => {
    if (job !== owner) return;
    const gpu = new GpuMesh(mesh, prepared);
    setLive(target.meshId, target.focus ? { block: { mesh: gpu, ...target.focus } } : { mesh: gpu, matrix: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1] });
    target.shown?.dispose();
    target.shown = gpu;
  };
  try {
    const id = await target.id;
    while (job === owner && target.waiting.length) {
      const tools = [...target.waiting];
      if (target.large && (!target.focus || !inside(target.focus, tools[tools.length - 1]))) {
        // Bring the whole structure up to date, then cut out a new block around the tool.
        const [{ a, b }] = capsuleOf(tools[tools.length - 1]);
        const center = [0, 1, 2].map((c) => (a[c] + b[c]) / 2) as Vec3;
        await geometry.carverCommit(id, target.all.splice(0));
        const focus = { min: center.map((v) => v - BLOCK_MM) as Vec3, max: center.map((v) => v + BLOCK_MM) as Vec3 };
        const { mesh, prepared } = await geometry.carverFocus(id, focus.min, focus.max);
        target.focus = focus;
        target.waiting.splice(0, tools.length);
        show(mesh, prepared);
      } else {
        const { mesh, prepared } = await geometry.carverStep(id, tools);
        target.waiting.splice(0, tools.length);
        if (!target.large) target.all.splice(0, tools.length);
        show(mesh, prepared);
      }
      if (job === owner) preview(target);
    }
  } catch (error) {
    if (job === owner) {
      toast.error('The tool stopped', error);
      drop();
    }
  } finally {
    target.busy = false;
  }
}

/** Stores what has been removed as one change of the step. */
export function finish(): Promise<void> {
  if (finishing) return finishing;
  if (!job) return Promise.resolve();
  const done = job;
  clearTimeout(timer);
  useCarving.setState({ writing: true });
  finishing = (async () => {
    try {
      const { geometry } = session();
      const stage = planData().stages.find((s) => s.id === done.stageId);
      const changes: MeshChange[] = [];
      const created: MeshCreation[] = [];
      const resumed: string[] = [];
      let removed = 0;
      let boneSurface: number | null = null;
      let surfaceUnknown = false;
      for (const target of done.targets.values()) {
        const id = await target.id;
        while (target.busy) await new Promise((resolve) => setTimeout(resolve, 15));
        const tissue = tissueOf(findMesh(target.meshId)?.structure ?? '');
        // What was removed is needed as a solid for the cavity a tumor leaves and for the surface a bone lost.
        const { mesh, volumeMm3, removed: part } = await geometry.carverCommit(id, target.large ? target.all.splice(0) : target.waiting.splice(0), tissue === 'tumor' || tissue === 'bone');
        const difference = target.volumeMm3 - volumeMm3;
        // A stroke through empty space changes nothing.
        if (difference > 1e-3) {
          changes.push({ meshId: target.meshId, mesh });
          removed += difference;
          if (tissue === 'tumor' && part && stage) {
            const cavity = await intoCavity(contextFor(stage.objects), target.meshId, part);
            changes.push(...cavity.changes);
            created.push(...cavity.created);
          }
          if (tissue === 'bone') {
            if (target.reference?.resumed) resumed.push(target.meshId);
            try {
              if (!part) throw new Error('The removed part is missing.');
              boneSurface = (boneSurface ?? 0) + surfaceRemoved(part, target.reference?.resumed ? await referenceMesh(target.reference) : await target.before);
            } catch {
              surfaceUnknown = true;
            }
          }
        }
        await geometry.carverClose(id);
      }
      const params: CarveParams = { targets: [...done.targets.keys()], label: done.label, strokes: packTools(done.strokes), resumed };
      if (changes.length) {
        await commit('carve', { label: done.label, step: done.step, changes, created, params: { ...params }, metrics: carveMetrics(removed, surfaceUnknown ? null : boneSurface) }, done.stageId);
        useCarving.setState({ lastRemovedMl: removed / 1000 });
        if (surfaceUnknown) toast.info('Removed bone surface not given', { description: 'The surface from before drilling could not be loaded.' });
      }
    } catch (error) {
      toast.error('The last strokes were not kept', error);
    } finally {
      release(done);
      finishing = null;
      useCarving.setState({ writing: false });
    }
  })();
  return finishing;
}
/** Forgets the strokes that are not stored yet. */
export function drop(): void {
  const done = job;
  if (!done || finishing) return;
  clearTimeout(timer);
  release(done);
  for (const target of done.targets.values()) void target.id.then((id) => session().geometry.carverClose(id)).catch(() => undefined);
}
function release(done: Job): void {
  if (job === done) job = null;
  pending.current = null;
  useCarving.setState({ active: false });
  for (const target of done.targets.values()) {
    live.objects.delete(target.meshId);
    target.shown?.dispose();
  }
  redrawScenes();
}
export const isCarving = (): boolean => job !== null;
