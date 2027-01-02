/**
 * Drill and aspirator strokes. The tool's effect is visible at once; the real cut around the tool
 * follows within a moment, and the exact result for the whole structure when the hand rests.
 */
import { create } from 'zustand';
import { toast } from '@/components/ui';
import type { Matrix4Elements, PlanStage, StageKind, Vec3 } from '@/lib/api/types';
import type { ToolSolid } from '@/lib/geometry/contract';
import type { MeshData } from '@/lib/geometry/mesh';
import { CallStopped } from '@/lib/geometry/rpc';
import { along, dist, normalize, sub } from '@/lib/vec';
import { timesStopped, uncounted } from '../calculations';
import { live, setLive } from '../engine/live';
import { GpuMesh, type Capsule } from '../engine/scene-renderer';
import { session } from '../session';
import { redrawScenes } from '../views/panes';
import { worldMesh } from './analysis';
import { tissueOf } from './anatomy';
import { findMesh } from './case';
import { drillReference, referenceMesh, type DrillReference } from './drill-reference';
import { remapIds } from './ids';
import { commit, contextFor, pending } from './operations';
import { currentStage, onFinalIds, planData } from './plan';
import { packTools, strokeResult, tissueAround, type CarveParams, type Stroked } from './surgery';
import { objectIn, stageNow, type Shown } from './target';

/** Structures above this size are shown through a block around the tool while it moves */
const BLOCK_FROM = 90_000;
const BLOCK_MM = 27;
const PAUSE_MS = 1400;

interface Target {
  meshId: string;
  versionId: string;
  transform: Matrix4Elements;
  id: Promise<number>;
  /** How often the engine had been stopped when it was given the structure, see `connected` */
  stops: number;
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
  /** Since the structure was opened */
  made: ToolSolid[];
  busy: boolean;
  focus: { min: Vec3; max: Vec3 } | null;
  shown: GpuMesh | null;
}
interface Job { stageId: string; label: string; step: StageKind; /** What the strokes are for */ meshIds: string[]; targets: Map<string, Target>; strokes: ToolSolid[] }
/** One movement of the tool, and the step it was made in */
interface Stroke { stageId: string; meshIds: string[]; tool: ToolSolid; label: string; step: StageKind }
let job: Job | null = null;
let timer: ReturnType<typeof setTimeout> | undefined;
let storing: Promise<void> | null = null;
/** What the tool did while the strokes before it were being stored. It cuts once those are part of the plan. */
let held: Stroke[] = [];

/** Whether strokes are waiting to be stored, and what the last ones removed. */
export const useCarving = create<{ active: boolean; writing: boolean; lastRemovedMl: number | null }>(() => ({ active: false, writing: false, lastRemovedMl: null }));

onFinalIds((map) => {
  held = remapIds(held, map);
  if (!job) return;
  job.meshIds = remapIds(job.meshIds, map);
  const targets = [...job.targets.values()];
  for (const target of targets) {
    target.meshId = map.get(target.meshId) ?? target.meshId;
    target.versionId = map.get(target.versionId) ?? target.versionId;
  }
  job.targets = new Map(targets.map((target) => [target.meshId, target]));
});

function capsuleOf(t: ToolSolid): Capsule[] {
  if (t.kind === 'capsule' || t.kind === 'matchhead') return [{ a: t.a, b: t.b, radius: t.radius }];
  if (t.kind !== 'frustum') return [];
  // Its round end touches the flat one. Around the same point it would reach beyond it, where the tool has removed nothing.
  const radius = Math.min(t.radiusA, t.radiusB);
  return [{ a: t.a, b: along(t.b, normalize(sub(t.a, t.b)), Math.min(radius, dist(t.a, t.b))), radius }];
}

function open(stage: PlanStage, meshId: string): Target | null {
  const object = objectIn(stage, meshId);
  if (!object || object.locked) return null;
  const data = session().meshes.exact(object.version_id);
  if (!data) return null;
  return connect({
    meshId, versionId: object.version_id, transform: object.transform, volumeMm3: 0, large: data.indices.length / 3 > BLOCK_FROM, waiting: [], all: [], made: [], busy: false, focus: null, shown: null,
    before: worldMesh(object), reference: drillReference(stage, object.mesh_id),
  });
}
/** The engine for the strokes. They are no part of the task that the user can stop meanwhile. */
const engine = () => uncounted(session().geometry);
/** Gives the structure to the engine, without what the strokes that are part of the shown surface have taken out of it. */
function connect(unopened: Omit<Target, 'id' | 'stops'>): Target {
  const geometry = engine();
  const { waiting, made } = unopened;
  const done = made.slice(0, made.length - waiting.length);
  const target: Target = Object.assign(unopened, {
    all: [...waiting], focus: null, stops: timesStopped(session().geometry),
    id: unopened.before.then(async (mesh) => {
      const { id, volumeMm3 } = await geometry.carverOpen(mesh, findMesh(target.meshId)?.name);
      target.volumeMm3 = volumeMm3;
      if (done.length) await geometry.carverCommit(id, done);
      return id;
    }),
  });
  target.id.catch(() => undefined);
  return target;
}
/** The structure in the engine. An engine that was stopped for another task is given it again. */
const connected = (target: Target): Promise<number> => (target.stops === timesStopped(session().geometry) ? target : connect(target)).id;
/** Repeats work for the strokes that ended only because another task was stopped. */
const again = <R>(work: () => Promise<R>): Promise<R> =>
  work().catch((error) => {
    if (error instanceof CallStopped) return again(work);
    throw error;
  });

/** Adds one movement of the tool to the structures it touches. */
export const carve = (meshIds: string[], tool: ToolSolid, label: string, step: StageKind): void => add({ stageId: currentStage().id, meshIds, tool, label, step });
function add(stroke: Stroke): void {
  const { stageId, meshIds, tool, label, step } = stroke;
  pending.current = { finish, drop };
  clearTimeout(timer);
  useCarving.setState({ active: true });
  // In another step, under another name or on other structures, it belongs to an operation of its own: repeated, all strokes of one go through all of its structures.
  if (job && (job.stageId !== stageId || job.label !== label || job.meshIds.join() !== meshIds.join())) void store();
  if (storing) {
    held.push(stroke);
    return meshIds.forEach(preview);
  }
  job ??= { stageId, label, step, meshIds, targets: new Map(), strokes: [] };
  job.strokes.push(tool);
  for (const meshId of meshIds) {
    let target = job.targets.get(meshId);
    if (!target) {
      const opened = open(stageNow(stageId), meshId);
      if (!opened) continue;
      job.targets.set(meshId, (target = opened));
    }
    target.waiting.push(tool);
    target.all.push(tool);
    target.made.push(tool);
    // In a step that is not shown any more there is nothing to see: the structure is cut when the strokes are stored.
    if (stageId !== currentStage().id) continue;
    preview(meshId);
    void work(job, target);
  }
}
/** The pointer was released; the result is stored after a short pause. */
export function rest(): void {
  clearTimeout(timer);
  if (job) timer = setTimeout(() => void store(), PAUSE_MS);
}
/** Goes on with the strokes that were held back. */
function goOn(): void {
  // A step that was deleted meanwhile has taken its strokes with it.
  const strokes = held.filter(({ stageId }) => planData().stages.some((stage) => stage.id === stageId));
  forget(() => true);
  strokes.forEach(add);
  if (strokes.length) rest();
}
/** Forgets strokes that were held back. */
function forget(which: (stroke: Stroke) => boolean): void {
  const gone = held.filter(which);
  held = held.filter((stroke) => !which(stroke));
  gone.flatMap((stroke) => stroke.meshIds).forEach(preview);
}

/** Shows as gone what the strokes will take out of a structure: those that are not part of the shown surface yet. */
function preview(meshId: string): void {
  const target = job?.targets.get(meshId);
  const strokes = [...(target?.waiting ?? []), ...held.flatMap((stroke) => (stroke.meshIds.includes(meshId) ? [stroke.tool] : []))];
  setLive(meshId, target || strokes.length ? { carve: strokes.flatMap(capsuleOf) } : null);
}
const inside = (box: { min: Vec3; max: Vec3 }, tool: ToolSolid): boolean =>
  capsuleOf(tool).every(({ a, b, radius }) => [a, b].every((p) => p.every((v, c) => v - radius - 1 > box.min[c] && v + radius + 1 < box.max[c])));

async function work(owner: Job, target: Target): Promise<void> {
  if (target.busy) return;
  target.busy = true;
  const geometry = engine();
  const show = (mesh: MeshData, prepared: ConstructorParameters<typeof GpuMesh>[1]) => {
    if (job !== owner) return;
    const gpu = new GpuMesh(mesh, prepared);
    setLive(target.meshId, target.focus ? { block: { mesh: gpu, ...target.focus } } : { mesh: gpu, matrix: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1] });
    target.shown?.dispose();
    target.shown = gpu;
  };
  try {
    await again(async () => {
      for (let id = await connected(target); job === owner && target.waiting.length; id = await connected(target)) {
        const tools = [...target.waiting];
        if (target.large && (!target.focus || !inside(target.focus, tools[tools.length - 1]))) {
          // Bring the whole structure up to date, then cut out a new block around the tool.
          const [{ a, b, radius }] = capsuleOf(tools[tools.length - 1]);
          const center = [0, 1, 2].map((c) => (a[c] + b[c]) / 2) as Vec3;
          // It holds all of the tool. Where a long or wide one reaches out of it, what that has removed would be missing in what is shown.
          const half = Math.max(BLOCK_MM, dist(a, b) / 2 + radius + 2);
          await geometry.carverCommit(id, target.all.splice(0));
          const focus = { min: center.map((v) => v - half) as Vec3, max: center.map((v) => v + half) as Vec3 };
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
        if (job === owner) preview(target.meshId);
      }
    });
  } catch (error) {
    if (job === owner) {
      toast.error('The tool stopped', error);
      drop();
    }
  } finally {
    target.busy = false;
  }
}

/** The surface of a bone as it was before drilling began on it in the step; null when it cannot be loaded. */
const surfaceBefore = (target: Target): Promise<MeshData | null> =>
  (target.reference?.resumed ? referenceMesh(target.reference) : target.before).catch(() => null);

/** What was said already in the open case: strokes are stored every few seconds, and the reason stays the same. */
const said = new WeakMap<AbortSignal, Set<string>>();
function sayOnce(notes: string[] = []): void {
  const { signal } = session();
  const known = said.get(signal) ?? new Set<string>();
  said.set(signal, known);
  for (const note of notes) {
    if (!known.has(note)) toast.info(note);
    known.add(note);
  }
}

/** Stores everything that has been removed, also what was removed while the strokes before it were being stored. */
export async function finish(): Promise<void> {
  while (storing || job) await store();
}
/** Stores what has been removed as one change of the step. */
function store(): Promise<void> {
  if (storing) return storing;
  if (!job) return Promise.resolve();
  const done = job;
  clearTimeout(timer);
  useCarving.setState({ writing: true });
  storing = (async () => {
    try {
      const geometry = engine();
      const stroked: Stroked[] = [];
      const resumed: string[] = [];
      // What the strokes were made on. When the step shows something else by now, they do not belong there.
      const opened: Shown[] = [];
      for (const target of done.targets.values()) {
        while (target.busy) await new Promise((resolve) => setTimeout(resolve, 15));
        const { mesh, volumeMm3, removed: part } = await again(async () => geometry.carverCommit(await connected(target), target.large ? target.all.splice(0) : target.waiting.splice(0), true));
        void target.id.then((id) => geometry.carverClose(id)).catch(() => undefined);
        // A stroke through empty space changes nothing.
        if (!part || target.volumeMm3 - volumeMm3 <= 1e-3) continue;
        const bone = tissueOf(findMesh(target.meshId)?.structure ?? '') === 'bone';
        stroked.push({ meshId: target.meshId, rest: volumeMm3 > 0 ? mesh : null, part, ...(bone && { surface: await surfaceBefore(target) }) });
        opened.push({ mesh_id: target.meshId, version_id: target.versionId, transform: target.transform });
        if (bone && target.reference?.resumed) resumed.push(target.meshId);
      }
      if (!stroked.length) return;
      const targets = [...done.targets.keys()];
      const stage = stageNow(done.stageId);
      const read = new Set<string>();
      const context = contextFor(stage.objects, read);
      const around = stroked.some((s) => s.surface === undefined) ? tissueAround(stage.objects, targets) : null;
      const result = await again(() => strokeResult(context, done.label, stroked, around ?? [], geometry)).catch((error) => {
        if (!around?.length) throw error;
        // The strokes count, also when the tissue around cannot be loaded.
        toast.error('What was removed is not cut out of brain and edema', error);
        return again(() => strokeResult(context, done.label, stroked, [], geometry));
      });
      const params: CarveParams = { targets, label: done.label, strokes: packTools(done.strokes), resumed, ...(around && { around }) };
      const written = await commit('carve', { ...result, step: done.step, params: { ...params } }, done.stageId, [...opened, ...stage.objects.filter((o) => read.has(o.mesh_id))]);
      // The first strokes begin a step. Those that follow them go into it as well.
      if (written) held = held.map((stroke) => (stroke.stageId === done.stageId ? { ...stroke, stageId: written.id } : stroke));
      useCarving.setState({ lastRemovedMl: result.metrics?.[0].value ?? null });
      sayOnce(result.notes);
      if (stroked.some((s) => s.surface === null)) toast.info('Removed bone surface not given', { description: 'The surface from before drilling could not be loaded.' });
    } catch (error) {
      toast.error('The last strokes were not kept', error);
      // Strokes that went on where these had been would leave a hole that nothing leads to.
      forget((stroke) => stroke.stageId === done.stageId && stroke.meshIds.some((meshId) => done.targets.has(meshId)));
    }
  })().finally(() => {
    // Not at the end of the block above: with nothing to store, that is over before `storing` is set.
    release(done);
    storing = null;
    useCarving.setState({ writing: false });
    goOn();
  });
  return storing;
}
/** Forgets the strokes that are not stored yet. Those that are being stored cannot be taken back any more. */
export function drop(): void {
  if (storing && !held.length) toast.info('The last strokes are still being stored', { description: 'They can be undone in a moment.' });
  forget(() => true);
  const done = job;
  if (!done || storing) return;
  clearTimeout(timer);
  release(done);
  for (const target of done.targets.values()) void target.id.then((id) => engine().carverClose(id)).catch(() => undefined);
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
/** What strokes have taken out of a structure of the shown step that its stored surface still has */
export const notStoredOn = (meshId: string): Capsule[] => {
  const { id } = currentStage();
  const made = job?.stageId === id ? (job.targets.get(meshId)?.made ?? []) : [];
  return [...made, ...held.flatMap((stroke) => (stroke.stageId === id && stroke.meshIds.includes(meshId) ? [stroke.tool] : []))].flatMap(capsuleOf);
};
