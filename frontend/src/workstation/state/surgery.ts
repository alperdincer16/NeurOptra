/**
 * Surgical steps as operations on the surfaces of a step. Every one cuts real geometry; its
 * parameters are kept, so that it can be repeated on changed anatomy.
 */
import * as THREE from 'three';
import type { MeasurementUnit, Operation, OperationMetric, StageKind, StageObject, Vec3 } from '@/lib/api/types';
import { formatMeasure } from '@/lib/format';
import { checkSolidity } from '@/lib/geometry/audit';
import type { GeometryClient } from '@/lib/geometry/client';
import { GeometryError, type ToolSolid } from '@/lib/geometry/contract';
import { boundsOf, type MeshData } from '@/lib/geometry/mesh';
import { CallStopped } from '@/lib/geometry/rpc';
import { corridorSolids, distinctPoints, reachSolids, slitSolids, type Corridor } from '@/lib/surgery/corridor';
import { foldOf, type AcrossCut, type Hinge, type LayerCut, type LayerOpening } from '@/lib/surgery/open';
import { add, along, cross, dot, frameMatrix, IDENTITY, isIdentity, multiply, norm, normalize, pathLength, perpendicular, rotationAbout, scale, sub, translation } from '@/lib/vec';
import { bvhOf } from '../engine/mesh-prep';
import { session } from '../session';
import { tissueOf, type Tissue } from './anatomy';
import { findMesh, useCase } from './case';
import { surfaceRemoved } from './drill-reference';
import { finalId } from './ids';
import { currentStage } from './plan';
import { contextFor, defineOperation, type MeshChange, type MeshCreation, type OperationContext, type OperationResult } from './operations';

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
  /** An incision that is only cut: how far its edges are held apart in the middle. 0 or left out: no further than the blade has cut */
  spreadMm?: number;
  /**
   * An incision before this operation has cut the line open: the flap is freed along it and nothing is cut again. Where the line is
   * closed, because the plan does not hold that incision any more, this operation cuts it, and is stored as one that does.
   */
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
    const metrics: OperationMetric[] = [];
    let cutHere = false;
    let hinge: Hinge | null = null;
    const heldOpenMm = !p.flap && p.spreadMm && p.spreadMm > p.widthMm ? p.spreadMm : 0;
    for (const meshId of p.layers) {
      const name = context.name(meshId);
      // Steps can change places: a line that an operation before this one has opened all along is not cut again.
      const cut: LayerCut = {
        points: p.line, normals: p.normals, slits: [{ points: p.line, closed: p.closed, widthMm: p.widthMm, unlessOpen: p.cutBefore ? 'mostly' : 'throughout' }],
        panels: p.flap ? [{ line: p.line, closing: p.closing ?? undefined, hinged: !p.closed }] : [], burrHoles: [], gapMm: 2, maxDepthMm: 30, floor: await floorFor(context, meshId),
        // The line is drawn on the first layer.
        lineAbove: meshId !== p.layers[0], heldOpenMm,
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
      if (!p.flap && !opening.slits) {
        notes.push(`${name} is open along this line already and stays as it is.`);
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
        // The length belongs to the operation that made the cut: an incision that is made longer adds only what was still closed.
        cutHere = opening.slits > 0;
        if (cutHere) metrics.push(metric('incision_length', 'Incision length', opening.cutMm, 'mm'));
        if (opening.openMm !== undefined && opening.openMm < heldOpenMm * 0.9) {
          metrics.push(metric('open_width', 'Held open square to the line', opening.openMm, 'mm'));
          notes.push(`Square to its line the wound is ${Math.round(opening.openMm)} mm wide and not ${heldOpenMm} mm: the line runs at an angle to the way its edges are drawn apart.`);
        }
        const [inner, closed] = [opening.innerAreaMm2, opening.closedMm2];
        // A filled body has no inner side there: the cut ends at its deepest, and that is no thickness.
        if (closed > (inner + closed) * 0.01) notes.push(`The cut ends ${cut.maxDepthMm} mm deep${inner > 0 ? ' in places' : ''}: neither ${name} nor a skull below it shows where the layer ends. Its thickness is not given.`);
        else metrics.push(metric('layer_thickness', `${name} thickness`, opening.thicknessMm, 'mm'));
        if (p.flap) metrics.push(metric('flap_area', 'Flap area', cm2(opening.panelAreaMm2), 'cm²'));
      }
    }
    if (heldOpenMm && changes.length) notes.push('Held open as geometry only: the tissue beside the wound is pushed together, and its volume falls.');
    return { label: p.flap ? 'Reflect flap' : 'Incision', params: p.cutBefore && cutHere ? { cutBefore: undefined } : {}, changes, created, metrics, notes, uncovers: ['muscle', 'bone'] };
  },
});

/** A line cut into the muscle alone: along its fibers, or above a cuff that is to stay on the bone. */
export const cutMuscle = defineOperation<IncisionParams>({
  type: 'muscle_incision',
  step: 'muscle_dissection',
  replayable: true,
  run: async (context, p) => ({ ...(await incise.run(context, p)), label: 'Muscle incision', uncovers: ['bone'] }),
});

/** Scalp flaps of a step that are turned back where they were cut. One that was moved by hand lies somewhere else. */
export const scalpFlaps = (objects: StageObject[]): StageObject[] => objects.filter((o) => o.flap && isIdentity(o.transform) && tissueOf(findMesh(o.mesh_id)?.structure ?? '') === 'skin');
/** How far above a muscle the scalp can lie */
const SCALP_MM = 30;
/** Share of the outer side of a layer that a surface lies over */
function coveredShare({ positions: p, indices: t }: MeshData, outward: Vec3, cover: MeshData): number {
  const tree = bvhOf(cover);
  const line = new THREE.Ray();
  let [covered, all] = [0, 0];
  for (let f = 0; f < t.length; f += 3 * Math.max(1, Math.floor(t.length / 3 / 4000))) {
    const [a, b, c] = [0, 1, 2].map((k): Vec3 => { const i = t[f + k] * 3; return [p[i], p[i + 1], p[i + 2]]; });
    const normal = cross(sub(b, a), sub(c, a));
    const size = norm(normal);
    if (size < 1e-9 || dot(normal, outward) / size < 0.35) continue;
    all += size;
    line.origin.set(...scale(add(add(a, b), c), 1 / 3));
    line.direction.set(...scale(normal, 1 / size));
    if (tree.raycastFirst(line, THREE.DoubleSide, 0, SCALP_MM)) covered += size;
  }
  return all ? covered / all : 0;
}
/** The scalp flap under which most of a layer lay before. One over a small part of it, or somewhere else, does not take it along. */
async function scalpFlapOver(context: OperationContext, layer: MeshData, outward: Vec3): Promise<StageObject | null> {
  let [found, most]: [StageObject | null, number] = [null, 0.5];
  for (const flap of scalpFlaps(context.objects)) {
    const share = coveredShare(layer, outward, await contextFor([{ ...flap, version_id: flap.flap!.rest_version_id }]).mesh(flap.mesh_id));
    if (share > most) [found, most] = [flap, share];
  }
  return found;
}
/** Lines along which a muscle was cut by the operations before, alone or together with the skin, and as wide as they are held open */
const cutsInto = (meshId: string, before: readonly Operation[]): { line: Vec3[]; normals: Vec3[]; widthMm: number; heldOpen: boolean }[] =>
  before.flatMap(({ type, params, changes }) => {
    if ((type !== 'incision' && type !== 'muscle_incision') || !changes.some((c) => finalId(c.mesh_id) === finalId(meshId))) return [];
    const { line, normals, widthMm, flap, spreadMm = 0 } = params as unknown as IncisionParams;
    const heldOpen = !flap && spreadMm > widthMm;
    return [{ line, normals, widthMm: heldOpen ? spreadMm : widthMm, heldOpen }];
  });

export interface MuscleParams { meshId: string; hinge: [Vec3, Vec3]; outward: Vec3; free: Vec3; technique: 'submuscular' | 'subfascial' | 'interfascial'; layerMm: number; angleDeg: number; bendMm: number; /** Lines that were cut into the muscle before, as the operation found them */ cuts?: AcrossCut['cuts'] }
export const detachMuscle = defineOperation<MuscleParams>({
  type: 'muscle',
  step: 'muscle_dissection',
  replayable: true,
  async run(context, p) {
    const name = context.name(p.meshId);
    const superficial = p.technique !== 'submuscular';
    // Another step can have been deleted or put in between since: the lines are those that the plan holds now.
    const earlier = context.before && cutsInto(p.meshId, context.before);
    const cuts = earlier?.map(({ line, normals, widthMm }) => ({ line, normals, widthMm })) ?? p.cuts;
    const { rest, flap, volumeMm3, apart, fold } = await session().geometry.detachAbove(await context.mesh(p.meshId), { hinge: p.hinge, outward: p.outward, free: p.free, layerMm: superficial ? p.layerMm : undefined, cuts }, name);
    // What is turned back with the scalp lies against its inner side.
    const over = superficial ? await scalpFlapOver(context, flap, p.outward) : null;
    const scalp = over?.flap ?? null;
    const turning = over ? ` It turns with ${context.name(over.mesh_id)}, which lay over most of it.` : scalpFlaps(context.objects).length ? ' No scalp flap lay over most of it, so it turns about the line.' : '';
    const pushed = !!earlier?.some((cut) => cut.heldOpen);
    return {
      label: { submuscular: 'Submuscular dissection', subfascial: 'Subfascial dissection', interfascial: 'Interfascial dissection' }[p.technique],
      params: { cuts, ...(scalp && { angleDeg: scalp.angle_deg, bendMm: scalp.bend_radius_mm }) },
      changes: [{ meshId: p.meshId, mesh: rest, solid: true }],
      created: [{ name: superficial ? `${name}, superficial layer` : `${name} flap`, structure: context.structure(p.meshId), group: 'Flaps', parentMeshId: p.meshId, label: 'Reflected', mesh: flap, ...look(context, p.meshId), fold: scalp ?? foldOf(fold, p.angleDeg, p.bendMm) }],
      uncovers: superficial ? [] : ['bone'],
      metrics: [metric('reflected_volume', pushed ? 'Reflected volume, pushed together beside the open cut' : 'Reflected volume', ml(volumeMm3), 'mL'), ...(scalp ? [] : [metric('muscle_base', 'Width of the base', pathLength(p.hinge), 'mm')])],
      notes: [
        ...(superficial ? [`Fascia is not visible in the images. The layer has a constant thickness of ${p.layerMm} mm and only approximates the ${p.technique} plane.${turning}`] : []),
        ...(pushed ? [`A cut in ${name} is held open. The tissue beside it is pushed together, so the reflected volume is smaller than that of the muscle itself.`] : []),
        ...(cuts?.length && !apart ? [`${name} was cut before, but that left no separate part above this line. Nothing stays on the bone as a cuff.`] : []),
      ],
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
/** What a cut says that ends inside the bone. Below a hundredth of the opening it is the uneven edge of the area that was measured. */
function endsInside(name: string, deepestMm: number, { innerAreaMm2, closedMm2 }: Pick<LayerOpening, 'innerAreaMm2' | 'closedMm2'>): string[] {
  if (closedMm2 <= (innerAreaMm2 + closedMm2) * 0.01) return [];
  const [where, there] = innerAreaMm2 > 0 ? [' in places', ' there'] : ['', ''];
  return [`${name} is thicker than the deepest cut of ${deepestMm} mm${where}. Its inner surface stays closed${there}.`];
}
/** Less than this lies below the uneven edge of an opening */
const DEEPER_MM2 = 100;
/** Through an earlier opening other parts of the structure can lie below the outline, such as the sphenoid wing or a fragment pressed in. */
const staysBelow = (name: string, { deeperMm2 }: Pick<LayerOpening, 'deeperMm2'>): string[] =>
  deeperMm2 < DEEPER_MM2 ? [] : [`Inside the outline, ${name} has other parts that lie deeper. They stay as they are.`];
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
        metric('opening_area', 'Opening, outer surface', cm2(opening.areaMm2), 'cm²'), metric('opening_inner_area', 'Opening, inner surface', cm2(opening.innerAreaMm2), 'cm²'),
        ...(outline ? [
          metric('opening_length', 'Opening length', opening.lengthMm, 'mm'), metric('opening_width', 'Opening width', opening.widthMm, 'mm'), metric('bone_thickness', 'Mean bone thickness', opening.thicknessMm, 'mm'),
        ] : []),
        ...(piece ? [metric('flap_volume', 'Bone flap', ml(piece.volumeMm3), 'mL')] : []),
        metric('bone_lost', 'Bone lost to drill and saw', ml(opening.lostMm3), 'mL'),
      ],
      notes: [...endsInside(name, p.maxDepthMm, opening), ...staysBelow(name, opening), ...(opening.crumbs ? [`${opening.crumbs} loose splinter${opening.crumbs > 1 ? 's' : ''} at the edge removed.`] : [])],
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
      notes: [
        ...(opening.hollowed ? [`The dura itself is not visible in the images. ${name} was given a wall of ${DURA_MM} mm; fluid inside is not shown.`] : []),
        ...staysBelow(name, opening),
      ],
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
    const lost: number[] = [];
    const lose = (meshId: string, mm3: number): void => {
      metrics.push(metric(`removed:${meshId}`, `${context.name(meshId)} removed`, ml(mm3), 'mL'));
      lost.push(mm3);
    };
    // Structures overlap, an automatic brain contains the edema: the total is the tissue that is gone, not the sum of what each structure lost.
    const inTotal = (mm3: number): void => {
      metrics.push(metric('removed', lost.reduce((a, b) => a + b, 0) - mm3 > 1 ? 'Tissue removed in total, overlapping structures counted once' : 'Tissue removed in total', ml(mm3), 'mL'));
    };
    if (p.method === 'corticectomy') {
      const { parts, totalMm3 } = await geometry.removeTools(await Promise.all(p.targets.map((meshId) => context.mesh(meshId))), corridorSolids(p));
      const taken = parts.flatMap((part, i) => {
        if (typeof part === 'string') return [];
        const meshId = p.targets[i];
        changes.push({ meshId, mesh: part.mesh, solid: true });
        return [{ meshId, part: part.removed, mm3: part.removedMm3 }];
      });
      const beside = await besideTumor(context, taken);
      for (const [i, { meshId, mm3 }] of taken.entries()) lose(meshId, beside.changed ? await volumeOf(beside.parts[i]) : mm3);
      if (lost.length > 1) inTotal(beside.changed ? await volumeOf(...beside.parts) : totalMm3);
      notes.push(...beside.notes);
    } else {
      let shift = 0;
      const slit: { meshId: string; mesh: MeshData; mm3: number }[] = [];
      for (const [ids, cut] of [[p.targets, true], [p.follow, false]] as const) {
        for (const meshId of ids) {
          try {
            const mesh = await context.mesh(meshId);
            const result = await geometry.retractTissue(mesh, { ...p, cut });
            changes.push({ meshId, mesh: result.mesh, solid: cut });
            shift = Math.max(shift, result.maxShiftMm);
            if (cut) slit.push({ meshId, mesh, mm3: result.channelMm3 });
          } catch (error) {
            if (!isNothing(error)) throw error;
          }
        }
      }
      const { parts, totalMm3 } = slit.length ? await geometry.removeTools(slit.map(({ mesh }) => mesh), slitSolids({ ...p, cut: true })) : { parts: [], totalMm3: 0 };
      const taken = parts.flatMap((part, i) => (typeof part === 'string' ? [] : [{ meshId: slit[i].meshId, part: part.removed }]));
      const beside = await besideTumor(context, taken);
      for (const { meshId, mm3 } of slit) {
        const i = taken.findIndex((part) => part.meshId === meshId);
        lose(meshId, beside.changed && i >= 0 ? await volumeOf(beside.parts[i]) : mm3);
      }
      if (slit.length > 1) inTotal(beside.changed ? await volumeOf(...beside.parts) : totalMm3);
      notes.push(...beside.notes);
      metrics.push(metric('retraction', 'Largest displacement', shift, 'mm'));
      // On the inner side of a bend, what is pushed away from one part of the path gets into the other.
      if (distinctPoints(p.path).length > 2) {
        const left = (await geometry.removeTools(changes.filter(({ solid }) => solid).map(({ mesh }) => mesh), corridorSolids(p))).totalMm3;
        const roomMm3 = (Math.PI * pathLength(p.path) * (p.entryRadiusMm ** 2 + p.entryRadiusMm * p.targetRadiusMm + p.targetRadiusMm ** 2)) / 3;
        if (left > roomMm3 * 0.02) notes.push(`The corridor is not free where its path bends: ${formatMeasure(ml(left), 'mL')} of tissue still lies in it.`);
      }
      notes.push('The displacement is geometric. It does not predict how real tissue moves, or the pressure on it.');
    }
    if (!changes.length) throw new GeometryError('empty_result', 'The corridor does not pass through any of the chosen structures.');
    return { label: p.method === 'corticectomy' ? 'Corridor' : 'Retraction', changes, metrics, notes };
  },
});

// --------------------------------------------------------------- resection

const REMOVAL_STEPS: Partial<Record<Tissue, StageKind>> = { tumor: 'resection', brain: 'corridor', edema: 'corridor', dura: 'dural_opening', canal: 'dural_opening', muscle: 'muscle_dissection', skin: 'scalp_incision' };
/** The kind of step to which it belongs that something is taken out of a structure. */
export function removalStep(meshId: string): StageKind {
  const tissue = tissueOf(findMesh(meshId)?.structure ?? '');
  if (tissue === 'bone') return useCase.getState().case?.region?.startsWith('spine') ? 'bone_removal' : 'skull_base_drilling';
  return REMOVAL_STEPS[tissue] ?? 'custom';
}

/** Several parts as one solid. Structures can overlap: what they share is gone once. */
async function united(parts: MeshData[], geometry = session().geometry): Promise<{ mesh: MeshData; volumeMm3: number }> {
  let mesh: MeshData = parts[0] ?? { positions: new Float32Array(0), indices: new Uint32Array(0) };
  for (const part of parts.slice(1)) mesh = await geometry.boolean(mesh, part, 'union');
  return { mesh, volumeMm3: (await geometry.measure(mesh)).volumeMm3 ?? 0 };
}

/**
 * Brain and edema that are opened along with what is taken out of `targets`: in the images they
 * fill the same place. Only what is shown, and nothing that is locked.
 */
export const tissueAround = (objects: StageObject[], targets: readonly string[]): string[] =>
  objectsOf(['brain', 'edema'], { objects }).flatMap((o) => (o.locked || targets.includes(o.mesh_id) ? [] : [o.mesh_id]));
/** What of it stays closed, because the step has it locked */
export const lockedAround = (objects: StageObject[], targets: readonly string[]): StageObject[] =>
  objectsOf(['brain', 'edema'], { objects }).filter((o) => o.locked && !targets.includes(o.mesh_id));

/** The resection cavities that a tumor has in the step. */
const cavitiesOf = (context: OperationContext, tumorId: string): StageObject[] =>
  context.objects.filter((o) => {
    const mesh = findMesh(o.mesh_id);
    return mesh?.structure === 'cavity' && !!mesh.parent_mesh_id && finalId(mesh.parent_mesh_id) === finalId(tumorId);
  });
/** An object where it was made, also when it was moved by hand since. */
const whereMade = (context: OperationContext, object: StageObject): Promise<MeshData> =>
  isIdentity(object.transform) ? context.mesh(object.mesh_id) : contextFor([{ ...object, transform: IDENTITY }]).mesh(object.mesh_id);
/**
 * Parts that were taken out of brain and edema, without what lies in a tumor of the step or in a
 * cavity that one has left, shown or hidden. In the images they fill the same place: what is gone
 * there is no brain, and no figure may count it as such. Null where nothing else is left. Parts of
 * other structures stay as they are.
 */
async function besideTumor(context: OperationContext, taken: { meshId: string; part: MeshData }[], geometry = session().geometry): Promise<{ parts: (MeshData | null)[]; changed: boolean; notes: string[] }> {
  const parts: (MeshData | null)[] = taken.map(({ part }) => part);
  const notes: string[] = [];
  const among = taken.flatMap(({ meshId }, i) => (['brain', 'edema'].includes(tissueOf(context.structure(meshId))) ? [i] : []));
  const solids: ToolSolid[] = [];
  for (const object of among.length ? context.objects : []) {
    const cavity = context.structure(object.mesh_id) === 'cavity';
    if (!cavity && tissueOf(context.structure(object.mesh_id)) !== 'tumor') continue;
    const mesh = await (cavity ? whereMade(context, object) : context.mesh(object.mesh_id)).catch(() => null);
    if (mesh && !checkSolidity(mesh).problem) solids.push({ kind: 'mesh', mesh });
    else notes.push(`The surface of ${context.name(object.mesh_id)} is ${mesh ? 'open' : 'not available'}. The figures can count its place as brain or edema.`);
  }
  if (!solids.length) return { parts, changed: false, notes };
  const cut = (await geometry.removeTools(among.map((i) => taken[i].part), solids)).parts;
  cut.forEach((part, k) => {
    if (part !== 'untouched') parts[among[k]] = part === 'nothing-left' ? null : part.mesh;
  });
  const changed = cut.some((part) => part !== 'untouched');
  if (changed) notes.push('What is removed in the place of a tumor or its cavity is not counted as brain or edema.');
  return { parts, changed, notes };
}
/** Volume of several parts together, in mm³ */
const volumeOf = async (...parts: (MeshData | null)[]): Promise<number> => (await united(parts.flatMap((part) => part ?? []))).volumeMm3;
/**
 * What is taken out of a tumor is kept as one structure, the resection cavity: the part joins
 * the cavity the tumor already has in the step, or becomes that cavity. So every way of removing
 * tumor leaves the cavity, and strokes after a pause do not each make a structure of their own.
 * A cavity that is locked or was moved by hand stays as it is.
 */
async function intoCavity(context: OperationContext, tumorId: string, removed: MeshData, geometry: GeometryClient): Promise<{ changes: MeshChange[]; created: MeshCreation[] }> {
  const cavity = cavitiesOf(context, tumorId).findLast((o) => !o.locked && isIdentity(o.transform));
  if (cavity) {
    try {
      return { changes: [{ meshId: cavity.mesh_id, mesh: await geometry.boolean(await context.mesh(cavity.mesh_id), removed, 'union') }], created: [] };
    } catch (error) {
      if (error instanceof CallStopped) throw error;
      // A cavity that cannot take the part in, edited into an open surface or not loadable, stays as it is: the part becomes a cavity of its own.
    }
  }
  return { changes: [], created: [{ name: 'Resection cavity', structure: 'cavity', group: 'Resection', color: '#e8b04a', opacity: 0.28, parentMeshId: tumorId, label: 'Cavity', mesh: removed }] };
}

type Opened = Required<Pick<OperationResult, 'changes' | 'created' | 'removed' | 'notes'>>;
/**
 * What the step gets when soft tissue is taken out of it, all of a structure or a part: the parts
 * join the resection cavity, and the tissue around is opened as far. Otherwise the tissue that is
 * gone would still be there, inside the cavity.
 */
async function takeOut(context: OperationContext, parts: { meshId: string; part: MeshData; /** Whether it is kept as the resection cavity */ cavity: boolean }[], around: string[], geometry = session().geometry): Promise<Opened> {
  const opened: Opened = { changes: [], created: [], removed: [], notes: [] };
  const gone: ToolSolid[] = [];
  for (const { meshId, part, cavity } of parts) {
    if (!cavity) {
      gone.push({ kind: 'mesh', mesh: part });
      continue;
    }
    const { changes, created } = await intoCavity(context, meshId, part, geometry);
    opened.changes.push(...changes);
    opened.created.push(...created);
    // All that was taken out so far, not only the part: what was hidden or locked before has kept what was removed then.
    gone.push({ kind: 'mesh', mesh: (changes[0] ?? created[0]).mesh });
    for (const cavity of around.length ? cavitiesOf(context, meshId) : []) {
      if (changes.some((change) => change.meshId === cavity.mesh_id)) continue;
      const mesh = await whereMade(context, cavity).catch(() => null);
      // Of one that was edited into an open surface it is not known what it encloses.
      if (mesh && !checkSolidity(mesh).problem) gone.push({ kind: 'mesh', mesh });
    }
  }
  for (const meshId of gone.length ? around : []) {
    // Another step before this one may have taken it out by now.
    if (!context.objects.some((o) => o.mesh_id === meshId)) continue;
    const mesh = await context.mesh(meshId);
    try {
      const [rest] = (await geometry.removeTools([mesh], gone)).parts;
      if (rest === 'nothing-left') opened.removed.push(meshId);
      else if (rest !== 'untouched') opened.changes.push({ meshId, mesh: rest.mesh });
    } catch (error) {
      // Tissue that cannot be cut does not keep the tumor from being removed.
      const problem = error instanceof GeometryError && error.code === 'not_solid' ? checkSolidity(mesh, context.name(meshId)).problem : null;
      if (!problem) throw error;
      opened.notes.push(`What was removed is not cut out of ${context.name(meshId)}. ${problem}`);
    }
  }
  return opened;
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
    const { volumeMm3 } = await geometry.measure(tumor);
    // Without a volume there is no figure for what was removed, and no cavity.
    if (volumeMm3 === null) throw new GeometryError('not_solid', checkSolidity(tumor, name).problem ?? `${name} is not a closed surface.`);
    const result = async (label: string, part: MeshData, rest: MeshData | null, metrics: OperationMetric[], notes: string[] = []): Promise<OperationResult> => {
      const opened = await takeOut(context, [{ meshId: p.meshId, part, cavity: true }], p.around);
      return { label, metrics, created: opened.created, notes: [...notes, ...opened.notes], changes: [...(rest ? [{ meshId: p.meshId, mesh: rest }] : []), ...opened.changes], removed: [...(rest ? [] : [p.meshId]), ...opened.removed] };
    };
    if (p.method === 'complete') return result(`Remove ${name}`, tumor, null, [metric('resected', 'Resected volume', ml(volumeMm3), 'mL')]);
    if (p.method === 'debulk') {
      // The rim is that of the tumor as it was, not one around what was already taken out of it.
      const taken: MeshData[] = [];
      const from: string[] = [];
      const notes: string[] = [];
      for (const cavity of cavitiesOf(context, p.meshId)) {
        const mesh = await whereMade(context, cavity).catch(() => null);
        if (mesh && !checkSolidity(mesh).problem) {
          // One that was moved by hand was moved together with the tumor, or alone: the place counts where the two fit together.
          for (const one of isIdentity(cavity.transform) ? [mesh] : [mesh, await context.mesh(cavity.mesh_id)]) {
            taken.push(one);
            from.push(cavity.mesh_id);
          }
        } else notes.push(`The surface of ${context.name(cavity.mesh_id)} is ${mesh ? 'open' : 'not available'}. The rim is left beside it as well.`);
      }
      const { mesh, removedMm3, core, apart } = await geometry.debulk(tumor, p.rimMm, taken);
      // A tumor that was moved since has its hollow somewhere else than the cavity lies.
      const fitting = new Set(from.filter((_, i) => !apart.includes(i)));
      notes.push(...[...new Set(from)].filter((id) => !fitting.has(id)).map((id) => `${name} and ${context.name(id)} do not fit together where they lie now. The rim is left beside the hollow in ${name} as well, so more of it stays.`));
      return result(`Debulk ${name}`, core, mesh, [metric('resected', 'Resected volume', ml(removedMm3), 'mL'), metric('rim', 'Remaining rim', p.rimMm, 'mm')], notes);
    }
    if (!p.corridor) throw new GeometryError('invalid_input', 'Choose a trajectory with a corridor first.');
    // What an instrument reaches straight down the corridor, to the far side of the lesion.
    const { min, max } = boundsOf(tumor);
    const solids: ToolSolid[] = reachSolids(p.corridor, Math.hypot(...sub(max, min)));
    const [part] = (await geometry.removeTools([tumor], solids)).parts;
    if (part === 'untouched') throw new GeometryError('empty_result', 'The tool does not touch this object, so nothing was removed.');
    if (part === 'nothing-left') return result(`Resect exposed part of ${name}`, tumor, null, [metric('resected', 'Resected volume', ml(volumeMm3), 'mL')]);
    return result(`Resect exposed part of ${name}`, part.removed, part.mesh, [metric('resected', 'Resected volume', ml(part.removedMm3), 'mL')]);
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
  /** Brain and edema that were opened along with soft tissue. Operations stored without this open what the step shows. */
  around?: string[];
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
/** What strokes took out of a structure */
export interface Stroked {
  meshId: string;
  /** What is left of it; null when nothing is */
  rest: MeshData | null;
  /** What is gone, a closed solid */
  part: MeshData;
  /** Of bone, its surface as it was before drilling began on it in the step; null when that is not known */
  surface?: MeshData | null;
}
/** The result of strokes of the drill or the aspirator: the same while they are made by hand and when they are repeated. */
export async function strokeResult(context: OperationContext, label: string, stroked: Stroked[], around: string[], geometry = session().geometry): Promise<OperationResult> {
  const beside = await besideTumor(context, stroked, geometry);
  const lost = await united(beside.parts.flatMap((part) => part ?? []), geometry);
  const metrics = [metric('removed', 'Volume removed', ml(lost.volumeMm3), 'mL')];
  if (stroked.length > 1) for (const [i, { meshId }] of stroked.entries()) metrics.push(metric(`removed:${meshId}`, `Of it from ${context.name(meshId)}`, ml((await united(beside.parts.slice(i, i + 1).flatMap((part) => part ?? []), geometry)).volumeMm3), 'mL'));
  const bone = stroked.filter((s) => s.surface !== undefined);
  const surfaces = bone.flatMap((s) => s.surface ?? []);
  if (bone.length && surfaces.length === bone.length) {
    const { mesh } = bone.length === stroked.length ? lost : await united(bone.map((s) => s.part), geometry);
    // Of the surface the bone had before drilling began in the step. The walls of the pits that the drill made itself are not surface that was removed.
    metrics.push(metric('removed_area', 'Bone surface removed, as it was before drilling', cm2(surfaceRemoved(mesh, ...surfaces)), 'cm²'));
  }
  const soft = stroked.filter((s) => s.surface === undefined);
  const opened = await takeOut(context, soft.map(({ meshId, part }) => ({ meshId, part, cavity: tissueOf(context.structure(meshId)) === 'tumor' })), around, geometry);
  return {
    label, metrics, created: opened.created, notes: [...beside.notes, ...opened.notes],
    changes: [...stroked.flatMap(({ meshId, rest }) => (rest ? [{ meshId, mesh: rest }] : [])), ...opened.changes],
    removed: [...stroked.flatMap(({ meshId, rest }) => (rest ? [] : [meshId])), ...opened.removed],
  };
}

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
    const stroked = parts.flatMap((result, i): Stroked[] => {
      if (result === 'untouched') return [];
      const meshId = p.targets[i];
      const [rest, part] = result === 'nothing-left' ? [null, before[i]] : [result.mesh, result.removed];
      if (tissueOf(context.structure(meshId)) !== 'bone') return [{ meshId, rest, part }];
      const earlier = !p.resumed || p.resumed.includes(meshId) ? drilled.get(finalId(meshId)) : undefined;
      const surface = earlier && sameSurface(earlier.left, before[i]) ? earlier.reference : before[i];
      if (rest) drilled.set(finalId(meshId), { reference: surface, left: rest });
      return [{ meshId, rest, part, surface }];
    });
    return strokeResult(context, p.label, stroked, p.around ?? tissueAround(context.objects, p.targets));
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
    const removed: MeshData[] = [];
    const solid: ToolSolid = { kind: 'box', matrix: boxMatrix(p.box) };
    const [right, back, up] = p.box.axes;
    const [w, d, h] = p.box.size;
    const outer = p.side === 'right' ? right : scale(right, -1);
    for (const meshId of p.targets) {
      const mesh = await context.mesh(meshId);
      try {
        if (p.kind !== 'laminoplasty') {
          const { inside, outside } = await geometry.splitBySolid(mesh, await geometry.toolMesh(solid));
          changes.push({ meshId, mesh: outside, solid: true });
          created.push({ name: `${context.name(meshId)}, removed bone`, structure: 'bone_piece', group: 'Flaps', parentMeshId: meshId, label: 'Removed bone', mesh: inside, ...look(context, meshId), hidden: true });
          removed.push(inside);
          continue;
        }
        // A complete cut on the opening side, a hinge on the other: the arch swings open about it.
        const slit: ToolSolid = { kind: 'box', matrix: boxMatrix({ ...p.box, center: along(p.box.center, outer, w / 2), size: [2, d, h] }) };
        const [cut] = (await geometry.removeTools([mesh], [slit])).parts;
        if (typeof cut === 'string') continue;
        const { inside, outside } = await geometry.splitBySolid(cut.mesh, await geometry.toolMesh(solid));
        const pivot = along(along(p.box.center, outer, -w / 2), back, -d / 2 + 2);
        const angle = ((p.side === 'right' ? 1 : -1) * p.openDeg * Math.PI) / 180;
        changes.push({ meshId, mesh: outside, solid: true });
        created.push({ name: `${context.name(meshId)}, posterior arch`, structure: 'bone_piece', group: 'Flaps', parentMeshId: meshId, label: 'Hinged arch', mesh: inside, ...look(context, meshId), transform: rotationAbout(pivot, up, angle) });
        removed.push(cut.removed);
      } catch (error) {
        if (!isNothing(error)) throw error;
      }
    }
    if (!changes.length) throw new GeometryError('empty_result', 'The box does not meet any bone. Move it onto the lamina.');
    const levels = changes.filter((c) => /^(vertebra_|sacrum)/.test(context.structure(c.meshId))).map((c) => context.name(c.meshId));
    return { label: [SPINE_LABELS[p.kind], ...levels].join(', '), changes, created, metrics: [metric('removed', 'Bone removed', ml((await united(removed)).volumeMm3), 'mL'), metric('window_width', 'Width of the opening', w, 'mm'), metric('window_height', 'Height of the opening', h, 'mm')] };
  },
});
