/** The line of an incision or bone cut before it is made: placed from a preset or drawn, then adjusted. */
import * as THREE from 'three';
import { create } from 'zustand';
import { toast } from '@/components/ui';
import type { Operation, StageObject, Vec3 } from '@/lib/api/types';
import { chartFor, type Point2 } from '@/lib/surgery/chart';
import { flatten } from '@/lib/surgery/cutter';
import { cruciateArms, incisionPreset, openingOutline, place2 } from '@/lib/surgery/presets';
import { add, along, centroid, cross, dist, dot, invertAffine, normalize, norm, pathLength, resample, scale, spline, sub, transformDirection, transformPoint } from '@/lib/vec';
import { bvhOf } from '../engine/mesh-prep';
import { session } from '../session';
import { surfaceOf } from '../tools/surface-path';
import { raycast } from '../engine/scene-renderer';
import { mainScene, redrawOverlays } from '../views/panes';
import { tissueOf, type Tissue } from './anatomy';
import { findMesh } from './case';
import { sayLocked } from './edit';
import { finalId } from './ids';
import { runOperation } from './operations';
import { onFinalIds, currentStage, isSimulated, planData, stageObjectOf } from './plan';
import { craniotomy, cutMuscle, detachMuscle, incise, objectsOf, openDura, reflection, type IncisionParams } from './surgery';
import { options, type ToolOptions } from './tool-options';
import { setView } from './view';

export type OutlineTool = 'incision' | 'muscle' | 'craniotomy' | 'dura';
export interface OutlineDraft {
  tool: OutlineTool;
  meshId: string;
  /** Set for shapes from a preset; they follow the settings */
  placed: { center: Vec3; normal: Vec3 } | null;
  controls: Vec3[];
  closing: Vec3[] | null;
  closed: boolean;
  /** Derived: the line on the surface, its normals and the burr holes */
  line: Vec3[];
  normals: Vec3[];
  burrHoles: { center: Vec3; normal: Vec3 }[];
  /** Muscle: the side that is detached */
  free: Vec3;
  /** Straight dural opening: ends of the cross-cuts, two at the start and two at the end of the line */
  arms?: { point: Vec3; normal: Vec3 }[];
}
export const useOutline = create<{ draft: OutlineDraft | null }>(() => ({ draft: null }));
onFinalIds((map) => useOutline.setState((s) => ({ draft: s.draft && { ...s.draft, meshId: map.get(s.draft.meshId) ?? s.draft.meshId } })));
export const outlineDraft = (): OutlineDraft | null => useOutline.getState().draft;
export const setDraft = (draft: OutlineDraft | null): void => {
  useOutline.setState({ draft });
  redrawOverlays();
};

export const LAYER_OF: Record<OutlineTool, Tissue> = { incision: 'skin', muscle: 'muscle', craniotomy: 'bone', dura: 'dura' };
const OUTSIDE: Tissue[] = ['skin', 'muscle', 'bone', 'dura', 'brain', 'edema'];
/** The layer a tool is for, locked structures included. In the spine the dural sac stands for the dura. */
function layerOf(tool: OutlineTool): StageObject[] {
  const found = objectsOf([LAYER_OF[tool]]).filter((o) => !o.flap && findMesh(o.mesh_id)?.structure !== 'bone_flap');
  return tool === 'dura' && !found.length ? objectsOf(['canal']) : found;
}
/** Structures the tool can act on */
export const layerObjects = (tool: OutlineTool): StageObject[] => layerOf(tool).filter((o) => !o.locked);
/** Structures the tool leaves as they are, because this step has them locked */
export const lockedLayers = (tool: OutlineTool): StageObject[] => layerOf(tool).filter((o) => o.locked);
/** Layers above the one the tool acts on that no step has opened yet. */
export function layersAbove(tissue: Tissue): string[] {
  const at = OUTSIDE.indexOf(tissue);
  return OUTSIDE.slice(0, at < 0 ? OUTSIDE.length : at).flatMap((above) => {
    const objects = objectsOf([above]);
    return objects.some(isSimulated) ? [] : objects.map((o) => o.mesh_id);
  });
}

export interface Cover { meshId: string; name: string; /** Of the outline, 0 to 1 */ share: number; /** No step has opened it yet */ closed: boolean }
/** Shown layers and flaps that lie over the outline, looking at it straight from outside. */
export function coveredBy({ tool, line, normals, burrHoles }: OutlineDraft): Cover[] {
  const above = OUTSIDE.slice(0, OUTSIDE.indexOf(LAYER_OF[tool]));
  const items = mainScene()?.items().filter((item) => above.includes(tissueOf(findMesh(item.id)?.structure ?? ''))) ?? [];
  const points = line.length ? line.map((center, i) => ({ center, normal: normals[i] })) : burrHoles;
  const step = Math.max(1, Math.floor(points.length / 60));
  const samples = points.filter((p, i) => i % step === 0 && p.normal);
  const closed = new Set(layersAbove(LAYER_OF[tool]));
  return items
    .map((item) => ({
      meshId: item.id, name: findMesh(item.id)?.name ?? 'Structure', closed: closed.has(item.id),
      share: samples.filter(({ center, normal }) => raycast([item], along(center, normal, 0.5), normal).some((hit) => hit.distance < 80)).length / Math.max(1, samples.length),
    }))
    .filter((cover) => cover.share > 0.02)
    .sort((a, b) => b.share - a.share);
}

// ------------------------------------------------------------- the surface

const ray = new THREE.Ray();
/** Finds points of the outer surface by looking from outside towards a point below it. */
export function outerSurface(meshId: string, center: Vec3, normal: Vec3) {
  const object = stageObjectOf(meshId);
  const surface = object && session().meshes.peek(object.version_id);
  if (!object || !surface) return null;
  const toLocal = invertAffine(object.transform);
  const bvh = bvhOf(surface.data, surface.gpu.prepared);
  const middle = transformPoint(object.transform, surface.gpu.sphere.center);
  const radius = Math.min(130, Math.max(25, dot(sub(center, middle), normal)));
  const apex = along(center, normal, -radius);
  const cast = (direction: Vec3, expected: number): { point: Vec3; normal: Vec3 } | null => {
    ray.origin.set(...transformPoint(toLocal, along(apex, direction, expected + 90)));
    ray.direction.set(...normalize(transformDirection(toLocal, scale(direction, -1))));
    let best: { point: Vec3; normal: Vec3 } | null = null;
    let closest = Infinity;
    for (const hit of bvh.raycast(ray, THREE.FrontSide)) {
      const point = transformPoint(object.transform, hit.point.toArray() as Vec3);
      const n = normalize(transformDirection(object.transform, hit.face!.normal.toArray() as Vec3));
      // Beyond the apex the ray meets the inside of the opposite wall, which does not count.
      const height = dot(sub(point, apex), direction);
      if (height < 1 || dot(n, direction) < 0.05 || Math.abs(height - expected) >= closest) continue;
      closest = Math.abs(height - expected);
      best = { point, normal: n };
    }
    return best;
  };
  return { apex, radius, cast, project: (p: Vec3) => cast(normalize(sub(p, apex)), dist(p, apex)) };
}

/** Lays a flat shape (x to the front, y to the top) on the surface around a point. */
function lay(meshId: string, center: Vec3, normal: Vec3, points: Point2[], fromAbove = false): Vec3[] {
  const surface = outerSurface(meshId, center, normal);
  if (!surface) return [];
  const tangent = (v: Vec3) => sub(v, scale(normal, dot(v, normal)));
  let up = tangent([0, 0, 1]);
  let front: Vec3;
  if (fromAbove || norm(up) < 0.3) {
    front = normalize(tangent([0, 1, 0]));
    up = cross(normal, front);
  } else {
    up = normalize(up);
    // Seen from behind there is no "front"; x then runs to the patient's right.
    front = norm(tangent([0, 1, 0])) < 0.35 ? cross(up, normal) : cross(up, normal)[1] > 0 ? cross(up, normal) : scale(cross(up, normal), -1);
  }
  return points.flatMap(([x, y]) => {
    const l = Math.hypot(x, y);
    const angle = l / surface.radius;
    const direction = l < 1e-6 ? normal : add(scale(normal, Math.cos(angle)), scale(add(scale(front, x / l), scale(up, y / l)), Math.sin(angle)));
    const hit = surface.cast(direction, surface.radius);
    return hit ? [hit.point] : [];
  });
}

// ------------------------------------------------------------------ drafts

/** Points of a closed preset that can be dragged */
const HANDLES = 16;
function shapeFor(tool: OutlineTool): { points: Point2[]; closing?: Point2[]; closed: boolean; fromAbove?: boolean } | null {
  if (tool === 'incision') {
    const { preset, sizeMm, rotationDeg, mirrored } = options().incision;
    const found = incisionPreset(preset);
    if (!found) return null;
    const place = (points: Point2[]) => place2(points, { scale: sizeMm / found.sizeMm, rotationDeg, mirrored });
    return { points: place(found.points), closing: found.closing && place(found.closing), closed: false, fromAbove: found.fromAbove };
  }
  if (tool === 'craniotomy') {
    const { shape, widthMm, heightMm, rotationDeg } = options().craniotomy;
    return shape === 'free' || shape === 'burr' ? null : { points: place2(openingOutline(shape, widthMm, heightMm, HANDLES), { rotationDeg }), closed: true };
  }
  if (tool === 'dura') {
    const { shape, sizeMm, rotationDeg } = options().dura;
    if (shape === 'free') return null;
    if (shape === 'straight') return { points: place2([[0, sizeMm / 2], [0, -sizeMm / 2]], { rotationDeg }), closed: false };
    if (shape === 'cruciate') return { points: place2([[0, 0], ...cruciateArms(sizeMm)], { rotationDeg }), closed: false };
    if (shape === 'circle') return { points: place2(openingOutline('circle', sizeMm, sizeMm, HANDLES), { rotationDeg }), closed: true };
    const horseshoe = Array.from({ length: 13 }, (_, i): Point2 => { const a = ((-40 + (260 * i) / 12) * Math.PI) / 180; return [(Math.cos(a) * sizeMm) / 2, (Math.sin(a) * sizeMm) / 2]; });
    return { points: place2(horseshoe, { rotationDeg }), closed: false };
  }
  return null;
}
export const usesPreset = (tool: OutlineTool): boolean => tool !== 'muscle' && shapeFor(tool) !== null;
/** Whether the line is only the base of a flap, which its two ends give. */
export const isBase = (tool: OutlineTool): boolean => tool === 'muscle' && options().muscle.action === 'detach';
export const isStraight = (draft: Pick<OutlineDraft, 'tool'>): boolean => draft.tool === 'dura' && options().dura.shape === 'straight';
export const isCruciate = (draft: Pick<OutlineDraft, 'tool' | 'placed'>): boolean => draft.tool === 'dura' && !!draft.placed && options().dura.shape === 'cruciate';

export function placeShape(tool: OutlineTool, meshId: string, center: Vec3, normal: Vec3): void {
  const shape = shapeFor(tool);
  if (!shape) return;
  const place = (factor: number) => lay(meshId, center, normal, shape.points.map(([x, y]) => [x * factor, y * factor]), shape.fromAbove);
  let controls = place(1);
  const draft = (): OutlineDraft => derive({ tool, meshId, placed: { center, normal }, controls, closing: shape.closing ? lay(meshId, center, normal, shape.closing, shape.fromAbove) : null, closed: shape.closed, line: [], normals: [], burrHoles: [], free: [0, 0, 1] });
  // A cross needs all its arms.
  if (controls.length < (tool === 'dura' && options().dura.shape === 'cruciate' ? shape.points.length : Math.min(3, shape.points.length))) {
    // What was placed before is not what the settings say. Only its place is kept: the shape is back as soon as it fits.
    controls = [];
    setDraft({ ...draft(), closing: null });
    return void toast.info('The shape does not fit there', { description: 'Click closer to the middle of the structure, or make it smaller.' });
  }
  // Laying out assumes a round surface. The length of a straight cut is exact also along a tube.
  if (tool === 'dura' && options().dura.shape === 'straight') {
    for (let factor = 1, i = 0; i < 4; i++) {
      factor *= options().dura.sizeMm / pathLength(draft().line);
      const next = place(factor);
      if (next.length < controls.length) break;
      controls = next;
    }
  }
  setDraft(draft());
}
/** After a setting has changed. */
export function refreshOutline(): void {
  const draft = outlineDraft();
  if (!draft) return;
  if (draft.placed && usesPreset(draft.tool)) placeShape(draft.tool, draft.meshId, draft.placed.center, draft.placed.normal);
  else setDraft(derive(draft));
}
export function drawOutline(tool: OutlineTool, meshId: string, controls: Vec3[], closed: boolean): void {
  setDraft(derive({ tool, meshId, placed: null, controls, closing: null, closed, line: [], normals: [], burrHoles: [], free: [0, 0, 1] }));
}
export function moveControl(index: number, point: Vec3): void {
  const draft = outlineDraft();
  // A shape whose corners were moved by hand no longer follows the settings.
  if (draft) setDraft(derive({ ...draft, placed: isCruciate(draft) ? draft.placed : null, controls: draft.controls.with(index, point) }));
}

/** Middle and rough normal of a draft, for projecting onto the surface. */
function pose(draft: OutlineDraft): { center: Vec3; normal: Vec3 } {
  if (draft.placed) return draft.placed;
  const center = centroid(draft.controls);
  const object = stageObjectOf(draft.meshId)!;
  const middle = transformPoint(object.transform, session().meshes.peek(object.version_id)?.gpu.sphere.center ?? center);
  const outward = normalize(sub(center, middle));
  return { center: outerSurface(draft.meshId, center, outward)?.project(center)?.point ?? center, normal: outward };
}
const smoothed = (normals: Vec3[], closed: boolean, reach: number): Vec3[] =>
  normals.map((_, i) => {
    let sum: Vec3 = [0, 0, 0];
    for (let k = -reach; k <= reach; k++) {
      const j = closed ? (i + k + normals.length * 4) % normals.length : Math.min(normals.length - 1, Math.max(0, i + k));
      sum = add(sum, normals[j]);
    }
    return normalize(sum);
  });

/** As near as this to the edge of the muscle a line is meant to cut through it. The pointer finds no muscle beyond the edge. */
const EDGE_MM = 6;
/** A muscle is a sheet beside the middle of its shape: its surface tells which way is out, and not the way from there. */
function onMuscle(meshId: string, points: Vec3[], closed: boolean): Pick<OutlineDraft, 'line' | 'normals'> {
  const surface = surfaceOf(meshId)!;
  const hits = points.map(surface.closest);
  const line = hits.map((h) => h.point);
  const normals = smoothed(hits.map((h) => h.normal), closed, 4);
  const bvh = bvhOf(surface.data);
  const isMuscle = (at: Vec3, normal: Vec3): boolean => {
    ray.origin.set(...transformPoint(surface.toLocal, along(at, normal, 10)));
    ray.direction.set(...normalize(transformDirection(surface.toLocal, scale(normal, -1))));
    return bvh.raycast(ray, THREE.DoubleSide).some((hit) => dist(transformPoint(surface.toWorld, hit.point.toArray() as Vec3), at) < 30);
  };
  const beyond = (end: number, before: number): Vec3[] => {
    const normal = normals[end];
    const back = sub(line[end], line[before]);
    const ahead = normalize(sub(back, scale(normal, dot(back, normal))));
    for (let mm = 0.5; mm <= EDGE_MM; mm += 0.5) if (!isMuscle(along(line[end], ahead, mm), normal)) return [along(line[end], ahead, mm + 1)];
    return [];
  };
  if (closed || line.length < 2) return { line, normals };
  const last = line.length - 1;
  const [first, after] = [beyond(0, Math.min(3, last)), beyond(last, Math.max(0, last - 3))];
  return { line: [...first, ...line, ...after], normals: [...first.map(() => normals[0]), ...normals, ...after.map(() => normals[last])] };
}

/** The points along each arm of a cross, from its middle on */
const armsOf = ([middle, ...ends]: Vec3[]): Vec3[][] => ends.map((end) => resample([middle, end], 3).slice(1));
/** Length of an outline on the surface. That of a cross holds its arms one after the other: the way back to the middle is no part of it. */
export function lengthOf(draft: OutlineDraft): number {
  const { line, closed, controls } = draft;
  if (!isCruciate(draft)) return pathLength(closed ? [...line, line[0]] : line);
  let from = 1;
  return armsOf(controls).reduce((sum, { length }) => sum + pathLength([line[0], ...line.slice(from, (from += length))]), 0);
}
function derive(draft: OutlineDraft): OutlineDraft {
  const { controls, closed, tool, meshId } = draft;
  const single = tool === 'craniotomy' && options().craniotomy.shape === 'burr';
  if (controls.length < 2 && !single) return { ...draft, line: controls, normals: [], burrHoles: [] };
  const { center, normal } = pose(draft);
  const surface = outerSurface(meshId, center, normal);
  if (!surface) return draft;
  const onSurface = (points: Vec3[]) => points.map((p) => surface.project(p) ?? { point: p, normal: normalize(sub(p, surface.apex)) });
  if (single) return { ...draft, line: [], normals: [], burrHoles: onSurface(controls).map((h) => ({ center: h.point, normal: normalize(add(h.normal, normalize(sub(h.point, surface.apex)))) })) };
  if (isCruciate(draft)) {
    const parts = onSurface([controls[0], ...armsOf(controls).flat()]);
    return { ...draft, line: parts.map((p) => p.point), normals: parts.map((p) => p.normal) };
  }
  const curve = isBase(tool) ? controls : spline(controls, closed, 8);
  const points = resample(curve, Math.max(1.5, pathLength(curve) / 240), closed);
  if (tool === 'muscle' && !isBase(tool)) return { ...draft, ...onMuscle(meshId, points, closed), burrHoles: [] };
  const hits = onSurface(points);
  const line = hits.map((h) => h.point);
  // The surface is bumpy at the scale of a voxel; the cut follows its larger shape.
  const normals = smoothed(hits.map((h) => normalize(add(h.normal, normalize(sub(h.point, surface.apex))))), closed, 4);
  const { burrHoles: count } = options().craniotomy;
  if (isStraight(draft)) {
    const half = options().dura.widthMm / 2;
    const across = (i: number, next: number) => scale(normalize(cross(sub(line[next], line[i]), normals[i])), half * Math.sign(next - i));
    const last = line.length - 1;
    const [top, bottom] = [across(0, 1), across(last, last - 1)];
    return { ...draft, line, normals, burrHoles: [], arms: onSurface([sub(line[0], top), add(line[0], top), sub(line[last], bottom), add(line[last], bottom)]) };
  }
  const burrHoles = tool === 'craniotomy' && closed ? Array.from({ length: count }, (_, i) => Math.round((i / count) * line.length) % line.length).map((i) => ({ center: line[i], normal: normals[i] })) : [];
  return { ...draft, line, normals, burrHoles };
}

// ------------------------------------------------------------------- apply

/** Whether an incision is only cut: a shape that is meant to be opened, also after its points were dragged, or any other one by choice. */
export const isOnlyCut = ({ preset, action }: ToolOptions['incision']): boolean => action === 'incise' || !!incisionPreset(preset)?.slit;
/** How far an incision that is only cut is held open. One that is meant to be opened is from the start, until something else is chosen. */
export const heldOpenBy = ({ preset, sizeMm, spreadMm }: ToolOptions['incision']): number => spreadMm ?? (incisionPreset(preset)?.slit ? Math.min(30, Math.round(sizeMm * 0.4)) : 0);

const structures = (): string[] => planData().stages.flatMap((stage) => stage.objects.map((o) => o.mesh_id));
/** Selects the piece of a layer that is new since then, so that its angle can be adjusted right away. */
function selectPiece(meshId: string, before: string[]): void {
  const known = new Set(before.map(finalId));
  const piece = currentStage().objects.findLast((x) => x.visible && !known.has(x.mesh_id) && findMesh(x.mesh_id)?.parent_mesh_id === finalId(meshId) && (x.flap || findMesh(x.mesh_id)?.structure === 'bone_flap'));
  if (piece) setView({ selectedMesh: piece.mesh_id });
}

const doneSoFar = (): Operation[] => planData().stages.slice(0, planData().stages.indexOf(currentStage()) + 1).flatMap((stage) => stage.operations);

export async function applyOutline(): Promise<boolean> {
  const draft = outlineDraft();
  if (!draft || !(draft.line.length || draft.burrHoles.length)) return false;
  const { tool, meshId, line, normals, closed, closing } = draft;
  const target = stageObjectOf(meshId);
  if (target?.locked) return sayLocked(target), false;
  const o = options();
  const before = structures();
  let done = null;
  if (tool === 'incision') {
    const { widthMm, angleDeg, bendRadiusMm, withMuscle } = o.incision;
    const layers = [meshId, ...layerObjects('incision').map((x) => x.mesh_id).filter((id) => id !== meshId), ...(withMuscle ? layerObjects('muscle').map((x) => x.mesh_id) : [])];
    const flap = !isOnlyCut(o.incision);
    done = await runOperation(incise, { line, normals, layers, closed, closing, widthMm, flap, angleDeg, bendMm: bendRadiusMm, spreadMm: flap ? 0 : heldOpenBy(o.incision) }, flap ? 'Cutting the flap' : 'Cutting');
  } else if (tool === 'muscle' && !isBase(tool)) {
    const { widthMm, spreadMm, angleDeg, bendRadiusMm } = o.muscle;
    done = await runOperation(cutMuscle, { line, normals, layers: [meshId], closed, closing: null, widthMm, spreadMm, flap: false, angleDeg, bendMm: bendRadiusMm }, 'Cutting the muscle');
  } else if (tool === 'muscle') {
    const { technique, layerMm, angleDeg, bendRadiusMm } = o.muscle;
    const outward = normalize(normals.reduce(add));
    done = await runOperation(detachMuscle, { meshId, hinge: [line[0], line[line.length - 1]], outward, free: draft.free, technique, layerMm, angleDeg, bendMm: bendRadiusMm }, 'Detaching the muscle');
  } else if (tool === 'craniotomy') {
    const { kerfMm, burrDiameterMm, maxDepthMm, flap, liftMm } = o.craniotomy;
    done = await runOperation(craniotomy, { meshId, line, normals, kerfMm, burrHoles: draft.burrHoles, burrDiameterMm, maxDepthMm, flap, liftMm }, draft.line.length ? 'Cutting the bone flap' : 'Drilling');
  } else {
    const { shape, angleDeg, bendRadiusMm } = o.dura;
    const kind = shape === 'cruciate' || shape === 'straight' ? shape : shape === 'circle' || closed ? 'remove' : 'flap';
    const arms = draft.arms ?? [];
    done = await runOperation(openDura, { meshId, line, normals, kind, arms: kind === 'cruciate' ? draft.controls.slice(1, 5) : arms.map((a) => a.point), armNormals: arms.map((a) => a.normal), angleDeg, bendMm: bendRadiusMm }, 'Opening the dura');
  }
  // An outline that changed nothing stays, to be moved to another place.
  if (!done?.changes?.length) return false;
  setDraft(null);
  selectPiece(meshId, before);
  return true;
}

/** The smallest flap, in mm² */
const LEAST_FLAP = 100;
const turnsLeft = (a: Point2, b: Point2, c: Point2): boolean => (b[0] - a[0]) * (c[1] - a[1]) > (b[1] - a[1]) * (c[0] - a[0]);
/** Whether a line and its base go around one area that is large enough for a flap. A straight line does not, and an S has two. */
function enclosesFlap({ line, normals, closing }: IncisionParams): boolean {
  const loop = flatten(chartFor(line, normals), [...line, ...(closing ?? [])]);
  const area = loop.reduce((sum, [u, v], i) => { const [x, y] = loop[(i + 1) % loop.length]; return sum + u * y - x * v; }, 0) / 2;
  const sides = loop.map((a, i) => [a, loop[(i + 1) % loop.length]] as const);
  const crosses = sides.some(([a, b], i) => sides.slice(i + 2, i ? undefined : -1).some(([c, d]) => turnsLeft(a, b, c) !== turnsLeft(a, b, d) && turnsLeft(c, d, a) !== turnsLeft(c, d, b)));
  return Math.abs(area) >= LEAST_FLAP && !crosses;
}
/**
 * The latest incision up to this step that was only cut open, to turn it into a flap. One that found its line open has cut nothing,
 * and beside one that is held open the skin is no longer where the flap would be cut.
 */
function openIncision(): Operation | null {
  const found = doneSoFar().findLast((op) => op.type === 'incision' && op.changes.length > 0);
  const made = found?.params as unknown as IncisionParams | undefined;
  return found && made && !made.flap && !made.spreadMm && enclosesFlap(made) ? found : null;
}
export const lastIncision = (): IncisionParams | null => (openIncision()?.params as unknown as IncisionParams | undefined) ?? null;
export async function reflectLastIncision(): Promise<void> {
  const incision = openIncision();
  if (!incision) return;
  const { angleDeg, bendRadiusMm } = options().incision;
  const made = reflection(incision, angleDeg, bendRadiusMm);
  // The flap is that of the outermost layer. Without it there is none, and a deeper one that is locked stays behind.
  const [outermost, ...deeper] = made.layers.map(stageObjectOf);
  if (outermost?.locked) return sayLocked(outermost);
  const flap = { ...made, layers: made.layers.filter((_, i) => i === 0 || !deeper[i - 1]?.locked) };
  const before = structures();
  if (await runOperation(incise, flap, 'Reflecting the flap', 'scalp_reflection')) selectPiece(flap.layers[0], before);
}
export const tissueNames: Record<OutlineTool, string> = { incision: 'skin', muscle: 'muscle', craniotomy: 'bone', dura: 'dura' };
