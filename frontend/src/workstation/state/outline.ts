/** The line of an incision or bone cut before it is made: placed from a preset or drawn, then adjusted. */
import * as THREE from 'three';
import { create } from 'zustand';
import { toast } from '@/components/ui';
import type { Operation, StageObject, Vec3 } from '@/lib/api/types';
import { chartFor, WITHIN_SAC_MM, type Point2 } from '@/lib/surgery/chart';
import { flatten } from '@/lib/surgery/cutter';
import { cruciateArms, incisionPreset, openingOutline, place2 } from '@/lib/surgery/presets';
import { add, along, centroid, cross, dist, dot, invertAffine, normalize, norm, pathLength, perpendicular, resample, scale, spline, sub, transformDirection, transformPoint } from '@/lib/vec';
import { bvhOf } from '../engine/mesh-prep';
import { session } from '../session';
import { surfaceOf } from '../tools/surface-path';
import { raycast, type PickHit, type SceneItem } from '../engine/scene-renderer';
import { mainScene, redrawOverlays } from '../views/panes';
import type { ScenePane } from '../views/scene-pane';
import { isLoose, tissueOf, type Tissue } from './anatomy';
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

// ------------------------------------------------ the wall around an opening

/** A surface that lies so much deeper than the wall around it is another part of the structure, such as the opposite side of the head, in mm */
const DEEPER_MM = 20;
/** Where the layers lie on each other, a deeper one can reach through by so much. That is no opening. */
const TOUCHING_MM = 3;
/** The side of an opening is no higher than a layer is thick. What stands upright further down is another wall, such as one of the orbit. */
const SIDE_MM = 10;
/** The wall around an opening is looked for in so many directions, */
const TURNS = 16;
/** and so far from it. That is where the level of the wall is taken from. */
const RINGS = [3, 6, 10, 15, 20, 26, 32, 39, 46, 53, 60];
/** An opening that is larger is still known as one. */
const WIDER_RINGS = [68, 76, 85, 95, 110, 130, 150];
/** Without a wall over more than this angle, a place lies beside the structure and not in an opening. */
const WIDEST_GAP = (150 / 180) * Math.PI;

interface Wall { meshId: string; point: Vec3; normal: Vec3 }
/** `mm`: how far beside the line of sight, in the direction `turn` */
interface WallBeside extends Wall { turn: number; mm: number }
/** A place on a layer. `beside`: how far away the layer is, where it is missing and the place lies at the level of the wall around it */
export interface Place extends Wall { beside: number }

/** In each direction the nearest wall beside a line of sight. What lies much deeper than a wall further out is seen through the opening. */
const wallsBeside = (look: (turn: number, mm: number) => Wall | null, rings: number[], direction?: Vec3, deeperMm = DEEPER_MM): WallBeside[] =>
  Array.from({ length: TURNS }, (_, i) => (i / TURNS) * 2 * Math.PI).flatMap((turn) => {
    let found: WallBeside | null = null;
    for (const mm of rings) {
      const wall = look(turn, mm);
      if (wall && (!found || dot(sub(found.point, wall.point), direction!) > deeperMm)) found = { ...wall, turn, mm };
      if (found && !direction) break;
    }
    return found ? [found] : [];
  });
/** The angles between walls that follow each other around the line of sight, each up to the next one */
const gapsBetween = (walls: WallBeside[]): number[] => walls.map(({ turn }, i) => (i + 1 < walls.length ? walls[i + 1].turn : walls[0].turn + 2 * Math.PI) - turn);
const isAround = (walls: WallBeside[]): boolean => walls.length > TURNS / 2 && Math.max(...gapsBetween(walls)) < WIDEST_GAP;

/** Where a line of sight passes through an opening: at the level of the wall around it. Null where the wall is not on most sides. */
function levelAt(found: WallBeside[], origin: Vec3, direction: Vec3, middle: Vec3, deeperMm: number): Place | null {
  if (!found.length) return null;
  // Through the opening, other parts of the structure can be seen further down.
  const heights = found.map(({ point }) => dist(point, middle));
  const median = heights.toSorted((a, b) => a - b)[heights.length >> 1];
  const walls = found.filter((_, i) => Math.abs(heights[i] - median) < deeperMm);
  if (!isAround(walls)) return null;
  // Mean value coordinates: between walls that are even, the level is even as well, wherever in the opening it is asked for.
  const halves = gapsBetween(walls).map((gap) => Math.tan(gap / 2));
  const weights = walls.map(({ mm }, i) => (halves[i] + halves.at(i - 1)!) / mm);
  const total = weights.reduce((a, b) => a + b);
  // The opening is as round as the wall around it.
  const { apex } = chartFor(walls.map((wall) => wall.point), walls.map((wall) => wall.normal));
  const height = walls.reduce((sum, { point }, i) => sum + dist(point, apex) * weights[i], 0) / total;
  const from = sub(origin, apex);
  const nearest = dot(from, direction);
  const inside = nearest ** 2 - dot(from, from) + height ** 2;
  if (inside < 0) return null;
  const closest = walls.reduce((a, b) => (b.mm < a.mm ? b : a));
  return {
    meshId: closest.meshId, beside: closest.mm, point: along(origin, direction, -nearest - Math.sqrt(inside)),
    normal: normalize(walls.reduce((sum, { normal }, i) => along(sum, normal, weights[i]), [0, 0, 0] as Vec3)),
  };
}

/**
 * The upper edge of the side of an opening: right behind such a place, the layer reaches from its outer surface to its inner one.
 * Null for a steep place of the surface itself. `meet`: what a ray meets first, with the normal that points out of the layer
 */
function edgeOf(meet: (from: Vec3, way: Vec3) => { point: Vec3; normal: Vec3; distance: number } | null | undefined, at: Vec3, normal: Vec3, outward: Vec3): { point: Vec3; normal: Vec3 } | null {
  if (Math.abs(dot(normal, outward)) > 0.5) return null;
  const upwards = normalize(sub(outward, scale(normal, dot(outward, normal))));
  const [above, below] = [1, -1].map((way) => meet(along(at, normal, -0.3), scale(upwards, way)));
  return above && below && above.distance < SIDE_MM && below.distance < SIDE_MM && dot(above.normal, outward) > 0.5 && dot(below.normal, outward) < -0.5 ? above : null;
}

// ------------------------------------------------------ what the pointer is on

const INSIDE: Tissue[] = ['tumor', 'vessel', 'nerve', 'canal', 'fluid', 'function'];
/** Whether a structure lies below the layer of a tool, so that the layer is open where it is seen. Flaps and loose parts can lie anywhere. */
function liesBelow(tool: OutlineTool, { id, opacity }: SceneItem): boolean {
  const structure = findMesh(id)?.structure ?? '';
  const tissue = tissueOf(structure);
  return opacity > 0.004 && !isLoose(structure) && !stageObjectOf(id)?.flap && !layerOf(tool).some((o) => o.mesh_id === id) && (INSIDE.includes(tissue) || OUTSIDE.indexOf(tissue) > OUTSIDE.indexOf(LAYER_OF[tool]));
}
const sphereOf = ({ mesh, matrix }: Pick<SceneItem, 'mesh' | 'matrix'>) => ({ center: transformPoint(matrix, mesh.sphere.center), radius: mesh.sphere.radius });
/** The middle of the head, as the largest of these surfaces tells it */
const middleOf = (surfaces: Pick<SceneItem, 'mesh' | 'matrix'>[]): Vec3 => surfaces.map(sphereOf).reduce((a, b) => (b.radius > a.radius ? b : a)).center;
/** The middle of the dural sac, which is long and bent, where a line of sight passes it */
function middleOfSac({ mesh, matrix }: SceneItem, origin: Vec3, direction: Vec3): Vec3 {
  const toLocal = invertAffine(matrix);
  const [from, way] = [transformPoint(toLocal, origin), normalize(transformDirection(toLocal, direction))];
  const { positions: p } = mesh.data;
  const near: Vec3[] = [];
  for (let i = 0; i < p.length; i += 3) {
    const [x, y, z] = [p[i] - from[0], p[i + 1] - from[1], p[i + 2] - from[2]];
    const ahead = x * way[0] + y * way[1] + z * way[2];
    if (x * x + y * y + z * z - ahead * ahead < 25 ** 2) near.push([p[i], p[i + 1], p[i + 2]]);
  }
  return near.length ? transformPoint(matrix, centroid(near)) : middleOf([{ mesh, matrix }]);
}

/**
 * What the pointer is on, for a tool that places or draws a line: the nearest surface of its layer, on the side of the head that is
 * seen. Through an opening, the line of sight goes on to the opposite wall. There the place lies at the level of the wall around the
 * opening. 'open' where no such wall is near enough, null where the pointer is not on the layer at all.
 *
 * Structures above the layer hide nothing: a line can be placed through them.
 */
export function placeUnder(tool: OutlineTool, pane: ScenePane, x: number, y: number): Place | 'open' | null {
  const items = pane.items();
  const objects = layerObjects(tool);
  const layer = items.filter(({ id }) => objects.some((o) => o.mesh_id === id));
  if (!layer.length) return null;
  const { origin, direction } = pane.projection().rayAt(x, y);
  const [hit, ...behind] = raycast(layer, origin, direction);
  // A clip plane cuts the layer there.
  if (hit && hit.face < 0) return null;

  const tissue = tissueOf(findMesh(layer[0].id)?.structure ?? '');
  const below = items.filter((item) => liesBelow(tool, item));
  const inSac = tissue === 'canal';
  const deeperMm = inSac ? WITHIN_SAC_MM : DEEPER_MM;
  // A muscle has its own middle beside that of the head.
  const middle = inSac ? middleOfSac(layer[0], origin, direction) : middleOf(tissue === 'muscle' ? [...layer, ...surfacesOfHead()] : layer);
  const outwards = ({ point, normal, back }: PickHit): number => dot(normal, normalize(sub(point, middle))) * (back ? -1 : 1);
  const seenBelow = (from: Vec3): PickHit | undefined => raycast(below, from, direction)[0];
  const covers = (front: PickHit | undefined, { distance, normal }: PickHit): boolean =>
    // The floor of a cut in skin that fills the head lies right under the bone.
    !!front && (distance - front.distance) * Math.abs(dot(direction, normal)) > (tissue === 'skin' ? 0 : TOUCHING_MM);

  const front = seenBelow(origin);
  const isOpened = objects.some(isSimulated);
  if (!hit && !front && !isOpened) return null;
  const isCovered = !!hit && covers(front, hit);
  // Falx and tentorium stand in the way of more dura.
  const isPartition = tissue === 'dura' && behind.some(({ back, distance }) => back === hit.back && distance > hit.distance + DEEPER_MM);
  // Beyond the middle its inside is seen, or the side of an opening.
  const isInHead = (): boolean => isInside(layer, along(hit!.point, direction, -SIDE_MM));
  const isOpposite = !!hit && !isPartition && dot(sub(hit.point, middle), direction) > 0 && (outwards(hit) < -0.5 || (outwards(hit) < 0.5 && (isOpened || isInHead())));
  const onLayer = hit && { meshId: hit.id, point: hit.point, normal: hit.normal, beside: 0 };
  // The side of an opening does not tell how the layer lies. Its upper edge does.
  const edge = (): Place | null => {
    const above = hit && !hit.back && edgeOf((from, way) => raycast(layer, from, way)[0], hit.point, hit.normal, normalize(sub(hit.point, middle)));
    return above ? { meshId: hit!.id, point: above.point, normal: above.normal, beside: 0 } : null;
  };
  // Through an opening the inside is seen short of the middle as well, such as the floor of the skull from above. The wall around tells.
  if (onLayer && !isCovered && !isOpposite && (!isOpened || isPartition)) return edge() ?? onLayer;

  const [right, up] = [perpendicular(direction), cross(direction, perpendicular(direction))];
  const look = (turn: number, mm: number): Wall | null => {
    const from = add(origin, add(scale(right, Math.cos(turn) * mm), scale(up, Math.sin(turn) * mm)));
    const [wall] = raycast(layer, from, direction);
    return wall && wall.face >= 0 && !wall.back && outwards(wall) > 0.3 && !covers(seenBelow(from), wall) ? { meshId: wall.id, point: wall.point, normal: wall.normal } : null;
  };
  const level = levelAt(wallsBeside(look, RINGS, direction, deeperMm), origin, direction, middle, deeperMm);
  const deeper = hit && level ? hit.distance - dot(sub(level.point, origin), direction) : 0;
  if (onLayer && !isCovered && !isOpposite) return level && deeper > deeperMm ? level : edge() ?? onLayer;
  if (onLayer && !isCovered) return level ?? (tissue === 'muscle' || (isOpened && outwards(hit) < -0.5) || isInHead() ? 'open' : edge() ?? onLayer);
  if (level) return onLayer && outwards(hit) > 0.3 && Math.abs(deeper * dot(direction, hit.normal)) < TOUCHING_MM ? onLayer : level;
  return onLayer || (front && isOpened) ? 'open' : null;
}
/** Whether a place has walls on most sides, in space, as in the head */
function isInside(walls: SceneItem[], place: Vec3): boolean {
  const count = 48;
  const met = Array.from({ length: count }, (_, i): Vec3 => {
    const [z, turn] = [1 - (2 * i + 1) / count, i * 2.399963];
    return [Math.sqrt(1 - z * z) * Math.cos(turn), Math.sqrt(1 - z * z) * Math.sin(turn), z];
  }).filter((way) => raycast(walls, place, way).length);
  return met.length > 0.6 * count;
}
/** All surfaces of the step that are loaded, where they belong: no flaps and no loose parts */
const surfacesOfHead = (): Pick<SceneItem, 'mesh' | 'matrix'>[] =>
  currentStage().objects.flatMap((o) => {
    const mesh = o.flap || isLoose(findMesh(o.mesh_id)?.structure ?? '') ? undefined : session().meshes.peek(o.version_id)?.gpu;
    return mesh ? [{ mesh, matrix: o.transform }] : [];
  });
/** Says why nothing is placed there. What was placed before stays. */
export function sayOpen(tool: OutlineTool): void {
  const name = tissueNames[tool];
  const isOpened = layerObjects(tool).some(isSimulated);
  toast.info(`There is no ${name} here${isOpened ? ' any more' : ''}`, { description: `Click on the ${name} ${isOpened ? 'beside the opening' : 'where you see it'}.` });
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
  const tissue = tissueOf(findMesh(meshId)?.structure ?? '');
  const deeperMm = tissue === 'canal' ? WITHIN_SAC_MM : DEEPER_MM;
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
  // In skin that fills the head, a cut ends right under the bone.
  const bones = tissue === 'skin' ? objectsOf(['bone'], { hidden: true }).filter((o) => !o.flap && !isLoose(findMesh(o.mesh_id)?.structure ?? '')).flatMap((o) => surfaceOf(o.mesh_id) ?? []) : [];
  const isFloor = (point: Vec3, direction: Vec3): boolean =>
    bones.some(({ data, toLocal }) => {
      ray.origin.set(...transformPoint(toLocal, along(point, direction, 90)));
      ray.direction.set(...normalize(transformDirection(toLocal, scale(direction, -1))));
      return bvhOf(data).raycastFirst(ray, THREE.FrontSide, 0, 90) !== null;
    });
  const meet = (from: Vec3, way: Vec3): { point: Vec3; normal: Vec3; distance: number } | null => {
    ray.origin.set(...transformPoint(toLocal, from));
    ray.direction.set(...normalize(transformDirection(toLocal, way)));
    const hit = bvh.raycastFirst(ray, THREE.DoubleSide);
    if (!hit) return null;
    const point = transformPoint(object.transform, hit.point.toArray() as Vec3);
    return { point, normal: normalize(transformDirection(object.transform, hit.face!.normal.toArray() as Vec3)), distance: dist(point, from) };
  };
  /** The surface at about the height where it is expected. Where the structure is open, there is none, or only the side of the opening or something deeper. */
  const wall = (direction: Vec3, expected: number, mostMm = deeperMm): { point: Vec3; normal: Vec3 } | null => {
    const met = cast(direction, expected);
    if (!met) return null;
    const lower = expected - dot(sub(met.point, apex), direction);
    return lower < mostMm && !(lower > 1 && edgeOf(meet, met.point, met.normal, direction)) && !isFloor(met.point, direction) ? met : null;
  };
  /** What lies in a direction: the surface, or in an opening the level of the wall around it. 'open' where that wall is too far away, null where the structure ends. */
  const find = (direction: Vec3, expected: number): Place | 'open' | null => {
    const met = wall(direction, expected);
    if (met) return { meshId, ...met, beside: 0 };
    const right = perpendicular(direction);
    const up = cross(direction, right);
    const look = (turn: number, mm: number): Wall | null => {
      const way = add(scale(direction, Math.cos(mm / expected)), scale(add(scale(right, Math.cos(turn)), scale(up, Math.sin(turn))), Math.sin(mm / expected)));
      const beside = wall(way, expected);
      return beside && dot(beside.normal, way) > 0.3 ? { meshId, ...beside } : null;
    };
    const level = levelAt(wallsBeside(look, RINGS, scale(direction, -1), deeperMm), along(apex, direction, expected + 90), scale(direction, -1), apex, deeperMm);
    if (level) return level;
    if (isSimulated(object) && isAround(wallsBeside(look, [...RINGS, ...WIDER_RINGS]))) return 'open';
    // The head is not round: far from the middle of a large shape, its surface can lie much deeper.
    const other = wall(direction, expected, Infinity);
    return other && { meshId, ...other, beside: 0 };
  };
  return { apex, radius, cast, wall, find, project: (p: Vec3) => cast(normalize(sub(p, apex)), dist(p, apex)) };
}

/** Lays a flat shape (x to the front, y to the top) on the surface around a point. Over an opening it stays at the level of the wall around it. */
function lay(meshId: string, center: Vec3, normal: Vec3, points: Point2[], fromAbove = false, closed = false): Place[] | null {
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
  const places = points.map(([x, y]) => {
    const l = Math.hypot(x, y);
    const angle = l / surface.radius;
    const direction = l < 1e-6 ? normal : add(scale(normal, Math.cos(angle)), scale(add(scale(front, x / l), scale(up, y / l)), Math.sin(angle)));
    return surface.find(direction, surface.radius);
  });
  // An open line that runs past the end of the structure ends there.
  const isOn = (place: Place | 'open' | null): boolean => !!place && place !== 'open';
  const within = closed ? places : places.slice(places.findIndex(isOn), places.findLastIndex(isOn) + 1);
  return within.includes('open') ? null : within.flatMap((place) => (place as Place | null) ?? []);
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
  const place = (factor: number) => lay(meshId, center, normal, shape.points.map(([x, y]) => [x * factor, y * factor]), shape.fromAbove, shape.closed);
  const found = place(1);
  const places = found ?? [];
  let controls = places.map((p) => p.point);
  const draft = (): OutlineDraft => derive({ tool, meshId, placed: { center, normal }, controls, closing: shape.closing ? (lay(meshId, center, normal, shape.closing, shape.fromAbove) ?? []).map((p) => p.point) : null, closed: shape.closed, line: [], normals: [], burrHoles: [], free: [0, 0, 1] });
  // A cross needs all its arms, and its flaps hang between their ends.
  const isCross = tool === 'dura' && options().dura.shape === 'cruciate';
  if (controls.length < (isCross ? shape.points.length : Math.min(3, shape.points.length)) || (isCross && places.slice(1).some((p) => p.beside))) {
    // What was placed before is not what the settings say. Only its place is kept: the shape is back as soon as it fits.
    controls = [];
    setDraft({ ...draft(), closing: null });
    if (!found) return sayOpen(tool);
    return void toast.info('The shape does not fit there', { description: 'Click closer to the middle of the structure, or make it smaller.' });
  }
  // Laying out assumes a round surface. The length of a straight cut is exact also along a tube.
  if (tool === 'dura' && options().dura.shape === 'straight') {
    for (let factor = 1, i = 0; i < 4; i++) {
      factor *= options().dura.sizeMm / pathLength(draft().line);
      const next = (place(factor) ?? []).map((p) => p.point);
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
function onMuscle(meshId: string, points: Vec3[], closed: boolean, controls: Vec3[]): Pick<OutlineDraft, 'line' | 'normals'> {
  const surface = surfaceOf(meshId)!;
  const bvh = bvhOf(surface.data);
  const isMuscle = (at: Vec3, normal: Vec3): boolean => {
    ray.origin.set(...transformPoint(surface.toLocal, along(at, normal, 10)));
    ray.direction.set(...normalize(transformDirection(surface.toLocal, scale(normal, -1))));
    return bvh.raycast(ray, THREE.DoubleSide).some((hit) => dist(transformPoint(surface.toWorld, hit.point.toArray() as Vec3), at) < 30);
  };
  // Over an opening, the nearest muscle is the side of the cut. There the line goes on at the level of its points, and the nearest one on the muscle tells the way out.
  const known = controls.map((p) => ({ p, ...surface.closest(p) })).filter(({ p, point }) => dist(p, point) < 0.5);
  const hits = points.map((p) => {
    const hit = surface.closest(p);
    if (!known.length) return hit;
    const { normal } = known.reduce((a, b) => (dist(b.p, p) < dist(a.p, p) ? b : a));
    return isMuscle(p, normal) ? hit : { point: p, normal };
  });
  const line = hits.map((h) => h.point);
  const normals = smoothed(hits.map((h) => h.normal), closed, 4);
  const beyond = (end: number, before: number): Vec3[] => {
    const normal = normals[end];
    if (!isMuscle(line[end], normal)) return [];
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
/** A value along a line that is known at some of its places only */
function between(values: (number | null)[], at: number, closed: boolean): number {
  const [before, after] = [-1, 1].map((step) => {
    for (let n = 0; n < values.length; n++) {
      const value = values[closed ? (at + n * step + values.length) % values.length : at + n * step];
      if (value != null) return { n, value };
    }
    return null;
  });
  if (!before || !after) return (before ?? after)!.value;
  return before.n ? (before.value * after.n + after.value * before.n) / (before.n + after.n) : before.value;
}
function derive(draft: OutlineDraft): OutlineDraft {
  const { controls, closed, tool, meshId } = draft;
  const single = tool === 'craniotomy' && options().craniotomy.shape === 'burr';
  if (controls.length < 2 && !single) return { ...draft, line: controls, normals: [], burrHoles: [] };
  const { center, normal } = pose(draft);
  const surface = outerSurface(meshId, center, normal);
  if (!surface) return draft;
  const onSurface = (points: Vec3[]) => points.map((p) => {
    const [direction, height] = [normalize(sub(p, surface.apex)), dist(p, surface.apex)];
    const met = surface.wall(direction, height) ?? (surface.wall(direction, height, Infinity) && surface.find(direction, height));
    // Over an opening the line goes on at the level of its points.
    return !met || met === 'open' || ('beside' in met && met.beside) ? { point: p, normal: direction, isOpen: true } : { point: met.point, normal: met.normal, isOpen: false };
  });
  if (single) return { ...draft, line: [], normals: [], burrHoles: onSurface(controls).map((h) => ({ center: h.point, normal: normalize(add(h.normal, normalize(sub(h.point, surface.apex)))) })) };
  if (isCruciate(draft)) {
    const parts = onSurface([controls[0], ...armsOf(controls).flat()]);
    return { ...draft, line: parts.map((p) => p.point), normals: parts.map((p) => p.normal) };
  }
  const curve = isBase(tool) ? controls : spline(controls, closed, 8);
  const points = resample(curve, Math.max(1.5, pathLength(curve) / 240), closed);
  if (tool === 'muscle' && !isBase(tool)) return { ...draft, ...onMuscle(meshId, points, closed, controls), burrHoles: [] };
  const hits = onSurface(points);
  // The curve between two points is a chord of the round head. Over an opening it keeps the height of its points, and of the surface beside it.
  const heights: (number | null)[] = hits.map((h) => (h.isOpen ? null : dist(h.point, surface.apex)));
  for (const control of hits.some((h) => h.isOpen) ? controls : []) heights[points.reduce((best, p, i) => (dist(p, control) < dist(points[best], control) ? i : best), 0)] ??= dist(control, surface.apex);
  const line = hits.map((h, i) => (h.isOpen ? along(surface.apex, h.normal, between(heights, i, closed)) : h.point));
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
  // Over an opening there is nothing to drill.
  const burrHoles = tool === 'craniotomy' && closed ? Array.from({ length: count }, (_, i) => Math.round((i / count) * line.length) % line.length).filter((i) => !hits[i].isOpen).map((i) => ({ center: line[i], normal: normals[i] })) : [];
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
