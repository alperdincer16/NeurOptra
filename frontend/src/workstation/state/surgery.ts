/**
 * Surgical steps as operations on the surfaces of a step. Every one cuts real geometry; its
 * parameters are kept, so that it can be repeated on changed anatomy.
 */
import type { MeasurementUnit, OperationMetric, StageObject, Vec3 } from '@/lib/api/types';
import { GeometryError, type ToolSolid } from '@/lib/geometry/contract';
import { boundsOf, type MeshData } from '@/lib/geometry/mesh';
import { corridorSolids, type Corridor } from '@/lib/surgery/corridor';
import { foldOf, type Hinge, type LayerCut } from '@/lib/surgery/open';
import { add, along, frameMatrix, multiply, normalize, pathLength, perpendicular, rotationAbout, scale, sub, translation } from '@/lib/vec';
import { session } from '../session';
import { tissueOf, type Tissue } from './anatomy';
import { findMesh } from './case';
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
}
export const incise = defineOperation<IncisionParams>({
  type: 'incision',
  step: 'scalp_incision',
  replayable: true,
  async run(context, p) {
    const changes: MeshChange[] = [];
    const created: MeshCreation[] = [];
    const notes: string[] = [];
    const lengthMm = pathLength(p.closed ? [...p.line, p.line[0]] : p.line);
    const metrics = [metric('incision_length', 'Incision length', lengthMm, 'mm')];
    let hinge: Hinge | null = null;
    for (const meshId of p.layers) {
      const name = context.name(meshId);
      const cut: LayerCut = {
        points: p.line, normals: p.normals, slits: [{ points: p.line, closed: p.closed, widthMm: p.widthMm }],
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
        if (p.flap) metrics.push(metric('flap_area', 'Flap area', cm2(opening.areaMm2), 'cm²'));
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
      const solids = corridorSolids(p);
      let total = 0;
      for (const meshId of p.targets) {
        try {
          const { mesh, removedMm3 } = await geometry.subtractTools(await context.mesh(meshId), solids);
          changes.push({ meshId, mesh, solid: true });
          metrics.push(metric(`removed:${meshId}`, `${context.name(meshId)} removed`, ml(removedMm3), 'mL'));
          total += removedMm3;
        } catch (error) {
          if (!isNothing(error)) throw error;
        }
      }
      if (changes.length > 1) metrics.push(metric('removed', 'Tissue removed in total', ml(total), 'mL'));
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
    const cavity = (mesh: MeshData): MeshCreation => ({ name: 'Resection cavity', structure: 'cavity', group: 'Resection', color: '#e8b04a', opacity: 0.28, parentMeshId: p.meshId, label: 'Cavity', mesh });
    if (p.method === 'complete') {
      return {
        label: `Remove ${name}`, removed: [p.meshId], changes: await hollow(context, tumor, p.around), created: [cavity(tumor)],
        metrics: [metric('resected', 'Resected volume', ml(before), 'mL')],
      };
    }
    if (p.method === 'debulk') {
      const { mesh, removedMm3, core } = await geometry.debulk(tumor, p.rimMm);
      return { label: `Debulk ${name}`, changes: [{ meshId: p.meshId, mesh }], created: [cavity(core)], metrics: [metric('resected', 'Resected volume', ml(removedMm3), 'mL'), metric('rim', 'Remaining rim', p.rimMm, 'mm')] };
    }
    if (!p.corridor) throw new GeometryError('invalid_input', 'Choose a trajectory with a corridor first.');
    // What an instrument reaches straight down the corridor, to the far side of the lesion.
    const { path } = p.corridor;
    const [min, max] = Object.values(boundsOf(tumor)) as [Vec3, Vec3];
    const end = along(path[path.length - 1], normalize(sub(path[path.length - 1], path[path.length - 2])), Math.hypot(...sub(max, min)));
    const solids: ToolSolid[] = corridorSolids({ ...p.corridor, path: [...path.slice(0, -1), end], targetRadiusMm: p.corridor.targetRadiusMm });
    const { mesh, removedMm3 } = await geometry.subtractTools(tumor, solids);
    return { label: `Resect exposed part of ${name}`, changes: [{ meshId: p.meshId, mesh }], metrics: [metric('resected', 'Resected volume', ml(removedMm3), 'mL')] };
  },
});

export interface CarveParams { targets: string[]; label: string; /** ax ay az bx by bz radius kind, eight numbers per piece */ strokes: number[] }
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
/** Drill and aspirator. While drilling the result comes from the carver; this repeats it. */
export const carveAgain = defineOperation<CarveParams>({
  type: 'carve',
  replayable: true,
  async run(context, p) {
    const tools = unpackTools(p.strokes);
    const changes: MeshChange[] = [];
    let total = 0;
    for (const meshId of p.targets) {
      try {
        const { mesh, removedMm3 } = await session().geometry.subtractTools(await context.mesh(meshId), tools);
        changes.push({ meshId, mesh });
        total += removedMm3;
      } catch (error) {
        if (!isNothing(error)) throw error;
      }
    }
    return { label: p.label, changes, metrics: [metric('removed', 'Volume removed', ml(total), 'mL')] };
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
