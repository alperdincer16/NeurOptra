import { describe, expect, it } from 'vitest';
import { boundsOf, transformMesh, type MeshData, type Vec3 } from '@/lib/geometry/mesh';
import { enclosedVolume, surfaceArea } from '@/lib/geometry/measure';
import { mergeMeshes } from '@/lib/geometry/parts';
import { box, icosphere, tube } from '@/lib/geometry/testing/shapes';
import { solidProblems } from '@/lib/geometry/testing/inspect';
import { subtractTools } from '@/lib/geometry/cut';
import { add, along, cross, dist, dot, normalize, scale, sub, translation } from '@/lib/vec';
import { chartFor, directionAt, fromChart, solidIntervals, toChart } from './chart';
import { corridorSolids, nearestOnPath, retractTissue } from './corridor';
import { visibleArea, workingAngles } from './exposure';
import { foldFlap, foldFor } from './flap';
import { detachAbove, foldOf, openLayer, type LayerCut } from './open';
import { cruciateArms, openingOutline } from './presets';
import { debulk } from './resect';
import { breachGrade, screwFit } from './screw';
import { sightPrism } from './sight';

const flipped = (m: MeshData): MeshData => ({ positions: m.positions, indices: m.indices.map((_, i, a) => a[i - (i % 3) + [0, 2, 1][i % 3]]) });
const shell = (outer: number, inner: number, n = 40): MeshData => mergeMeshes([icosphere(outer, n), flipped(icosphere(inner, n))]);
/** Points of a flat outline laid on a sphere around `axis`. */
function onSphere(points: [number, number][], radius: number, axis: Vec3): { points: Vec3[]; normals: Vec3[] } {
  const x = normalize(cross([0, 0, 1], axis));
  const y = cross(axis, x);
  const normals = points.map(([u, v]) => {
    const l = Math.hypot(u, v) || 1;
    const lateral = add(scale(x, u / l), scale(y, v / l));
    return normalize(add(scale(axis, Math.cos(l / radius)), scale(lateral, Math.sin(l / radius))));
  });
  return { points: normals.map((n) => scale(n, radius)), normals };
}
const side: Vec3 = normalize([1, 0.2, 0.4]);
const capArea = (radius: number, angle: number) => 2 * Math.PI * radius * radius * (1 - Math.cos(angle));
const layer = { gapMm: 3, maxDepthMm: 25 };
const closed = (m: MeshData) => expect(solidProblems(m)).toEqual([]);

describe('chart', () => {
  it('finds the center of a sphere from an outline on it', () => {
    const { points, normals } = onSphere(openingOutline('circle', 60, 60), 85, side);
    const chart = chartFor(points, normals);
    expect(Math.hypot(...chart.apex)).toBeLessThan(0.01);
    expect(chart.radius).toBeCloseTo(85, 3);
    const p = scale(normalize([0.9, 0.5, 0.2]), 85);
    const { u, v, r } = toChart(chart, p);
    expect(dist(fromChart(chart, u, v, r), p)).toBeLessThan(1e-9);
  });
  it('measures layers along a ray, also from inside', () => {
    const mesh = shell(85, 79);
    const [first] = solidIntervals(mesh, [0, 0, 0], side);
    expect(first[0]).toBeCloseTo(79, 0);
    expect(first[1]).toBeCloseTo(85, 0);
    expect(solidIntervals(icosphere(10, 8), [0, 0, 0], [0, 0, 1])).toHaveLength(1);
    expect(solidIntervals(mesh, [0, 0, 0], directionAt(chartFor(onSphere([[1, 0], [0, 1], [-1, -1]], 85, side).points, onSphere([[1, 0], [0, 1], [-1, -1]], 85, side).normals), 0, 0))).toHaveLength(1);
  });
});

describe('opening a layer', () => {
  const skull = shell(85, 79);
  const total = enclosedVolume(skull)!;

  it('cuts a bone flap with the kerf of the craniotome and burr holes', async () => {
    const outline = onSphere(openingOutline('circle', 60, 60), 85, side);
    const cut: LayerCut = { ...outline, slits: [{ points: outline.points, closed: true, widthMm: 2 }], panels: [{ line: outline.points, hinged: false }], burrHoles: [], ...layer };
    const { rest, pieces, lostMm3, areaMm2, innerAreaMm2, lengthMm, widthMm, thicknessMm } = await openLayer(skull, cut);
    closed(rest);
    expect(pieces).toHaveLength(1);
    closed(pieces[0].mesh);
    // Conservation: nothing appears or disappears.
    expect(enclosedVolume(rest)! + pieces[0].volumeMm3 + lostMm3).toBeCloseTo(total, 0);
    const cone = (angle: number) => (2 * Math.PI * (1 - Math.cos(angle)) * (85 ** 3 - 79 ** 3)) / 3;
    expect(pieces[0].volumeMm3 / cone(29 / 85)).toBeGreaterThan(0.985);
    expect(pieces[0].volumeMm3 / cone(29 / 85)).toBeLessThan(1.015);
    expect(lostMm3 / (cone(31 / 85) - cone(29 / 85))).toBeCloseTo(1, 1);
    // The opening reaches to the outer edge of the kerf, 1 mm outside the outline of 60 mm.
    expect(areaMm2 / capArea(85, 31 / 85)).toBeCloseTo(1, 2);
    expect(innerAreaMm2 / capArea(79, 31 / 85)).toBeCloseTo(1, 2);
    expect(lengthMm).toBeCloseTo(62, 0);
    expect(widthMm).toBeCloseTo(62, 0);
    expect(thicknessMm).toBeCloseTo(6, 0);

    const holes = [outline.points[0], outline.points[24]].map((center, i) => ({ center, normal: outline.normals[i * 24], radiusMm: 6 }));
    const withHoles = await openLayer(skull, { ...cut, burrHoles: holes });
    closed(withHoles.rest);
    expect(withHoles.lostMm3 - lostMm3).toBeGreaterThan(2 * Math.PI * 36 * 6 * 0.6);
    expect(withHoles.lostMm3 - lostMm3).toBeLessThan(2 * Math.PI * 36 * 6);
  });

  it('counts the kerf and the burr holes as part of the opening', async () => {
    const outline = onSphere(openingOutline('circle', 56, 56), 85, side);
    /** Area of the triangles whose corners all lie at such a distance from the center: the outer or the inner surface without the walls of a cut. */
    const surface = ({ positions: p, indices: t }: MeshData, on: (radius: number) => boolean): number => {
      let area = 0;
      for (let i = 0; i < t.length; i += 3) {
        const [a, b, c] = [0, 1, 2].map((k): Vec3 => [p[t[i + k] * 3], p[t[i + k] * 3 + 1], p[t[i + k] * 3 + 2]]);
        if ([a, b, c].every((q) => on(Math.hypot(...q)))) area += Math.hypot(...cross(sub(b, a), sub(c, a))) / 2;
      }
      return area;
    };
    const outside = (radius: number) => radius > 84.9;
    const inside = (radius: number) => radius < 79.1;
    const design = async (kerfMm: number, holes: number) => {
      const at = Array.from({ length: holes }, (_, i) => Math.round((i / holes) * outline.points.length) % outline.points.length);
      const burrHoles = at.map((k) => ({ center: outline.points[k], normal: outline.normals[k], radiusMm: 6 }));
      const opening = await openLayer(skull, { ...outline, slits: [{ points: outline.points, closed: true, widthMm: kerfMm }], panels: [{ line: outline.points, hinged: false }], burrHoles, ...layer });
      // What the outer and the inner surface of the bone have lost.
      return { ...opening, hole: surface(skull, outside) - surface(opening.rest, outside), innerHole: surface(skull, inside) - surface(opening.rest, inside) };
    };
    const [sawn, drilled, wide] = [await design(2, 0), await design(2, 2), await design(3, 3)];
    for (const made of [sawn, drilled, wide]) {
      expect(made.areaMm2 / made.hole).toBeGreaterThan(0.98);
      expect(made.areaMm2 / made.hole).toBeLessThan(1.02);
      expect(made.innerAreaMm2 / made.innerHole).toBeGreaterThan(0.98);
      expect(made.innerAreaMm2 / made.innerHole).toBeLessThan(1.02);
    }
    // The saw runs with its middle on the outline of 56 mm: the opening ends 1 mm outside it.
    expect(sawn.hole / capArea(85, 29 / 85)).toBeCloseTo(1, 2);
    // Two designs that differ in the burr holes or in the kerf alone do not have the same opening.
    expect(drilled.areaMm2 - sawn.areaMm2).toBeGreaterThan(50);
    expect(wide.areaMm2 - drilled.areaMm2).toBeGreaterThan(100);
    // From the far side of one burr hole to that of the other, and across from kerf to kerf.
    expect(drilled.lengthMm).toBeCloseTo(68, 0);
    expect(drilled.widthMm).toBeCloseTo(58, 0);
    // The flap itself is what the outline encloses.
    expect(drilled.panelAreaMm2 / capArea(85, 28 / 85)).toBeCloseTo(1, 2);
    expect(drilled.panelAreaMm2).toBeCloseTo(sawn.panelAreaMm2, 6);
  });

  it('leaves a lifted bone flap alone when the drill works elsewhere', async () => {
    const outline = onSphere(openingOutline('circle', 60, 60), 85, side);
    const cut: LayerCut = { ...outline, slits: [{ points: outline.points, closed: true, widthMm: 2 }], panels: [{ line: outline.points, hinged: false }], burrHoles: [], ...layer };
    const flap = (await openLayer(skull, cut)).pieces[0].mesh;
    const drill = Array.from({ length: 23 }, (_, k) => ({ kind: 'capsule' as const, a: [-83.6 - k * 0.5, 12.088, 8.624 - k * 0.3] as Vec3, b: [-84.1 - k * 0.5, 11.078, 8.106 - k * 0.3] as Vec3, radius: 2.5 }));
    // Far from the origin the volumes before and after differ by rounding alone, for some positions more than for others.
    for (let i = 0; i < 16; i++) {
      const lifted = transformMesh(flap, translation([10.37 + i * 0.731, 8.68 - i * 0.377, 70.56 + i * 1.913]));
      await expect(subtractTools(lifted, drill), `position ${i}`).rejects.toMatchObject({ code: 'empty_result', message: /does not touch/ });
    }
    // A drill that does reach it removes what the two have in common, also there.
    const lift: Vec3 = [14.756, 6.418, 82.038];
    const lifted = transformMesh(flap, translation(lift));
    const through = [{ kind: 'capsule' as const, a: add(scale(side, 95), lift), b: add(scale(side, 70), lift), radius: 4 }];
    const { mesh, removedMm3 } = await subtractTools(lifted, through);
    closed(mesh);
    expect(removedMm3).toBeGreaterThan(Math.PI * 16 * 6 * 0.9);
    expect(removedMm3).toBeLessThan(Math.PI * 16 * 6 * 1.15);
    expect(enclosedVolume(mesh)! + removedMm3).toBeCloseTo(enclosedVolume(lifted)!, 1);
  });

  it('takes the layer under the outline, not another one further out', async () => {
    // A bar outside the vault, as the zygomatic arch.
    const bar = box([6, 60, 6], 4, [0, 0, 0]);
    const at = scale(side, 97);
    const arch: MeshData = { positions: bar.positions.map((v, i) => v + at[i % 3]), indices: bar.indices };
    const both = mergeMeshes([skull, arch]);
    const outline = onSphere(openingOutline('rounded', 50, 40), 85, side);
    const { rest, pieces } = await openLayer(both, { ...outline, slits: [{ points: outline.points, closed: true, widthMm: 1 }], panels: [{ line: outline.points, hinged: false }], burrHoles: [], ...layer });
    expect(enclosedVolume(rest)! + pieces[0].volumeMm3).toBeLessThan(enclosedVolume(both)!);
    // The bar stays whole and with the rest.
    const reach = Math.max(...Array.from({ length: pieces[0].mesh.positions.length / 3 }, (_, i) => Math.hypot(...pieces[0].mesh.positions.subarray(i * 3, i * 3 + 3))));
    expect(reach).toBeLessThan(85.5);
  });

  it('keeps a flap attached at its base and folds it without stretching', async () => {
    const scalp = shell(92, 86);
    const flat = Array.from({ length: 30 }, (_, i): [number, number] => { const a = ((-50 + (280 * i) / 29) * Math.PI) / 180; return [Math.cos(a) * 40, Math.sin(a) * 40]; });
    const line = onSphere(flat, 92, side);
    const { rest, pieces, lostMm3 } = await openLayer(scalp, { ...line, slits: [{ points: line.points, closed: false, widthMm: 1 }], panels: [{ line: line.points, hinged: true }], burrHoles: [], ...layer });
    closed(rest);
    closed(pieces[0].mesh);
    expect(enclosedVolume(rest)! + pieces[0].volumeMm3 + lostMm3).toBeCloseTo(enclosedVolume(scalp)!, 0);
    const hinge = pieces[0].fold!;
    const fold = foldOf(hinge, 120, 14);
    const flap = foldFlap(pieces[0].mesh, fold);
    closed(flap);
    expect(surfaceArea(flap) / surfaceArea(pieces[0].mesh)).toBeGreaterThan(0.97);
    expect(surfaceArea(flap) / surfaceArea(pieces[0].mesh)).toBeLessThan(1.03);
    // The free edge has moved away from the head, the base has not.
    const tip = line.points[15];
    let nearest = 0;
    let base = 0;
    const { positions } = pieces[0].mesh;
    for (let i = 0; i < positions.length; i += 3) {
      if (dist([positions[i], positions[i + 1], positions[i + 2]], tip) < dist([positions[nearest], positions[nearest + 1], positions[nearest + 2]], tip)) nearest = i;
      const s = dot(sub([positions[i], positions[i + 1], positions[i + 2]], hinge.hinge[0]), fold.direction);
      if (s < 0) base = Math.max(base, dist([flap.positions[i], flap.positions[i + 1], flap.positions[i + 2]], [positions[i], positions[i + 1], positions[i + 2]]));
    }
    expect(base).toBeLessThan(1e-3);
    expect(Math.hypot(...flap.positions.subarray(nearest, nearest + 3))).toBeGreaterThan(105);
    // No fold is the identity.
    const same = foldFlap(pieces[0].mesh, { ...fold, angle_deg: 0 });
    expect(Math.max(...same.positions.map((v, i) => Math.abs(v - positions[i])))).toBeLessThan(1e-4);
  });

  describe('along a line that was cut open before', () => {
    const flat = Array.from({ length: 30 }, (_, i): [number, number] => { const a = ((-50 + (280 * i) / 29) * Math.PI) / 180; return [Math.cos(a) * 40, Math.sin(a) * 40]; });
    const line = onSphere(flat, 92, side);
    const slit = { points: line.points, closed: false, widthMm: 1 };
    const panel = { line: line.points, hinged: true };
    const radii = (m: MeshData): number[] => Array.from({ length: m.positions.length / 3 }, (_, i) => Math.hypot(...m.positions.subarray(i * 3, i * 3 + 3)));

    it('frees the flap of a smooth layer, with the blade or without it', async () => {
      const scalp = shell(92, 86);
      const limits = { burrHoles: [], gapMm: 2, maxDepthMm: 30 };
      const once = await openLayer(scalp, { ...line, slits: [slit], panels: [panel], ...limits });
      const cut = await openLayer(scalp, { ...line, slits: [slit], panels: [], ...limits });
      expect(cut.pieces).toHaveLength(0);
      for (const slits of [[], [slit]]) {
        const later = await openLayer(cut.rest, { ...line, slits, panels: [panel], ...limits }, 'Scalp');
        closed(later.rest);
        closed(later.pieces[0].mesh);
        // The same flap as with cut and flap in one go, and nothing more is lost.
        expect(later.pieces[0].volumeMm3 / once.pieces[0].volumeMm3).toBeCloseTo(1, 2);
        expect(later.lostMm3).toBeLessThan(1);
        expect(later.panelAreaMm2 / once.panelAreaMm2).toBeCloseTo(1, 2);
      }
      // A blade alone that meets nothing is still refused.
      await expect(openLayer(cut.rest, { ...line, slits: [slit], panels: [], ...limits }, 'Scalp')).rejects.toThrow('The cut does not reach Scalp.');
    });

    it('ends the flap of a filled head at the skull, also where the old cut lies open', async () => {
      // Skin as one filled body, as from a mask of the head, with the skull inside it as the floor of the layer.
      const head = icosphere(92, 40);
      const limits = { burrHoles: [], gapMm: 2, maxDepthMm: 30, floor: shell(86, 80) };
      const once = await openLayer(head, { ...line, slits: [slit], panels: [panel], ...limits });
      expect(Math.min(...radii(once.pieces[0].mesh))).toBeGreaterThan(85);
      const cut = await openLayer(head, { ...line, slits: [slit], panels: [], ...limits });
      const later = await openLayer(cut.rest, { ...line, slits: [], panels: [panel], ...limits });
      closed(later.pieces[0].mesh);
      // No lip that reaches into the head along the cut.
      expect(Math.min(...radii(later.pieces[0].mesh))).toBeGreaterThan(85);
      expect(later.pieces[0].volumeMm3 / once.pieces[0].volumeMm3).toBeCloseTo(1, 2);
      expect(later.panelAreaMm2 / once.panelAreaMm2).toBeCloseTo(1, 2);
      expect(later.thicknessMm).toBeCloseTo(once.thicknessMm, 1);
      expect(enclosedVolume(later.rest)! + later.pieces[0].volumeMm3).toBeCloseTo(enclosedVolume(cut.rest)!, 0);
    });
  });

  it('opens thin dura with crossing incisions into four flaps', async () => {
    const dura = shell(78, 77.2, 50);
    const ends = onSphere(cruciateArms(36), 78, side).points;
    const middle = scale(side, 78);
    const frame = onSphere([[0, 0], ...cruciateArms(36), ...cruciateArms(18)], 78, side);
    const slits = [[ends[0], middle, ends[2]], [ends[1], middle, ends[3]]].map((points) => ({ points, closed: false, widthMm: 0.4 }));
    const panels = ends.map((end, i) => ({ line: [end, middle, ends[(i + 1) % 4]], hinged: true }));
    const { rest, pieces } = await openLayer(dura, { ...frame, slits, panels, burrHoles: [], ...layer, crumbMm3: 1 });
    closed(rest);
    expect(pieces).toHaveLength(4);
    for (const piece of pieces) {
      closed(piece.mesh);
      // A quarter of the square, less half the width of the incisions.
      expect(Math.abs(piece.volumeMm3 - ((36 * 36 * 0.8) / 8 - 2 * 18 * 0.2 * 0.8))).toBeLessThan(3);
      closed(foldFlap(piece.mesh, foldOf(piece.fold!, 150, 2)));
    }
  });

  it('gives a filled dural sac a wall and opens it like a door with two wings', async () => {
    const sac = tube(7, 120, 48, 60, true);
    const long = [0, 1, 2].map((k) => boundsOf(sac).max[k] - boundsOf(sac).min[k]);
    const axis = long.indexOf(Math.max(...long));
    const [x, y] = [0, 1, 2].filter((k) => k !== axis);
    // Around the tube by an angle, along it by millimeters
    const at = (angle: number, z: number): { point: Vec3; normal: Vec3 } => {
      const normal: Vec3 = [0, 0, 0];
      [normal[x], normal[y]] = [Math.sin(angle), Math.cos(angle)];
      const point = scale(normal, 7);
      point[axis] = 60 + z;
      return { point, normal };
    };
    const line = Array.from({ length: 21 }, (_, i) => at(0, 15 - i * 1.5));
    const half = 4.5 / 7;
    const arms = [at(-half, 15), at(half, 15), at(-half, -15), at(half, -15)];
    const [middle, ends] = [line.map((q) => q.point), arms.map((q) => q.point)];
    const cut: LayerCut = {
      points: [...middle, ...ends], normals: [...line, ...arms].map((q) => q.normal), burrHoles: [], gapMm: 1, maxDepthMm: 6, crumbMm3: 1, wallMm: 0.5, stepMm: 1,
      slits: [middle, [ends[0], middle[0], ends[1]], [ends[2], middle[20], ends[3]]].map((points) => ({ points, closed: false, widthMm: 0.4 })),
      panels: [{ line: [ends[0], ...middle, ends[2]], hinged: true }, { line: [ends[3], ...middle.toReversed(), ends[1]], hinged: true }],
    };
    const { rest, pieces, hollowed, lostMm3, thicknessMm } = await openLayer(sac, cut);
    expect(hollowed).toBe(true);
    closed(rest);
    expect(thicknessMm).toBeCloseTo(0.5, 1);
    // What is left is the wall: that of the side and of both ends
    const wall = Math.PI * (49 - 6.5 ** 2) * 119 + 2 * Math.PI * 49 * 0.5;
    expect((enclosedVolume(rest)! + pieces.reduce((sum, piece) => sum + piece.volumeMm3, 0) + lostMm3) / wall).toBeCloseTo(1, 1);
    expect(pieces).toHaveLength(2);
    for (const { mesh, volumeMm3, fold } of pieces) {
      closed(mesh);
      expect(volumeMm3).toBeGreaterThan(4 * 29 * 0.5 * 0.85);
      expect(volumeMm3).toBeLessThan(4.6 * 30 * 0.5);
      closed(foldFlap(mesh, foldOf(fold!, 120, 1)));
    }
    // A second opening leaves the wall as it is.
    const lower = { ...cut, points: cut.points.map((q) => q.with(axis, q[axis] - 40) as Vec3), slits: cut.slits.map((slit) => ({ ...slit, points: slit.points.map((q) => q.with(axis, q[axis] - 40) as Vec3) })), panels: cut.panels.map((panel) => ({ ...panel, line: panel.line.map((q) => q.with(axis, q[axis] - 40) as Vec3) })) };
    const again = await openLayer(rest, lower);
    expect(again.hollowed).toBe(false);
    closed(again.rest);
    expect(again.pieces[0].volumeMm3).toBeCloseTo(pieces[0].volumeMm3, 0);
  });

  it('says when the line misses the structure', async () => {
    const outline = onSphere(openingOutline('circle', 30, 30), 150, side);
    await expect(openLayer(skull, { ...outline, slits: [], panels: [{ line: outline.points, hinged: false }], burrHoles: [], ...layer }, 'Skull')).rejects.toThrow(/Skull/);
  });
});

describe('flaps with a drawn base', () => {
  const muscle = box([10, 60, 70], 12);
  it('detaches everything above the base', async () => {
    const { rest, flap, volumeMm3, fold } = await detachAbove(muscle, { hinge: [[5, -30, -10], [5, 30, -10]], outward: [1, 0, 0], free: [0, 0, 1] });
    closed(rest);
    closed(flap);
    expect(volumeMm3).toBeCloseTo(10 * 60 * 45, 0);
    const down = foldFlap(flap, foldFor(fold.hinge, fold.outward, fold.towards, 180, 12));
    // Folded by half a turn the top points down, outside of its former place.
    expect(Math.min(...down.positions.filter((_, i) => i % 3 === 2))).toBeLessThan(-10);
    expect(Math.max(...down.positions.filter((_, i) => i % 3 === 0))).toBeGreaterThan(20);
  });
  it('leaves the same muscle of the other side alone', async () => {
    const other = transformMesh(muscle, translation([-120, 0, 0]));
    const { rest, flap, volumeMm3 } = await detachAbove(mergeMeshes([muscle, other]), { hinge: [[5, -30, -10], [5, 30, -10]], outward: [1, 0, 0], free: [0, 0, 1] });
    closed(rest);
    expect(volumeMm3).toBeCloseTo(10 * 60 * 45, 0);
    expect(boundsOf(flap).min[0]).toBeGreaterThan(-6);
    expect(enclosedVolume(rest)!).toBeCloseTo(10 * 60 * 70 * 2 - volumeMm3, 0);
  });
  it('separates a superficial layer', async () => {
    const { rest, flap, volumeMm3 } = await detachAbove(muscle, { hinge: [[5, -30, -10], [5, 30, -10]], outward: [1, 0, 0], free: [0, 0, 1], layerMm: 3 });
    closed(flap);
    expect(volumeMm3 / (3 * 60 * 45)).toBeGreaterThan(0.96);
    // Rays that leave through the side walls of the box count these as outer surface, which adds a rim of about 4 %.
    expect(volumeMm3 / (3 * 60 * 45)).toBeLessThan(1.06);
    expect(enclosedVolume(rest)! + volumeMm3).toBeCloseTo(10 * 60 * 70, -1);
  });
});

describe('corridors', () => {
  const brain = icosphere(78, 40);
  const entry = scale(side, 78);
  const target = scale(side, 38);

  it('removes a cylinder or cone along the path', async () => {
    const { removedMm3 } = await subtractTools(brain, corridorSolids({ path: [entry, target], entryRadiusMm: 9, targetRadiusMm: 9 }));
    expect(removedMm3 / (Math.PI * 81 * 40)).toBeCloseTo(1, 1);
    const cone = await subtractTools(brain, corridorSolids({ path: [entry, target], entryRadiusMm: 12, targetRadiusMm: 6 }));
    expect(cone.removedMm3 / ((Math.PI * 40 * (144 + 72 + 36)) / 3)).toBeCloseTo(1, 1);
  });
  it('follows a bent path without gaps', async () => {
    const bend: Vec3 = add(scale(side, 58), [0, 6, 0]);
    const { mesh } = await subtractTools(brain, corridorSolids({ path: [entry, bend, target], entryRadiusMm: 6, targetRadiusMm: 6 }));
    closed(mesh);
    for (const p of [entry, bend, target, scale(add(entry, bend), 0.5), scale(add(bend, target), 0.5)]) {
      expect(nearestOnPath([entry, bend, target], p).distance).toBeLessThan(1e-6);
    }
  });
  it('pushes tissue aside instead of removing it', async () => {
    const spec = { path: [entry, target], entryRadiusMm: 10, targetRadiusMm: 7, channelMm: 2, influence: 3, cut: true };
    const { mesh, maxShiftMm, channelMm3 } = await retractTissue(brain, spec);
    closed(mesh);
    expect(maxShiftMm).toBeCloseTo(9, 0);
    // Only the thin channel is lost.
    expect(channelMm3).toBeLessThan(200);
    // The corridor is free along its whole length.
    const { positions } = mesh;
    let closest = Infinity;
    for (let i = 0; i < positions.length; i += 3) {
      const near = nearestOnPath([entry, target], [positions[i], positions[i + 1], positions[i + 2]]);
      const radius = 10 - (3 * near.along) / 40;
      closest = Math.min(closest, near.distance - radius);
    }
    expect(closest).toBeGreaterThan(-0.4);
    // Far tissue stays where it was.
    expect(Math.max(...positions.map(Math.abs))).toBeLessThan(78.01);
  });
});

describe('resection', () => {
  it('leaves a rim of the chosen thickness', async () => {
    const tumor = icosphere(20, 20);
    const { mesh, removedMm3, core } = await debulk(tumor, 4);
    closed(mesh);
    expect(removedMm3 / ((4 / 3) * Math.PI * 16 ** 3)).toBeGreaterThan(0.97);
    expect(removedMm3 / ((4 / 3) * Math.PI * 16 ** 3)).toBeLessThan(1.02);
    const radii = Array.from({ length: core.positions.length / 3 }, (_, i) => Math.hypot(...core.positions.subarray(i * 3, i * 3 + 3)));
    expect(Math.max(...radii)).toBeLessThan(16.3);
    expect(Math.min(...radii)).toBeGreaterThan(15.7);
    await expect(debulk(icosphere(3, 6), 4)).rejects.toThrow(/thicker/);
  });
});

describe('exposure', () => {
  it('sees through an opening only what lies behind it', async () => {
    const skull = shell(85, 79);
    const outline = onSphere(openingOutline('circle', 50, 50), 85, side);
    const { rest } = await openLayer(skull, { ...outline, slits: [], panels: [{ line: outline.points, hinged: false }], burrHoles: [], ...layer });
    const brain = icosphere(78, 30);
    const closedSkull = visibleArea(brain, [skull], { eye: scale(side, 400) });
    const open = visibleArea(brain, [rest], { eye: scale(side, 400) });
    expect(closedSkull.visibleMm2).toBe(0);
    expect(open.visibleMm2 / capArea(78, 24 / 85)).toBeGreaterThan(0.85);
    expect(open.visibleMm2 / capArea(78, 25 / 85)).toBeLessThan(1.05);
    expect(open.totalMm2).toBeCloseTo(surfaceArea(brain), 0);
    // Straight up from the middle of the opening's floor there is room on all sides.
    const angles = workingAngles(scale(side, 60), side, [rest]);
    const expected = (Math.atan((79 * Math.sin(25 / 85)) / (79 * Math.cos(25 / 85) - 60)) * 180) / Math.PI;
    expect(angles.widestDeg / 2 / expected).toBeCloseTo(1, 0);
    expect(angles.narrowestDeg).toBeGreaterThan(angles.widestDeg * 0.8);
    expect(workingAngles(scale(side, 60), scale(side, -1), [rest]).widestDeg).toBe(0);
  });
});

describe('cutting along the line of sight', () => {
  it('builds a prism for parallel and for perspective views', async () => {
    const parallel = await sightPrism([[0, 0], [20, 0], [20, 10], [0, 10]], { origin: [[0, 0, 0], [1, 0, 0], [0, -1, 0]], direction: [[0, 0, -1], [0, 0, 0], [0, 0, 0]] }, 10, 40);
    closed(parallel);
    expect(enclosedVolume(parallel)).toBeCloseTo(20 * 10 * 30, 0);
    const fan = await sightPrism([[-50, -50], [50, -50], [50, 50], [-50, 50]], { origin: [[0, 0, 0], [0, 0, 0], [0, 0, 0]], direction: [[0, 0, -1], [0.01, 0, 0], [0, -0.01, 0]] }, 10, 40);
    closed(fan);
    // A pyramid with a base of one square unit per unit of depth squared.
    expect(enclosedVolume(fan)).toBeCloseTo((40 ** 3 - 10 ** 3) / 3, -1);
    expect(along([0, 0, 0], [0, 0, 1], 1)).toEqual([0, 0, 1]);
  });
});

describe('screws', () => {
  const bone = box([20, 40, 20], 6);
  it('stays in bone', () => {
    const fit = screwFit([bone], [0, -21, 0], [0, 15, 0], 3.25);
    expect(fit).toMatchObject({ inBone: 1, breachMm: 0, direction: null, loose: false });
    expect(breachGrade(fit.breachMm)).toBe('A');
  });
  it('measures how far and to which side the shaft leaves the bone', () => {
    // Starts in the middle and drifts to the right: at the tip its edge is at x = 8.5 + 3.25.
    const fit = screwFit([bone], [0, -20, 0], [8.5, 16, 0], 3.25);
    expect(fit.breachMm).toBeGreaterThan(1.4);
    expect(fit.breachMm).toBeLessThan(1.75);
    expect(fit.direction![0]).toBeGreaterThan(0.9);
    expect(fit.inBone).toBeGreaterThan(0.85);
    expect(fit.inBone).toBeLessThan(1);
    expect(breachGrade(fit.breachMm)).toBe('B');
  });
  it('notices a tip beyond the far side', () => {
    const fit = screwFit([bone], [0, -20, 0], [0, 25, 0], 3);
    expect(fit.breachMm).toBeCloseTo(5, 0);
    expect(fit.direction).toEqual([0, 1, 0]);
  });
  it('tells when the bone is thinner than the screw', () => {
    const fit = screwFit([box([5, 40, 20], 4)], [0, -20, 0], [0, 15, 0], 3.25);
    expect(fit.loose).toBe(true);
    expect(fit.breachMm).toBeCloseTo(0.75, 1);
  });
  it('sees the canal behind a thin lamina', () => {
    // A plate of 6 mm, a gap of 14 mm, then the vertebral body
    const [lamina, body] = [box([40, 6, 20], 4, [0, -17, 0]), box([40, 30, 20], 4, [0, 15, 0])];
    const fit = screwFit([lamina, body], [0, -20, 0], [0, 25, 0], 3.25);
    expect(fit.breachMm).toBeCloseTo(7, 0);
    expect(fit.atMm).toBeCloseTo(13, 0);
    expect(breachGrade(fit.breachMm)).toBe('E');
    // In the gap the shaft is beside the bone, not beyond it: only a tip that leaves counts as "in front".
    expect(Math.abs(fit.direction![1])).toBeLessThan(0.01);
  });
  it('allows for a slanted surface at the entry', () => {
    // The surface rises by 45 degrees across the shaft.
    const wedge = transformMesh(box([60, 60, 60], 6), [Math.SQRT1_2, Math.SQRT1_2, 0, 0, -Math.SQRT1_2, Math.SQRT1_2, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
    const entry: Vec3 = [15, -Math.hypot(30, 30) + 15, 0];
    expect(screwFit([wedge], entry, [entry[0], entry[1] + 40, 0], 3.25)).toMatchObject({ breachMm: 0, inBone: 1 });
  });
  it('counts the parts of a vertebra together', () => {
    const [back, front] = [box([20, 20, 20], 4, [0, -10.05, 0]), box([20, 20, 20], 4, [0, 10.05, 0])];
    expect(screwFit([back, front], [0, -21, 0], [0, 15, 0], 3.25)).toMatchObject({ breachMm: 0, loose: false });
  });
});
