/**
 * Surgical steps as operations on the surfaces of a step. Every one cuts real geometry; its
 * parameters are kept, so that it can be repeated on changed anatomy.
 */
import type { MeasurementUnit, Operation, OperationMetric, StageObject, Vec3 } from '@/lib/api/types';
import { GeometryError, type ToolSolid } from '@/lib/geometry/contract';
import { boundsOf, type MeshData } from '@/lib/geometry/mesh';
import { corridorSolids, reachSolids, type Corridor } from '@/lib/surgery/corridor';
import { foldOf, type Hinge, type LayerCut } from '@/lib/surgery/open';
import { add, along, frameMatrix, multiply, normalize, pathLength, perpendicular, rotationAbout, scale, sub, translation } from '@/lib/vec';
import { session } from '../session';
import { tissueOf, type Tissue } from './anatomy';
import { findMesh } from './case';
import { surfaceRemoved } from './drill-reference';
import { finalId } from './ids';
import { currentStage } from './plan';
import { defineOperation, type MeshChange, type MeshCreation, type OperationContext, type OperationResult } from './operations';

const metric = (key: string, label: string, value: number, unit: MeasurementUnit, basis: OperationMetric['basis'] = 'simulated'): OperationMetric => ({ key, label, value, unit, basis });
const cm2 = (mm2: number) => mm2 / 100;
const ml = (mm3: number) => mm3 / 1000;
const isNothing = (error: unknown) => error instanceof GeometryError && error.code === 'empty_result';

/** Structures of a kind in the current step, visible ones by default. */
export function objectsOf(tissues: Tissue[], options: { hidden?: boolean; objects?: StageObject[] } = {}): StageObject[] {
  return (options.objects ?? currentStage().objects).filter((o) => {
    const mesh = findMesh(o.mesh_id);
    return !!mesh && (options.hidden || o.visible) && tissues.includes(tissueOf(mesh.structure));
  });
}
const look = (context: OperationContext, meshId: string): Pick<MeshCreation, 'color' | 'opacity' | 'material'> => {
  const object = context.objects.find((o) => o.mesh_id === meshId);
  return { color: object?.color ?? '#cccccc', opacity: 1, material: object?.material };
};
const floorFor = async (context: OperationContext, meshId: string): Promise<MeshData | undefined> => {
  if (tissueOf(context.structure(meshId)) !== 'skin') return undefined;
  const skull = context.objects.find((o) => context.structure(o.mesh_id) === 'skull');
  return skull ? context.mesh(skull.mesh_id) : undefined;
};

// ---------------------------------------------------------------- outlines

export interface Outline {
  /** Along the surface, about every 2 mm */
  line: Vec3[];
  /** Outward surface normals at those points */
  normals: Vec3[];
}

export interface IncisionParams extends Outline {
  /** From outside inwards; layers that the line does not reach are left as they are */
  layers: string[];
  closed: boolean;
  closing: Vec3[] | null;
  widthMm: number;
  flap: boolean;
  angleDeg: number;
  bendMm: number;
  /** The line was cut open by an incision before: this operation frees the flap along it and cuts nothing again */
  cutBefore?: boolean;
}
/**
 * The operation that reflects a flap along an incision that was only cut open. The line is not cut a second time,
 * and layers that the incision did not reach stay as they are.
 */
export function reflection(incision: Pick<Operation, 'params' | 'changes'>, angleDeg: number, bendMm: number): IncisionParams {
  const made = incision.params as unknown as IncisionParams;
  const opened = new Set(incision.changes.map((change) => finalId(change.mesh_id)));
  const layers = made.layers.filter((id) => opened.has(finalId(id)));
  return { ...made, layers: layers.length ? layers : made.layers, flap: true, cutBefore: true, angleDeg, bendMm };
}
export const incise = defineOperation<IncisionParams>({
  type: 'incision',
  step: 'scalp_incision',
  replayable: true,
  async run(context, p) {
    const changes: MeshChange[] = [];
    const created: MeshCreation[] = [];
    const notes: string[] = [];
    // The length belongs to the operation that made the cut.
    const metrics = p.cutBefore ? [] : [metric('incision_length', 'Incision length', pathLength(p.closed ? [...p.line, p.line[0]] : p.line), 'mm')];
    let hinge: Hinge | null = null;
    for (const meshId of p.layers) {
      const name = context.name(meshId);
      const cut: LayerCut = {
        points: p.line, normals: p.normals, slits: p.cutBefore ? [] : [{ points: p.line, closed: p.closed, widthMm: p.widthMm }],
        panels: p.flap ? [{ line: p.line, closing: p.closing ?? undefined, hinged: !p.closed }] : [], burrHoles: [], gapMm: 2, maxDepthMm: 30, floor: await floorFor(context, meshId),
      };
      let opening;
      try {
        opening = await session().geometry.openLayer(await context.mesh(meshId), cut, name);
      } catch (error) {
        // The first layer must be reached; deeper ones may end before the line does.
        if (!isNothing(error) || meshId === p.layers[0]) throw error;
        notes.push(`${name} is not reached and stays as it is.`);
        continue;
      }
      changes.push({ meshId, mesh: opening.rest, solid: true });
      const piece = opening.pieces[0];
      if (piece) {
        hinge ??= piece.fold;
        created.push({
          name: `${name} flap`, structure: context.structure(meshId), group: 'Flaps', parentMeshId: meshId, label: 'Flap', mesh: piece.mesh, ...look(context, meshId),
          fold: hinge && !p.closed ? foldOf(hinge, p.angleDeg, p.bendMm) : null,
        });
      }
      if (meshId === p.layers[0]) {
        metrics.push(metric('layer_thickness', `${name} thickness`, opening.thicknessMm, 'mm'));
        if (p.flap) metrics.push(metric('flap_area', 'Flap area', cm2(opening.panelAreaMm2), 'cm²'));
      }
    }
    return { label: p.flap ? 'Reflect flap' : 'Incision', changes, created, metrics, notes, uncovers: ['muscle', 'bone'] };
  },
});

export interface MuscleParams { meshId: string; hinge: [Vec3, Vec3]; outward: Vec3; free: Vec3; technique: 'submuscular' | 'subfascial' | 'interfascial'; layerMm: number; angleDeg: number; bendMm: number }
export const detachMuscle = defineOperation<MuscleParams>({
  type: 'muscle',
  step: 'muscle_dissection',
  replayable: true,
  async run(context, p) {
    const name = context.name(p.meshId);
    const superficial = p.technique !== 'submuscular';
    const { rest, flap, volumeMm3, fold } = await session().geometry.detachAbove(await context.mesh(p.meshId), { hinge: p.hinge, outward: p.outward, free: p.free, layerMm: superficial ? p.layerMm : undefined }, name);
    return {
      label: { submuscular: 'Submuscular dissection', subfascial: 'Subfascial dissection', interfascial: 'Interfascial dissection' }[p.technique],
      changes: [{ meshId: p.meshId, mesh: rest, solid: true }],
      created: [{ name: superficial ? `${name}, superficial layer` : `${name} flap`, structure: context.structure(p.meshId), group: 'Flaps', parentMeshId: p.meshId, label: 'Reflected', mesh: flap, ...look(context, p.meshId), fold: foldOf(fold, p.angleDeg, p.bendMm) }],
      uncovers: superficial ? [] : ['bone'],
      metrics: [metric('reflected_volume', 'Reflected volume', ml(volumeMm3), 'mL'), metric('muscle_base', 'Width of the base', pathLength(p.hinge), 'mm')],
      notes: superficial ? [`Fascia is not visible in the images. The layer has a constant thickness of ${p.layerMm} mm and only approximates the ${p.technique} plane.`] : [],
    };
  },
});

export interface CraniotomyParams extends Outline {
  meshId: string;
  kerfMm: number;
  burrHoles: { center: Vec3; normal: Vec3 }[];
  burrDiameterMm: number;
  maxDepthMm: number;
  /** Empty outline: burr holes only */
  flap: 'lift' | 'remove' | 'in-place';
  liftMm: number;
}
/** Off the skull and past the edge of the opening, towards the top of the head, so that the view into it stays free. */
const aside = (outward: Vec3, liftMm: number, widthMm: number): Vec3 => add(scale(outward, liftMm), scale(perpendicular(outward, Math.abs(outward[2]) > 0.8 ? [0, -1, 0] : [0, 0, 1]), widthMm * 0.9));
export const craniotomy = defineOperation<CraniotomyParams>({
  type: 'craniotomy',
  step: 'craniotomy',
  replayable: true,
  async run(context, p) {
    const name = context.name(p.meshId);
    const outline = p.line.length > 2;
    const cut: LayerCut = {
      points: outline ? p.line : p.burrHoles.map((h) => h.center), normals: outline ? p.normals : p.burrHoles.map((h) => h.normal),
      slits: outline ? [{ points: p.line, closed: true, widthMm: p.kerfMm }] : [], panels: outline ? [{ line: p.line, hinged: false }] : [],
      burrHoles: p.burrHoles.map((h) => ({ ...h, radiusMm: p.burrDiameterMm / 2 })), gapMm: 8, maxDepthMm: p.maxDepthMm,
    };
    const opening = await session().geometry.openLayer(await context.mesh(p.meshId), cut, name);
    const piece = opening.pieces[0];
    const outward = normalize(p.normals.length ? p.normals.reduce((a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]] as Vec3) : p.burrHoles[0].normal);
    return {
      label: outline ? 'Craniotomy' : `Burr hole${p.burrHoles.length > 1 ? 's' : ''}`,
      changes: [{ meshId: p.meshId, mesh: opening.rest, solid: true }],
      // The dura is often not segmented; then the brain is what appears.
      uncovers: objectsOf(['dura'], { objects: context.objects }).length ? ['dura'] : ['brain'],
      created: piece
        ? [{ name: 'Bone flap', structure: 'bone_flap', group: 'Flaps', parentMeshId: p.meshId, label: 'Bone flap', mesh: piece.mesh, ...look(context, p.meshId), hidden: p.flap === 'remove', transform: p.flap === 'lift' ? translation(aside(outward, p.liftMm, opening.widthMm)) : undefined }]
        : [],
      metrics: [
        ...(outline ? [
          metric('opening_area', 'Opening, outer surface', cm2(opening.areaMm2), 'cm²'), metric('opening_inner_area', 'Opening, inner surface', cm2(opening.innerAreaMm2), 'cm²'),
          metric('opening_length', 'Opening length', opening.lengthMm, 'mm'), metric('opening_width', 'Opening width', opening.widthMm, 'mm'), metric('bone_thickness', 'Mean bone thickness', opening.thicknessMm, 'mm'),
        ] : []),
        ...(piece ? [metric('flap_volume', 'Bone flap', ml(piece.volumeMm3), 'mL')] : []),
        metric('bone_lost', 'Bone lost to drill and saw', ml(opening.lostMm3), 'mL'),
      ],
      notes: opening.crumbs ? [`${opening.crumbs} loose splinter${opening.crumbs > 1 ? 's' : ''} at the edge removed.`] : [],
    };
  },
});

/** The dura is thinner than a voxel. This is what a wall of the dural sac is given. */
const DURA_MM = 0.5;
export interface DuraParams extends Outline {
  meshId: string;
  kind: 'flap' | 'straight' | 'cruciate' | 'remove';
  /**
   * Cruciate: ends of the crossing incisions; the first point of `line` is the middle.
   * Straight: ends of the cross-cuts, two at the start of the line and two at its end.
   */
  arms: Vec3[];
  /** Straight: outward normals there */
  armNormals?: Vec3[];
  angleDeg: number;
  bendMm: number;
}
export const openDura = defineOperation<DuraParams>({
  type: 'dura',
  step: 'dural_opening',
  replayable: true,
  async run(context, p) {
    const name = context.name(p.meshId);
    const crossing = p.kind === 'cruciate';
    const straight = p.kind === 'straight';
    const [middle] = p.line;
    const [a, b, c, d] = p.arms;
    const cut: LayerCut = {
      points: straight ? [...p.line, ...p.arms] : p.line, normals: straight ? [...p.normals, ...(p.armNormals ?? [])] : p.normals, burrHoles: [], gapMm: 1, maxDepthMm: 6, crumbMm3: 1,
      slits: (crossing ? [[a, middle, c], [b, middle, d]] : straight ? [p.line, [a, middle, b], [c, p.line[p.line.length - 1], d]] : [p.line]).map((points) => ({ points, closed: p.kind === 'remove', widthMm: 0.4 })),
      panels: crossing ? p.arms.map((arm, i) => ({ line: [arm, middle, p.arms[(i + 1) % 4]], hinged: true }))
        : straight ? [{ line: [a, ...p.line, c], hinged: true }, { line: [d, ...p.line.toReversed(), b], hinged: true }]
        : [{ line: p.line, hinged: p.kind === 'flap' }],
      ...(tissueOf(context.structure(p.meshId)) === 'canal' && { wallMm: DURA_MM, stepMm: 1 }),
    };
    const opening = await session().geometry.openLayer(await context.mesh(p.meshId), cut, name);
    const several = opening.pieces.length > 1;
    return {
      label: { flap: 'Dural flap', straight: 'Straight dural opening', cruciate: 'Cruciate dural opening', remove: 'Dural excision' }[p.kind],
      changes: [{ meshId: p.meshId, mesh: opening.rest, solid: true }],
      uncovers: ['brain'],
      created: opening.pieces.map((piece, i) => ({
        name: several ? `Dural flap ${i + 1}` : p.kind === 'flap' ? 'Dural flap' : 'Dura, removed part', structure: 'dura', group: 'Flaps', parentMeshId: p.meshId, label: 'Dural flap', mesh: piece.mesh, ...look(context, p.meshId),
        fold: piece.fold ? foldOf(piece.fold, p.angleDeg, p.bendMm) : null, hidden: p.kind === 'remove',
      })),
      notes: opening.hollowed ? [`The dura itself is not visible in the images. ${name} was given a wall of ${DURA_MM} mm; fluid inside is not shown.`] : [],
      metrics: [metric('dural_opening', 'Dural opening', cm2(opening.areaMm2), 'cm²')],
    };
  },
});

// ---------------------------------------------------------------- corridor

export interface CorridorParams extends Corridor {
  method: 'corticectomy' | 'retraction';
  channelMm: number;
  influence: number;
  /** Structures that are cut or pushed aside */
  targets: string[];
  /** Structures that only move, e.g. vessels in retracted tissue */
  follow: string[];
}
export const makeCorridor = defineOperation<CorridorParams>({
  type: 'corridor',
  step: 'corridor',
  replayable: true,
  async run(context, p) {
    const { geometry } = session();
    const changes: MeshChange[] = [];
    const metrics = [metric('corridor_length', 'Corridor length', pathLength(p.path), 'mm')];
    const notes: string[] = [];
    if (p.method === 'corticectomy') {
      const { parts, totalMm3 } = await geometry.removeTools(await Promise.all(p.targets.map((meshId) => context.mesh(meshId))), corridorSolids(p));
      let sum = 0;
      parts.forEach((part, i) => {
        if (typeof part === 'string') return;
        const meshId = p.targets[i];
        changes.push({ meshId, mesh: part.mesh, solid: true });
        metrics.push(metric(`removed:${meshId}`, `${context.name(meshId)} removed`, ml(part.removedMm3), 'mL'));
        sum += part.removedMm3;
      });
      // Structures overlap, an automatic brain contains the edema: the total is the tissue that is gone, not the sum of what each structure lost.
      if (changes.length > 1) metrics.push(metric('removed', sum - totalMm3 > 1 ? 'Tissue removed in total, overlapping structures counted once' : 'Tissue removed in total', ml(totalMm3), 'mL'));
    } else {
      let shift = 0;
      for (const [ids, cut] of [[p.targets, true], [p.follow, false]] as const) {
        for (const meshId of ids) {
          try {
            const result = await geometry.retractTissue(await context.mesh(meshId), { ...p, cut });
            changes.push({ meshId, mesh: result.mesh, solid: cut });
            shift = Math.max(shift, result.maxShiftMm);
          } catch (error) {
            if (!isNothing(error)) throw error;
          }
        }
      }
      metrics.push(metric('retraction', 'Largest displacement', shift, 'mm'));
      notes.push('The displacement is geometric. It does not predict how real tissue moves, or the pressure on it.');
    }
    if (!changes.length) throw new GeometryError('empty_result', 'The corridor does not pass through any of the chosen structures.');
    return { label: p.method === 'corticectomy' ? 'Corridor' : 'Retraction', changes, metrics, notes };
  },
});

// --------------------------------------------------------------- resection

/** Cuts the shape of a structure out of the tissue around it, where they overlap. */
async function hollow(context: OperationContext, shape: MeshData, around: string[]): Promise<MeshChange[]> {
  const changes: MeshChange[] = [];
  for (const meshId of around) {
    try {
      changes.push({ meshId, mesh: await session().geometry.boolean(await context.mesh(meshId), shape, 'subtract') });
    } catch (error) {
      if (!isNothing(error)) throw error;
    }
  }
  return changes;
}

/**
 * What is taken out of a tumor is kept as one structure, the resection cavity: the part joins
 * the cavity the tumor already has in the step, or becomes that cavity. So every way of removing
 * tumor leaves the cavity, and strokes after a pause do not each make a structure of their own.
 */
export async function intoCavity(context: OperationContext, tumorId: string, removed: MeshData): Promise<{ changes: MeshChange[]; created: MeshCreation[] }> {
  const cavity = context.objects.findLast((o) => {
    const mesh = findMesh(o.mesh_id);
    return !o.locked && mesh?.structure === 'cavity' && !!mesh.parent_mesh_id && finalId(mesh.parent_mesh_id) === finalId(tumorId);
  });
  if (cavity) {
    try {
      return { changes: [{ meshId: cavity.mesh_id, mesh: await session().geometry.boolean(await context.mesh(cavity.mesh_id), removed, 'union') }], created: [] };
    } catch {
      // A cavity that cannot take the part in, edited into an open surface or not loadable, stays as it is: the part becomes a cavity of its own.
    }
  }
  return { changes: [], created: [{ name: 'Resection cavity', structure: 'cavity', group: 'Resection', color: '#e8b04a', opacity: 0.28, parentMeshId: tumorId, label: 'Cavity', mesh: removed }] };
}

export interface ResectParams { meshId: string; method: 'complete' | 'debulk' | 'exposed'; rimMm: number; corridor: Corridor | null; around: string[] }
export const resect = defineOperation<ResectParams>({
  type: 'resection',
  step: 'resection',
  replayable: true,
  async run(context, p): Promise<OperationResult> {
    const { geometry } = session();
    const name = context.name(p.meshId);
    const tumor = await context.mesh(p.meshId);
    const before = (await geometry.measure(tumor)).volumeMm3 ?? 0;
    if (p.method === 'complete') {
      const around = await hollow(context, tumor, p.around);
      const cavity = await intoCavity(context, p.meshId, tumor);
      return { label: `Remove ${name}`, removed: [p.meshId], changes: [...around, ...cavity.changes], created: cavity.created, metrics: [metric('resected', 'Resected volume', ml(before), 'mL')] };
    }
    if (p.method === 'debulk') {
      const { mesh, removedMm3, core } = await geometry.debulk(tumor, p.rimMm);
      const cavity = await intoCavity(context, p.meshId, core);
      return { label: `Debulk ${name}`, changes: [{ meshId: p.meshId, mesh }, ...cavity.changes], created: cavity.created, metrics: [metric('resected', 'Resected volume', ml(removedMm3), 'mL'), metric('rim', 'Remaining rim', p.rimMm, 'mm')] };
    }
    if (!p.corridor) throw new GeometryError('invalid_input', 'Choose a trajectory with a corridor first.');
    // What an instrument reaches straight down the corridor, to the far side of the lesion.
    const { min, max } = boundsOf(tumor);
    const solids: ToolSolid[] = reachSolids(p.corridor, Math.hypot(...sub(max, min)));
    const [part] = (await geometry.removeTools([tumor], solids)).parts;
    if (part === 'untouched') throw new GeometryError('empty_result', 'The tool does not touch this object, so nothing was removed.');
    if (part === 'nothing-left') throw new GeometryError('empty_result', 'Nothing would be left of this object.');
    const cavity = await intoCavity(context, p.meshId, part.removed);
    return { label: `Resect exposed part of ${name}`, changes: [{ meshId: p.meshId, mesh: part.mesh }, ...cavity.changes], created: cavity.created, metrics: [metric('resected', 'Resected volume', ml(part.removedMm3), 'mL')] };
  },
});

export interface CarveParams {
  targets: string[];
  label: string;
  /** ax ay az bx by bz radius kind, eight numbers per piece */
  strokes: number[];
  /**
   * Structures on which this operation went on where the drill operation before it in the step had
   * stopped; on the others drilling began with it. Operations stored without this go on wherever
   * they find the surface that the drill operation before them left.
   */
  resumed?: string[];
}
const KINDS = ['capsule', 'matchhead', 'frustum'] as const;
export const packTools = (tools: ToolSolid[]): number[] =>
  tools.flatMap((t) => {
    if (t.kind !== 'capsule' && t.kind !== 'matchhead' && t.kind !== 'frustum') return [];
    return [...t.a, ...t.b, t.kind === 'frustum' ? t.radiusA : t.radius, KINDS.indexOf(t.kind)].map((v) => Math.round(v * 1000) / 1000);
  });
export function unpackTools(numbers: number[]): ToolSolid[] {
  const tools: ToolSolid[] = [];
  for (let i = 0; i + 7 < numbers.length; i += 8) {
    const a = numbers.slice(i, i + 3) as Vec3;
    const b = numbers.slice(i + 3, i + 6) as Vec3;
    const radius = numbers[i + 6];
    const kind = KINDS[numbers[i + 7]];
    tools.push(kind === 'frustum' ? { kind, a, b, radiusA: radius, radiusB: radius } : { kind, a, b, radius });
  }
  return tools;
}
/** Volume and, for bone, surface that strokes of the drill or the aspirator removed. */
export const carveMetrics = (removedMm3: number, boneSurfaceMm2: number | null): OperationMetric[] => [
  metric('removed', 'Volume removed', ml(removedMm3), 'mL'),
  // Of the surface the bone had before drilling began in the step. The walls of the pits that the drill made itself are not surface that was removed.
  ...(boneSurfaceMm2 === null ? [] : [metric('removed_area', 'Bone surface removed, as it was before drilling', cm2(boneSurfaceMm2), 'cm²')]),
];

/**
 * An operation sees the step as it is, not the operations before it. A drill operation that goes
 * on where another stopped still refers to the surface from before the first one, so each one
 * leaves here, per structure, the surface it started from and the surface it left.
 */
const drilled = new Map<string, { reference: MeshData; left: MeshData }>();
let drilledIn: AbortSignal | null = null;
const sameSurface = (a: MeshData, b: MeshData): boolean =>
  a === b || (a.positions.length === b.positions.length && a.indices.length === b.indices.length && a.positions.every((v, i) => v === b.positions[i]) && a.indices.every((v, i) => v === b.indices[i]));

/** Drill and aspirator. While drilling the result comes from the carver; this repeats it. */
export const carveAgain = defineOperation<CarveParams>({
  type: 'carve',
  replayable: true,
  async run(context, p) {
    const { geometry, signal } = session();
    if (drilledIn !== signal) {
      // Surfaces of a case that was closed are not needed again.
      drilled.clear();
      drilledIn = signal;
    }
    const before = await Promise.all(p.targets.map((meshId) => context.mesh(meshId)));
    const { parts } = await geometry.removeTools(before, unpackTools(p.strokes));
    const changes: MeshChange[] = [];
    const created: MeshCreation[] = [];
    let total = 0;
    let surface: number | null = null;
    for (const [i, part] of parts.entries()) {
      if (typeof part === 'string') continue;
      const meshId = p.targets[i];
      changes.push({ meshId, mesh: part.mesh });
      total += part.removedMm3;
      const tissue = tissueOf(context.structure(meshId));
      if (tissue === 'tumor') {
        const cavity = await intoCavity(context, meshId, part.removed);
        changes.push(...cavity.changes);
        created.push(...cavity.created);
      }
      if (tissue !== 'bone') continue;
      const earlier = !p.resumed || p.resumed.includes(meshId) ? drilled.get(finalId(meshId)) : undefined;
      const reference = earlier && sameSurface(earlier.left, before[i]) ? earlier.reference : before[i];
      surface = (surface ?? 0) + surfaceRemoved(part.removed, reference);
      drilled.set(finalId(meshId), { reference, left: part.mesh });
    }
    return { label: p.label, changes, created, metrics: carveMetrics(total, surface) };
  },
});

// ------------------------------------------------------------------- spine

export interface SpineBox { center: Vec3; /** Right, posterior and up, unit vectors */ axes: [Vec3, Vec3, Vec3]; size: [number, number, number] }
export const boxMatrix = ({ center, axes, size }: SpineBox): number[] =>
  multiply(frameMatrix(...axes, center), [size[0], 0, 0, 0, 0, size[1], 0, 0, 0, 0, size[2], 0, 0, 0, 0, 1]);

export interface LaminectomyParams { targets: string[]; kind: 'laminectomy' | 'hemilaminectomy' | 'laminotomy' | 'laminoplasty' | 'facetectomy'; box: SpineBox; openDeg: number; /** Side that opens in a laminoplasty */ side: 'left' | 'right' }
export const SPINE_LABELS: Record<LaminectomyParams['kind'], string> = { laminectomy: 'Laminectomy', hemilaminectomy: 'Hemilaminectomy', laminotomy: 'Laminotomy', laminoplasty: 'Laminoplasty', facetectomy: 'Facetectomy' };
export const laminectomy = defineOperation<LaminectomyParams>({
  type: 'laminectomy',
  step: 'bone_removal',
  replayable: true,
  async run(context, p) {
    const { geometry } = session();
    const changes: MeshChange[] = [];
    const created: MeshCreation[] = [];
    let removed = 0;
    const solid: ToolSolid = { kind: 'box', matrix: boxMatrix(p.box) };
    const [right, back, up] = p.box.axes;
    const [w, d, h] = p.box.size;
    const outer = p.side === 'right' ? right : scale(right, -1);
    for (const meshId of p.targets) {
      const mesh = await context.mesh(meshId);
      try {
        if (p.kind !== 'laminoplasty') {
          const { inside, outside } = await geometry.splitBySolid(mesh, await geometry.toolMesh(solid));
          const { volumeMm3 } = await geometry.measure(inside);
          changes.push({ meshId, mesh: outside, solid: true });
          created.push({ name: `${context.name(meshId)}, removed bone`, structure: 'bone_piece', group: 'Flaps', parentMeshId: meshId, label: 'Removed bone', mesh: inside, ...look(context, meshId), hidden: true });
          removed += volumeMm3 ?? 0;
          continue;
        }
        // A complete cut on the opening side, a hinge on the other: the arch swings open about it.
        const slit: ToolSolid = { kind: 'box', matrix: boxMatrix({ ...p.box, center: along(p.box.center, outer, w / 2), size: [2, d, h] }) };
        const cut = await geometry.subtractTools(mesh, [slit]);
        const { inside, outside } = await geometry.splitBySolid(cut.mesh, await geometry.toolMesh(solid));
        const pivot = along(along(p.box.center, outer, -w / 2), back, -d / 2 + 2);
        const angle = ((p.side === 'right' ? 1 : -1) * p.openDeg * Math.PI) / 180;
        changes.push({ meshId, mesh: outside, solid: true });
        created.push({ name: `${context.name(meshId)}, posterior arch`, structure: 'bone_piece', group: 'Flaps', parentMeshId: meshId, label: 'Hinged arch', mesh: inside, ...look(context, meshId), transform: rotationAbout(pivot, up, angle) });
        removed += cut.removedMm3;
      } catch (error) {
        if (!isNothing(error)) throw error;
      }
    }
    if (!changes.length) throw new GeometryError('empty_result', 'The box does not meet any bone. Move it onto the lamina.');
    const levels = changes.filter((c) => /^(vertebra_|sacrum)/.test(context.structure(c.meshId))).map((c) => context.name(c.meshId));
    return { label: [SPINE_LABELS[p.kind], ...levels].join(', '), changes, created, metrics: [metric('removed', 'Bone removed', ml(removed), 'mL'), metric('window_width', 'Width of the opening', w, 'mm'), metric('window_height', 'Height of the opening', h, 'mm')] };
  },
});
