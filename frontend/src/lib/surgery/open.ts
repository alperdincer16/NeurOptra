/** Opening a tissue layer along lines drawn on it: incisions, flaps, bone flaps and burr holes. */
import { componentVolumes } from '@/lib/geometry/audit';
import { GeometryError } from '@/lib/geometry/contract';
import { bodyInside, cutOut, insideOf } from '@/lib/geometry/cut-out';
import { fromManifold, keepsWalls, volumeOf, withManifold, type Body, type Manifold, type ManifoldScope } from '@/lib/geometry/manifold';
import type { MeshData, Vec3 } from '@/lib/geometry/mesh';
import { measureParts } from '@/lib/geometry/outward';
import { mergeMeshes, subsetMesh } from '@/lib/geometry/parts';
import { add, along, centroid, cross, dist, dot, lerp, norm, normalize, pathLength, perpendicular, scale, sub } from '@/lib/vec';
import { areaBelow, chartFor, fromChart, isThere, measureLayer, openingArea, sampleLayer, solidIntervals, toChart, type Covered, type LayerMap, type Point2, type Side } from './chart';
import { flatten, getsThrough, layerCutter, region, track, UNDER_MM } from './cutter';
import { foldFor, type FlapFold } from './flap';
import { spreadWound } from './spread';

export interface Slit {
  points: Vec3[];
  closed: boolean;
  widthMm: number;
  /** Left out when an earlier cut has opened the layer all along this line, or along most of it: then only what is still closed is cut */
  unlessOpen?: 'mostly' | 'throughout';
}
export interface LayerCut {
  /** Points on the surface with outward normals; they define which layer is meant and how it curves */
  points: Vec3[];
  normals: Vec3[];
  slits: Slit[];
  /** Closed loops that come free. With a hinge the piece stays attached between the last point of `line` and its first one, by way of `closing` */
  panels: { line: Vec3[]; closing?: Vec3[]; hinged: boolean }[];
  burrHoles: { center: Vec3; normal: Vec3; radiusMm: number }[];
  /** Gaps inside the layer (air cells, diploe) that the cut passes through */
  gapMm: number;
  maxDepthMm: number;
  thicknessMm?: number;
  /** Only a wall this thick is tissue; the mesh itself is filled, like the dural sac of a segmentation */
  wallMm?: number;
  stepMm?: number;
  floor?: MeshData;
  /** The points lie on another layer above this one, such as a line on the skin for the muscle below it */
  lineAbove?: boolean;
  /** Loose bits smaller than this are taken away with the cut */
  crumbMm3?: number;
  /** The edges of the slits that are made are drawn apart to this distance, in the middle of each */
  heldOpenMm?: number;
}
export interface LayerOpening {
  rest: MeshData;
  pieces: { mesh: MeshData; volumeMm3: number; fold: Hinge | null }[];
  /** Removed by the blade, drill and burr holes, loose bits included */
  lostMm3: number;
  crumbs: number;
  /**
   * Of the opening, on the outer and on the inner surface of the layer. The opening is everything the cut takes out of
   * the layer: the pieces that come free or fold away, the path of the blade or saw at its full width, and the burr holes.
   * Where the layer was open before, nothing is taken out.
   */
  areaMm2: number;
  innerAreaMm2: number;
  /** Of the inner surface under the opening, what stays closed: the layer is thicker there than the cut may be deep, and the cut ends inside it */
  closedMm2: number;
  /** Of the outer surface inside the outlines of the pieces alone: up to the middle of the blade, without burr holes */
  panelAreaMm2: number;
  /** Inside these outlines, where the layer was open and other parts of the structure lie below it: they stay as they are */
  deeperMm2: number;
  /** Longest extent of the opening and the one across it, along the surface */
  lengthMm: number;
  widthMm: number;
  /** Mean thickness of the layer in the opening */
  thicknessMm: number;
  /** The mesh was filled and has been given a wall of the requested thickness */
  hollowed: boolean;
  /** How many of the slits were made: all but those along which the layer was open and that were to be left out then */
  slits: number;
  /** Length along these where the layer was still closed: where an earlier cut has opened it, nothing is cut */
  cutMm: number;
  /** How far apart the edges are where they were drawn apart, square to the line in its middle */
  openMm?: number;
}
/** What is needed to fold a flap; the angle and bend are chosen later. */
export interface Hinge { hinge: [Vec3, Vec3]; outward: Vec3; towards: Vec3; minBendMm: number }

export async function openLayer(mesh: MeshData, cut: LayerCut, name = 'This structure'): Promise<LayerOpening> {
  return withManifold((scope) => {
    const { keep, wasm, apply } = scope;
    const filled = scope.body(mesh, name);
    // A wall opened before has far less volume for its surface than a filled body.
    const hollowed = !!cut.wallMm && filled.inside.volume() / filled.inside.surfaceArea() > cut.wallMm * 1.5;
    const hollow = hollowed && scope.space(inwards(mesh, cut.wallMm!), name);
    const [target] = hollow ? apply([filled], (solid) => [solid.subtract(hollow)]) : [filled];
    // Walls that parts have inside of each other are no end of the layer
    const surface = hollowed ? fromManifold(target.walls) : scope.surface(mesh, name);
    const chart = chartFor(cut.points, cut.normals);
    const layer = measureLayer(surface, chart, cut.points, {
      ...cut, beside: cut.burrHoles.flatMap((hole) => rimOf(hole)), base: cut.panels.flatMap((panel) => panel.closing ?? []),
    });
    if (layer.coverage < 0.05) throw new GeometryError('empty_result', `The line does not lie on ${name}.`);

    const slits = cut.slits.flatMap((slit) => (!isOpenAlong(layer, slit) ? [slit] : slit.unlessOpen === 'mostly' ? closedParts(layer, slit) : []));
    const cutMm = slits.reduce((sum, slit) => sum + closedMm(layer, slit), 0);
    const tracks = slits.map((slit) => track(scope, flatten(chart, slit.points), slit.closed, slit.widthMm));
    const blades: Manifold[] = tracks.map((path) => layerCutter(scope, layer, path));
    const bits = cut.burrHoles.map((hole) => bitFor(surface, hole, cut));
    for (const { center, normal, radiusMm, endMm } of bits) blades.push(scope.tool({ kind: 'frustum', a: along(center, normal, 5), b: along(center, normal, -endMm), radiusA: radiusMm, radiusB: radiusMm }));
    const blade = blades.length > 1 ? keep(wasm.Manifold.union(blades)) : blades[0];
    const [lost, left] = blades.length ? apply([target], (solid) => solid.split(blade)) : [null, target];
    let rest = left;
    let lostMm3 = lost ? volumeOf(insideOf(scope, lost.inside, target.inside, blade)) : 0;
    if (blades.length && lostMm3 < 1e-3) {
      // A blade that runs in a cut made before finds nothing to remove, and the pieces along it come free all the same.
      // The layer is then right beside its path; where it is not, the blade has not reached it.
      const beside = cut.panels.length ? slits.map((slit) => layerCutter(scope, layer, track(scope, flatten(chart, slit.points), slit.closed, slit.widthMm * 2))) : [];
      if (!beside.some((wide) => volumeOf(cutOut(scope, target.inside, wide)) > 1e-3)) throw new GeometryError('empty_result', `The cut does not reach ${name}.`);
    }

    const regions = cut.panels.map((panel) => region(scope, flatten(chart, [...panel.line, ...(panel.closing ?? [])])));
    const pieces: LayerOpening['pieces'] = [];
    let crumbs = 0;
    for (const [i, panel] of cut.panels.entries()) {
      const cutter = layerCutter(scope, layer, regions[i]);
      const [within, others] = apply([rest], (solid) => solid.split(cutter));
      const piece = bodyInside(scope, within, rest, cutter);
      const mm3 = volumeOf(piece.inside);
      // Where the same outline was cut out before, no more than splinters are left inside it.
      if (mm3 < (cut.crumbMm3 ?? 20)) throw new GeometryError('empty_result', `The outline does not reach ${name}.`);
      const tidy = tidied(piece, Math.max(cut.crumbMm3 ?? 20, mm3 * 0.01));
      crumbs += tidy.count;
      lostMm3 += tidy.mm3;
      pieces.push({ mesh: tidy.mesh, volumeMm3: mm3 - tidy.mm3, fold: panel.hinged ? hingeOf(layer, panel.line, panel.closing ?? []) : null });
      rest = others;
    }
    if (rest.inside.isEmpty()) throw new GeometryError('empty_result', `Nothing would be left of ${name}.`);
    // Splinters at the edge of the opening; parts elsewhere are left alone.
    const tidy = tidied(rest, cut.crumbMm3 ?? 20, boxOf(layer));
    lostMm3 += tidy.mm3;
    crumbs += tidy.count;

    // A bit keeps its width through the layer; the walls of the other cuts run towards the apex, as the chart does.
    const opened = (on: Side): Covered[] => [
      ...[...regions, ...tracks].map((shape): Covered => (on === 'outer' ? { shape } : { shape, reaches: (u, v) => getsThrough(layer, u, v) })),
      ...bits.map((bit) => openedByBit(layer, bit, on)),
    ];
    const areas = regions.length || tracks.length ? areasOf(layer, opened) : holesAreas(surface, cut, bits);
    const held = (cut.heldOpenMm ? slits : []).reduce<{ mesh: MeshData; openMm?: number }>((before, slit) => {
      const { mesh: spread, openMm } = spreadWound(before.mesh, chart, slit, cut.heldOpenMm!, cut.floor);
      return { mesh: spread, openMm: Math.min(openMm, before.openMm ?? Infinity) };
    }, { mesh: tidy.mesh });
    return {
      rest: held.mesh, openMm: held.openMm, pieces, lostMm3, crumbs, hollowed, slits: slits.length, cutMm, ...areas, panelAreaMm2: openingArea(layer, regions.map((shape) => ({ shape }))),
      deeperMm2: areaBelow(layer, regions.map((shape) => ({ shape }))),
      ...extent(opened('outer').flatMap(({ shape }) => shape.flat())), thicknessMm: meanThickness(layer, regions.length ? regions : tracks, Math.max(cut.maxDepthMm, THICKNESS_TO_MM)),
    };
  });
}

/**
 * Whether an earlier cut has opened the layer along a line as far as `unlessOpen` asks: it is missing on
 * the line where it lies beside it. Where it does not lie beside the line either, the line runs past it.
 */
function isOpenAlong(layer: LayerMap, { points, widthMm, unlessOpen }: Slit): boolean {
  if (!unlessOpen) return false;
  const line = flatten(layer.chart, points);
  const aside = widthMm / 2 + 1;
  let near = 0;
  let open = 0;
  for (const [i, [u, v]] of line.entries()) {
    const [a, b] = [line[Math.max(0, i - 1)], line[Math.min(line.length - 1, i + 1)]];
    const l = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
    const [x, y] = [(-(b[1] - a[1]) / l) * aside, ((b[0] - a[0]) / l) * aside];
    if (!layer.has('outer', u + x, v + y) && !layer.has('outer', u - x, v - y)) continue;
    near++;
    if (!layer.has('outer', u, v)) open++;
  }
  return unlessOpen === 'mostly' ? open > near / 2 : near > 0 && open === near;
}

/** Shorter than this along a line, an open stretch is another cut that crosses it, and a closed one the uneven end of an earlier cut */
const STRETCH_MM = 5;
/** For each point of a line whether the layer is still closed there. */
function closedAlong(layer: LayerMap, points: Vec3[]): boolean[] {
  const closed = flatten(layer.chart, points).map(([u, v]) => layer.has('outer', u, v));
  for (const state of [false, true]) {
    for (let from = 0; from < closed.length; from++) {
      if (closed[from] !== state || (from && closed[from - 1] === state)) continue;
      let to = from;
      while (to + 1 < closed.length && closed[to + 1] === state) to++;
      const whole = from === 0 && to === closed.length - 1;
      if (!whole && pathLength(points.slice(Math.max(0, from - 1), to + 2)) < STRETCH_MM) closed.fill(!state, from, to + 1);
    }
  }
  return closed;
}
const around = ({ points, closed }: Slit): Vec3[] => (closed ? [...points, points[0]] : points);
function closedMm(layer: LayerMap, slit: Slit): number {
  const points = around(slit);
  const closed = closedAlong(layer, points);
  return points.slice(1).reduce((sum, p, i) => sum + (dist(points[i], p) * (Number(closed[i]) + Number(closed[i + 1]))) / 2, 0);
}
/** What is still closed of a slit, each part as far as into the opening beside it. */
function closedParts(layer: LayerMap, slit: Slit): Slit[] {
  const points = around(slit);
  const closed = closedAlong(layer, points);
  return points.flatMap((_, from) => {
    if (!closed[from] || (from && closed[from - 1])) return [];
    const end = closed.indexOf(false, from);
    return [{ ...slit, points: points.slice(Math.max(0, from - 1), end < 0 ? undefined : end + 1), closed: false }];
  });
}

type Hole = LayerCut['burrHoles'][number];
/** The bit of a burr hole. It ends this far below the middle of the hole */
interface Bit extends Hole { endMm: number }
/** Points around the bit of a burr hole, as high as the middle of the hole. */
function rimOf(hole: Hole): Vec3[] {
  const axis = normalize(hole.normal);
  const a = perpendicular(axis);
  const b = cross(axis, a);
  return Array.from({ length: 64 }, (_, i) => {
    const angle = (i / 64) * Math.PI * 2;
    return add(hole.center, add(scale(a, Math.cos(angle) * hole.radiusMm), scale(b, Math.sin(angle) * hole.radiusMm)));
  });
}
/** Where the bit of a burr hole passes the outer or the inner surface of the layer, on the chart. */
function bitOutline(layer: LayerMap, hole: Hole, on: Side): Point2[] {
  const axis = normalize(hole.normal);
  let rim = rimOf(hole);
  // Along the bit each point goes to the surface, which lies elsewhere on the chart than the point it is looked up for.
  for (let round = 0; round < 4; round++) {
    rim = rim.map((p) => {
      const { u, v } = toChart(layer.chart, p);
      return along(p, axis, dot(sub(fromChart(layer.chart, u, v, sampleLayer(layer, layer[on], u, v)), p), axis));
    });
  }
  return flatten(layer.chart, rim);
}
/** What a bit opens of the outer or the inner surface of the layer: of the inner one only where the layer ends above the end of the bit. */
function openedByBit(layer: LayerMap, bit: Bit, on: Side): Covered {
  const shape = [bitOutline(layer, bit, on)];
  const axis = normalize(bit.normal);
  return on === 'outer' ? { shape } : { shape, reaches: (u, v) => dot(sub(fromChart(layer.chart, u, v, sampleLayer(layer, layer.end, u, v)), bit.center), axis) >= -bit.endMm };
}
type Areas = Pick<LayerOpening, 'areaMm2' | 'innerAreaMm2' | 'closedMm2'>;
/** What cuts open of the layer where the others before them have not opened it. */
function areasOf(layer: LayerMap, cuts: (on: Side) => Covered[], before: (on: Side) => Covered[] = () => []): Areas {
  const anyDepth = (list: Covered[]): Covered[] => list.map(({ shape }) => ({ shape }));
  const innerAreaMm2 = openingArea(layer, cuts('inner'), 'inner', { before: before('inner') });
  const underMm2 = openingArea(layer, anyDepth(cuts('inner')), 'inner', { before: anyDepth(before('inner')) });
  return { areaMm2: openingArea(layer, cuts('outer'), 'outer', { before: before('outer') }), innerAreaMm2, closedMm2: Math.max(0, underMm2 - innerAreaMm2) };
}
/** One point does not tell how the surface curves. From a point this close below it, other bone further down is not taken for the layer. */
const HOLE_APEX_MM = 60;
/**
 * What burr holes without an outline open of the outer and of the inner surface. They can lie on
 * opposite sides of the head, which no chart shows together, so each has its own. Where holes
 * overlap, the surface counts once.
 */
function holesAreas(mesh: MeshData, cut: LayerCut, bits: Bit[]): Areas {
  const sum: Areas = { areaMm2: 0, innerAreaMm2: 0, closedMm2: 0 };
  for (const [i, bit] of bits.entries()) {
    const layer = measureLayer(mesh, chartFor([bit.center], [bit.normal], HOLE_APEX_MM), [bit.center], { ...cut, stepMm: 1, beside: rimOf(bit) });
    const others = bits.slice(0, i).filter((other) => dist(other.center, bit.center) < other.radiusMm + bit.radiusMm);
    const areas = areasOf(layer, (on) => [openedByBit(layer, bit, on)], (on) => others.map((other) => openedByBit(layer, other, on)));
    for (const key of ['areaMm2', 'innerAreaMm2', 'closedMm2'] as const) sum[key] += areas[key];
  }
  return sum;
}

/**
 * The surface moved inwards by a small distance, with corners kept sharp. Pieces that are too thin
 * to have a hollow inside turn inside out on the way and are left out.
 */
function inwards(mesh: MeshData, mm: number): MeshData {
  const { positions: p, indices: t } = mesh;
  const sum = new Float64Array(p.length);
  const areas = new Float64Array(p.length / 3);
  for (let i = 0; i < t.length; i += 3) {
    const [a, b, c] = [0, 1, 2].map((k): Vec3 => { const v = t[i + k] * 3; return [p[v], p[v + 1], p[v + 2]]; });
    const n = cross(sub(b, a), sub(c, a));
    const area = norm(n);
    for (let k = 0; k < 3; k++) {
      const v = t[i + k];
      areas[v] += area;
      for (let x = 0; x < 3; x++) sum[v * 3 + x] += n[x];
    }
  }
  const positions = p.slice();
  for (let v = 0; v < areas.length; v++) {
    const length = Math.hypot(sum[v * 3], sum[v * 3 + 1], sum[v * 3 + 2]);
    if (!length) continue;
    // Around a corner the faces look in different directions and the vertex has further to go.
    const far = mm / Math.max(0.5, length / areas[v]) / length;
    for (let x = 0; x < 3; x++) positions[v * 3 + x] -= sum[v * 3 + x] * far;
  }
  const moved = { positions, indices: t };
  const { count, ofTriangle, volume } = measureParts(mesh);
  const hollow = componentVolumes(moved, ofTriangle, count);
  return subsetMesh(moved, Uint8Array.from(ofTriangle, (part) => Number(volume[part] * hollow[part] > 0)), 1);
}

function bitFor(mesh: MeshData, hole: Hole, limits: Pick<LayerCut, 'gapMm' | 'maxDepthMm'>): Bit {
  const above = 12;
  const start = along(hole.center, hole.normal, above);
  const down = scale(hole.normal, -1);
  // Depth of the layer over the whole width of the bit, so that the floor is opened everywhere.
  const u = normalize(cross(hole.normal, Math.abs(hole.normal[2]) < 0.9 ? [0, 0, 1] : [1, 0, 0]));
  const v = cross(hole.normal, u);
  let depth = 0;
  for (let i = 0; i < 9; i++) {
    const a = (i / 8) * Math.PI * 2;
    const offset = i === 8 ? ([0, 0, 0] as Vec3) : add(scale(u, Math.cos(a) * hole.radiusMm * 0.9), scale(v, Math.sin(a) * hole.radiusMm * 0.9));
    const intervals = solidIntervals(mesh, add(start, offset), down, above + limits.maxDepthMm + 20).filter(([from]) => from < above + limits.maxDepthMm);
    if (!intervals.length || intervals[0][0] > above + 8) continue;
    let end = intervals[0][1];
    for (const [from, to] of intervals.slice(1)) if (from - end <= limits.gapMm) end = to;
    depth = Math.max(depth, Math.min(end - above, limits.maxDepthMm));
  }
  if (depth <= 0) throw new GeometryError('empty_result', 'A burr hole does not meet the bone. Move the outline or change the number of holes.');
  return { ...hole, endMm: depth + UNDER_MM };
}

/** Drops tiny separate solids. Cavities (inner shells) count negative and always stay. */
function withoutCrumbs(solid: Manifold, below: number, within?: { min: Vec3; max: Vec3 }): { mesh: MeshData; count: number; mm3: number } {
  const parts = solid.decompose();
  try {
    if (parts.length > 1) {
      const kept: Manifold[] = [];
      let mm3 = 0;
      for (const part of parts) {
        const volume = part.volume();
        const box = within && part.boundingBox();
        const near = !box || [0, 1, 2].every((c) => box.min[c] <= within!.max[c] && box.max[c] >= within!.min[c]);
        if (volume > 0 && volume < below && near) mm3 += volume;
        else kept.push(part);
      }
      if (kept.length && kept.length < parts.length) return { mesh: kept.length === 1 ? fromManifold(kept[0]) : mergeMeshes(kept.map(fromManifold)), count: parts.length - kept.length, mm3 };
    }
    return { mesh: fromManifold(solid), count: 0, mm3: 0 };
  } finally {
    parts.forEach((part) => part.delete());
  }
}

/** The same for what operations have left of a structure. The space inside tells what is a tiny solid. */
function tidied({ walls, inside, outsideMm3 }: Body, below: number, within?: { min: Vec3; max: Vec3 }): ReturnType<typeof withoutCrumbs> {
  const tidy = withoutCrumbs(inside, below, within);
  if (walls === inside) return tidy;
  const { mesh } = withoutCrumbs(walls, below, within);
  return keepsWalls(mesh, volumeOf(inside) - tidy.mm3, outsideMm3, volumeOf(inside) - volumeOf(walls)) ? { ...tidy, mesh } : tidy;
}

function boxOf(layer: LayerMap): { min: Vec3; max: Vec3 } {
  const min: Vec3 = [Infinity, Infinity, Infinity];
  const max: Vec3 = [-Infinity, -Infinity, -Infinity];
  for (let j = 0; j < layer.nv; j += 2)
    for (let i = 0; i < layer.nu; i += 2)
      for (const field of [layer.outer, layer.inner]) {
        const p = fromChart(layer.chart, layer.u0 + i * layer.step, layer.v0 + j * layer.step, field[i + j * layer.nu]);
        for (let c = 0; c < 3; c++) {
          min[c] = Math.min(min[c], p[c]);
          max[c] = Math.max(max[c], p[c]);
        }
      }
  return { min, max };
}

/** The base of a flap as a straight line at the mean height of the tissue along it. */
function hingeOf(layer: LayerMap, line: Vec3[], closing: Vec3[]): Hinge {
  const { chart } = layer;
  const flat = flatten(chart, closing.length >= 2 ? [closing[closing.length - 1], closing[0]] : [line[0], line[line.length - 1]]);
  const path: Vec3[] = [];
  for (let i = 0; i <= 24; i++) {
    const [u, v] = [flat[0][0] + ((flat[1][0] - flat[0][0]) * i) / 24, flat[0][1] + ((flat[1][1] - flat[0][1]) * i) / 24];
    path.push(fromChart(chart, u, v, sampleLayer(layer, layer.outer, u, v)));
  }
  const [a, b] = [path[0], path[24]];
  const direction = normalize(sub(b, a));
  const middle = lerp(a, b, 0.5);
  const radial = sub(path[12], chart.apex);
  const outward = normalize(sub(radial, scale(direction, dot(radial, direction))));
  const heights = path.map((p) => dot(sub(p, middle), outward));
  const thickness = path.reduce((sum, p) => { const { u, v } = toChart(chart, p); return sum + sampleLayer(layer, layer.outer, u, v) - sampleLayer(layer, layer.inner, u, v); }, 0) / path.length;
  // The line runs in the middle of the tissue: bending shortens the outside as much as it stretches the inside.
  const level = heights.reduce((x, y) => x + y, 0) / heights.length - Math.min(thickness, 12) / 2;
  return {
    hinge: [along(a, outward, level), along(b, outward, level)], outward, towards: centroid(line),
    // The bend must clear the highest part of the base.
    minBendMm: (Math.max(...heights) - level) * 1.2 + 1,
  };
}

function extent(points: Point2[]): { lengthMm: number; widthMm: number } {
  let best = { lengthMm: 0, widthMm: 0 };
  for (let i = 0; i < 90; i++) {
    const a = (i / 90) * Math.PI;
    const [c, s] = [Math.cos(a), Math.sin(a)];
    let [x0, x1, y0, y1] = [Infinity, -Infinity, Infinity, -Infinity];
    for (const [x, y] of points) {
      const p = x * c + y * s;
      const q = y * c - x * s;
      x0 = Math.min(x0, p); x1 = Math.max(x1, p); y0 = Math.min(y0, q); y1 = Math.max(y1, q);
    }
    if (x1 - x0 > best.lengthMm) best = { lengthMm: x1 - x0, widthMm: y1 - y0 };
  }
  return best;
}
/** How deep the thickness of a layer is measured at least, also when the cut may not be as deep. */
const THICKNESS_TO_MM = 25;
/** A layer that is missing where it is no thicker than this has thinned out by itself. Around an opening that was cut it is as thick as before. */
const THIN_MM = 0.5;
/**
 * Of the layer itself, down to where it ends or to `deepest`: a cut that ends inside it does not make it thinner. Where an
 * earlier cut has opened it, it has no thickness, and the map only holds that of the neighborhood.
 */
function meanThickness(layer: LayerMap, regions: Point2[][][], deepest: number): number {
  const ends = layer.end.map((end, at) => Math.max(end, layer.outer[at] - deepest));
  const points = regions.flat(2) as Point2[];
  const [cu, cv] = [points.reduce((s, p) => s + p[0], 0) / points.length, points.reduce((s, p) => s + p[1], 0) / points.length];
  const places = (shares: number[]) => points.flatMap(([u, v]) => shares.map((t): Point2 => [cu + (u - cu) * t, cv + (v - cv) * t]));
  const thickness = ([u, v]: Point2): number => sampleLayer(layer, layer.outer, u, v) - sampleLayer(layer, ends, u, v);
  const counts = (at: Point2): boolean => thickness(at) < THIN_MM || (isThere(layer, 'outer', ...at) && isThere(layer, 'inner', ...at));
  const inside = places([0.3, 0.6, 0.9]);
  const counted = [inside.filter(counts), places([1]).filter(counts), inside].find((list) => list.length) ?? [];
  return counted.reduce((sum, at) => sum + thickness(at), 0) / (counted.length || 1);
}

// ----------------------------------------------------- flaps with a drawn base

export interface AcrossCut {
  /** Base of the flap, on the surface */
  hinge: [Vec3, Vec3];
  /** Outward surface normal at the base */
  outward: Vec3;
  /** Points to the side that is detached */
  free: Vec3;
  /** Only the superficial layer of this thickness is taken; the rest stays in place */
  layerMm?: number;
  /**
   * Lines along which the structure was cut before. What they have separated from the base, such as a cuff, stays in place.
   * A line on the skin lies above the structure: `normals` lead down along the wall of the cut. Older plans do not have them
   */
  cuts?: { line: Vec3[]; normals?: Vec3[]; widthMm: number }[];
}
/** As deep as an incision goes below its line at most */
const CUT_MM = 30;
/** What an earlier cut has separated is a cuff from this volume on, however narrow. Less is a crumb. */
const CUFF_MM3 = 10;

/** Detaches everything on one side of a line drawn across a structure, e.g. the temporalis above its base. `apart`: earlier cuts have separated a part that stays */
export async function detachAbove(mesh: MeshData, cut: AcrossCut, name = 'This structure'): Promise<{ rest: MeshData; flap: MeshData; volumeMm3: number; apart: boolean; fold: Hinge }> {
  return withManifold((scope) => {
    const { keep } = scope;
    const direction = normalize(sub(cut.hinge[1], cut.hinge[0]));
    let normal = normalize(cross(direction, cut.outward));
    if (dot(normal, cut.free) < 0) normal = scale(normal, -1);
    // Without the walls that a cavity has outside: in the pieces, they could not be told from parts that are inside out
    const target = scope.space(mesh, name);
    const [above, below] = target.splitByPlane(normal, dot(normal, cut.hinge[0])).map(keep);
    if (above.isEmpty()) throw new GeometryError('empty_result', `Nothing of ${name} lies on that side of the line.`);
    const beside = ({ line, normals, widthMm }: NonNullable<AcrossCut['cuts']>[number], q: Vec3): boolean =>
      line.some((a, i) => {
        const [d, n] = [sub(q, a), normals?.[i]];
        return norm(n ? sub(d, scale(n, Math.min(0, Math.max(-CUT_MM, dot(d, n))))) : d) < widthMm / 2 + 2;
      });
    const separated = (points: Vec3[]): boolean =>
      // A part that reaches the base hangs on it, on whichever side of a cut it lies.
      points.every((q) => dot(normal, sub(q, cut.hinge[0])) > 0.5) && !!cut.cuts?.some((earlier) => points.some((q) => beside(earlier, q)));
    const { near: front, others: elsewhere, apart } = nearBase(scope, above, lerp(cut.hinge[0], cut.hinge[1], 0.5), separated);
    const back = elsewhere ? keep(below.add(elsewhere)) : below;
    let flap = front;
    let rest = back;
    if (cut.layerMm) {
      const surface = fromManifold(front);
      const samples = outwardSamples(surface, cut.outward);
      if (samples.points.length < 8) throw new GeometryError('invalid_input', 'The outer surface could not be told from the inner one. Draw the line on the outer side.');
      const chart = chartFor(samples.points, samples.normals);
      const layer = measureLayer(surface, chart, samples.points, { gapMm: 0.5, maxDepthMm: 60, thicknessMm: cut.layerMm, stepMm: 1.5 });
      const [u1, v1] = [layer.u0 + (layer.nu - 1) * layer.step, layer.v0 + (layer.nv - 1) * layer.step];
      const cutter = layerCutter(scope, layer, [[[layer.u0, layer.v0], [u1, layer.v0], [u1, v1], [layer.u0, v1]]], { overMm: 8, exact: true });
      const [upper, lower] = front.split(cutter).map(keep);
      if (upper.isEmpty()) throw new GeometryError('empty_result', 'No layer of that thickness could be separated.');
      flap = upper;
      rest = keep(back.add(lower));
    }
    if (rest.isEmpty()) throw new GeometryError('empty_result', `The line would detach ${name} completely. Move it further up.`);
    const { mesh: result, mm3 } = withoutCrumbs(flap, flap.volume() * 0.01);
    return {
      rest: fromManifold(rest), flap: result, volumeMm3: volumeOf(flap) - mm3, apart,
      fold: { hinge: cut.hinge, outward: normalize(sub(cut.outward, scale(direction, dot(cut.outward, direction)))), towards: along(lerp(cut.hinge[0], cut.hinge[1], 0.5), normal, 30), minBendMm: 3 },
    };
  });
}
/**
 * The piece at the base with everything around it, and the rest. The plane of the cut has no end:
 * of a structure present on both sides of the head it also reaches the other side, which must stay.
 * So must what an earlier cut has separated.
 */
function nearBase(scope: ManifoldScope, solid: Manifold, base: Vec3, separated: (points: Vec3[]) => boolean): { near: Manifold; others: Manifold | null; apart: boolean } {
  const parts = solid.decompose().map(scope.keep);
  if (parts.length < 2) return { near: solid, others: null, apart: false };
  const boxes = parts.map((part) => part.boundingBox());
  const away = boxes.map(({ min, max }) => Math.hypot(...[0, 1, 2].map((c) => Math.max(0, min[c] - base[c], base[c] - max[c]))));
  const enough = solid.volume() * 0.01;
  const main = parts.map((_, i) => i).filter((i) => parts[i].volume() > enough).sort((i, j) => away[i] - away[j] || parts[j].volume() - parts[i].volume())[0] ?? 0;
  const margin = 5;
  const points = parts.map((part): Vec3[] => {
    const { positions: p } = fromManifold(part);
    return Array.from({ length: p.length / 3 }, (_, i) => [p[i * 3], p[i * 3 + 1], p[i * 3 + 2]]);
  });
  const solids = parts.map((_, i) => i).filter((i) => parts[i].volume() > 0);
  const apart = new Set(solids.filter((i) => i !== main && separated(points[i])));
  // A cavity goes with the part around it: the one whose surface is nearest.
  const around = (i: number): number => solids.map((k) => [k, Math.min(...points[k].map((q) => dist(q, points[i][0])))]).sort((a, b) => a[1] - b[1])[0][0];
  const close = parts.map((part, i) => [0, 1, 2].every((c) => boxes[i].min[c] - margin <= boxes[main].max[c] && boxes[i].max[c] + margin >= boxes[main].min[c]) && !(apart.size && apart.has(part.volume() > 0 ? i : around(i))));
  const others = parts.filter((_, i) => !close[i]);
  if (!others.length) return { near: solid, others: null, apart: false };
  // Cavities are parts of their own, turned inside out. Meshes can simply be put together again; a union would fill them.
  const join = (list: Manifold[]) => scope.space(mergeMeshes(list.map(fromManifold)));
  return { near: join(parts.filter((_, i) => close[i])), others: join(others), apart: [...apart].some((i) => parts[i].volume() > CUFF_MM3) };
}
function outwardSamples({ positions: p, indices: t }: MeshData, outward: Vec3): { points: Vec3[]; normals: Vec3[] } {
  const points: Vec3[] = [];
  const normals: Vec3[] = [];
  const step = Math.max(1, Math.floor(t.length / 3 / 1500));
  for (let f = 0; f < t.length / 3; f += step) {
    const [a, b, c] = [0, 1, 2].map((k): Vec3 => { const i = t[f * 3 + k] * 3; return [p[i], p[i + 1], p[i + 2]]; });
    const n = cross(sub(b, a), sub(c, a));
    const l = norm(n);
    if (l < 1e-9 || dot(n, outward) / l < 0.35) continue;
    points.push(centroid([a, b, c]));
    normals.push(scale(n, 1 / l));
  }
  return { points, normals };
}

export const foldOf = (hinge: Hinge, angleDeg: number, bendMm: number): FlapFold => foldFor(hinge.hinge, hinge.outward, hinge.towards, angleDeg, Math.max(bendMm, hinge.minBendMm));
