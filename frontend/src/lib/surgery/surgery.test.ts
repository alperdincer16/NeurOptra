import { describe, expect, it } from 'vitest';
import { boundsOf, transformMesh, type MeshData, type Vec3 } from '@/lib/geometry/mesh';
import { enclosedVolume, measureMesh, surfaceArea } from '@/lib/geometry/measure';
import { NearestPoint, TriangleTree } from '@/lib/geometry/bvh';
import { windingNumber } from '@/lib/geometry/intersections';
import { mergeMeshes } from '@/lib/geometry/parts';
import { box, icosphere, tube } from '@/lib/geometry/testing/shapes';
import { solidProblems } from '@/lib/geometry/testing/inspect';
import { checkSolidity, signedVolume } from '@/lib/geometry/audit';
import type { ToolSolid } from '@/lib/geometry/contract';
import { booleanMeshes, splitByPlane, subtractTools } from '@/lib/geometry/cut';
import { add, along, cross, dist, dot, normalize, scale, sub, translation } from '@/lib/vec';
import { chartFor, directionAt, fromChart, solidIntervals, toChart } from './chart';
import { corridorSolids, nearestOnPath, retractTissue } from './corridor';
import { visibleArea, workingAngles } from './exposure';
import { foldFlap, foldFor } from './flap';
import { detachAbove, foldOf, openLayer, type LayerCut } from './open';
import { cruciateArms, openingOutline } from './presets';
import { removeTools } from './removal';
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

  /** Area of the triangles whose corners all lie at such a distance from the center: the outer or the inner surface without the walls of a cut. */
  const surface = ({ positions: p, indices: t }: MeshData, on: (radius: number) => boolean, center: Vec3 = [0, 0, 0]): number => {
    let area = 0;
    for (let i = 0; i < t.length; i += 3) {
      const [a, b, c] = [0, 1, 2].map((k): Vec3 => [p[t[i + k] * 3], p[t[i + k] * 3 + 1], p[t[i + k] * 3 + 2]]);
      if ([a, b, c].every((q) => on(dist(q, center)))) area += Math.hypot(...cross(sub(b, a), sub(c, a))) / 2;
    }
    return area;
  };
  const outside = (radius: number) => radius > 84.9;
  const inside = (radius: number) => radius < 79.1;

  it('counts the kerf and the burr holes as part of the opening', async () => {
    const outline = onSphere(openingOutline('circle', 56, 56), 85, side);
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

  /** A cut in the shell, with the areas it says it opened against what the two surfaces really lost. */
  const measured = async (from: MeshData, cut: LayerCut) => {
    const opening = await openLayer(from, cut);
    return { ...opening, outer: opening.areaMm2 / (surface(from, outside) - surface(opening.rest, outside)), inner: opening.innerAreaMm2 / (surface(from, inside) - surface(opening.rest, inside)) };
  };
  const sawn = (diameterMm: number, kerfMm: number, axis: Vec3, holes = 0, holeMm = 14): LayerCut => {
    const outline = onSphere(openingOutline('circle', diameterMm, diameterMm), 85, axis);
    const at = Array.from({ length: holes }, (_, i) => Math.round((i / holes) * outline.points.length));
    return { ...outline, slits: [{ points: outline.points, closed: true, widthMm: kerfMm }], panels: [{ line: outline.points, hinged: false }], burrHoles: at.map((k) => ({ center: outline.points[k], normal: outline.normals[k], radiusMm: holeMm / 2 })), ...layer };
  };
  const drilled = (axis: Vec3, diameterMm: number): LayerCut => ({ points: [scale(axis, 85)], normals: [axis], slits: [], panels: [], burrHoles: [{ center: scale(axis, 85), normal: axis, radiusMm: diameterMm / 2 }], ...layer });
  const right = (ratio: number, what: string) => {
    expect(ratio, what).toBeGreaterThan(0.99);
    expect(ratio, what).toBeLessThan(1.01);
  };

  it('measures bone in two tables that overlap as the one bone they are together', async () => {
    // 6 mm of bone: an outer table of 3.5 mm and an inner one of 4 mm
    const tables = mergeMeshes([shell(85, 81.5, 24), shell(83, 79, 24)]);
    const outline = onSphere(openingOutline('circle', 60, 60), 85, side);
    const holes = [0, 24].map((i) => ({ center: outline.points[i], normal: outline.normals[i], radiusMm: 6 }));
    const flap: LayerCut = { ...outline, slits: [{ points: outline.points, closed: true, widthMm: 2 }], panels: [{ line: outline.points, hinged: false }], burrHoles: holes, ...layer };
    for (const cut of [flap, { ...flap, slits: [], panels: [] }]) {
      const [one, two] = await Promise.all([shell(85, 79, 24), tables].map((bone) => openLayer(bone, cut)));
      for (const key of ['lostMm3', 'areaMm2', 'innerAreaMm2', 'panelAreaMm2', 'lengthMm', 'widthMm', 'thicknessMm'] as const) expect(two[key] / (one[key] || 1), key).toBeCloseTo(one[key] ? 1 : 0, 4);
      expect(two.closedMm2).toBe(0);
      expect(two.pieces.map(({ volumeMm3 }) => Math.round(volumeMm3))).toEqual(one.pieces.map(({ volumeMm3 }) => Math.round(volumeMm3)));
      expect(enclosedVolume(two.rest)! / enclosedVolume(one.rest)!).toBeCloseTo(1, 4);
      closed(two.rest);
    }
  });

  it('measures the bone that is there where its inner surface comes up to the outer one and through it', async () => {
    // A cavity of 75 mm in a ball of 85 mm, moved up. In the middle of the outline it reaches so far out.
    for (const outMm of [-0.3, 0.1, 0.3]) {
      const up = 10 + outMm;
      const skull = mergeMeshes([icosphere(85, 30), flipped(icosphere(75, 30, scale(side, up)))]);
      const { points, normals } = onSphere(openingOutline('circle', 80, 80), 85, side);
      const opening = await openLayer(skull, { points, normals, slits: [{ points, closed: true, widthMm: 2 }], panels: [{ line: points, hinged: false }], burrHoles: [], ...layer });
      const thickness = (mm: number): number => Math.max(0, 85 - up * Math.cos(mm / 85) - Math.sqrt(75 ** 2 - (up * Math.sin(mm / 85)) ** 2));
      const mean = [0.3, 0.6, 0.9].reduce((sum, share) => sum + thickness(40 * share), 0) / 3;
      expect(Math.abs(opening.thicknessMm - mean), `${outMm}`).toBeLessThan(0.1);
      // No place is thicker than the cut is deep
      expect(opening.closedMm2, `${outMm}`).toBe(0);
    }
  });

  it('gives the thickness of the bone that is cut, and not of what an earlier opening has taken out', async () => {
    // A cavity of 74 mm in a ball of 85 mm, moved up by 8 mm: the bone gets thinner towards the top.
    const up: Vec3 = [0, 0, 8];
    const skull = mergeMeshes([icosphere(85, 30), flipped(icosphere(74, 30, up))]);
    const thickness = (p: Vec3): number => { const high = (p[2] / 85) * 8; return 85 - high - Math.sqrt(74 ** 2 - 64 + high ** 2); };
    const first = await openLayer(skull, sawn(50, 2, side));
    for (const [across, high] of [[60, 30], [60, -30], [64, 0]]) {
      const [next] = onSphere([[0, high]], 85, side).normals;
      const places = [0.3, 0.6, 0.9].flatMap((share) => onSphere(openingOutline('circle', across * share, across * share), 85, next).points).filter((p) => 85 * Math.acos(dot(p, side) / 85) > 26);
      const { thicknessMm } = await openLayer(first.rest, sawn(across, 2, next));
      expect(Math.abs(thicknessMm - places.reduce((sum, p) => sum + thickness(p), 0) / places.length), `${across} mm, ${high} mm up`).toBeLessThan(0.15);
    }
  });

  it('measures burr holes that reach far beyond the outline', async () => {
    for (const [cut, name] of [[sawn(40, 1, side, 4, 20), 'four holes of 20 mm around 40 mm'], [sawn(50, 2, side, 3, 30), 'three holes of 30 mm around 50 mm']] as const) {
      const { outer, inner } = await measured(skull, cut);
      right(outer, `${name}, outside`);
      right(inner, `${name}, inside`);
    }
  });

  it('measures burr holes without an outline, wherever they lie on the head', async () => {
    const holes = (normals: Vec3[], diameterMm: number): LayerCut => ({ points: normals.map((n) => scale(n, 85)), normals, slits: [], panels: [], burrHoles: normals.map((normal) => ({ center: scale(normal, 85), normal, radiusMm: diameterMm / 2 })), ...layer });
    const beside = (...at: [number, number][]) => onSphere(at, 85, side).normals;
    const cases: Record<string, LayerCut> = {
      'one of 14 mm': holes([side], 14), 'a small one of 6 mm': holes([side], 6), 'three of 30 mm': holes(beside([0, 0], [35, 0], [0, 45]), 30),
      // Two on the left and one right across: no direction shows all of them.
      'on both sides': holes([normalize([-1, 0.2, 0]), normalize([-1, -0.2, 0]), [1, 0, 0]], 14),
      'overlapping': holes(beside([0, 0], [9, 0], [18, 0]), 14),
    };
    for (const [name, cut] of Object.entries(cases)) {
      const { outer, inner, areaMm2 } = await measured(skull, cut);
      right(outer, `${name}, outside`);
      right(inner, `${name}, inside`);
      if (name === 'one of 14 mm') expect(areaMm2 / 100).toBeCloseTo(1.54, 2);
    }
  });

  it('counts only the bone that a cut opens, not what is open already', async () => {
    const first = await openLayer(skull, sawn(50, 2, side));
    // Beside the first opening and partly in it, and all around it.
    const [next] = onSphere([[30, 0]], 85, side).normals;
    for (const [cut, name] of [[sawn(50, 2, next), 'beside'], [sawn(60, 2, side), 'around']] as const) {
      const { outer, inner, panelAreaMm2 } = await measured(first.rest, cut);
      right(outer, `${name}, outside`);
      right(inner, `${name}, inside`);
      // The outline itself encloses what it encloses.
      expect(panelAreaMm2 / capArea(85, (name === 'beside' ? 25 : 30) / 85)).toBeCloseTo(1, 2);
    }
    const second = await openLayer(first.rest, sawn(50, 2, next));
    expect((first.innerAreaMm2 + second.innerAreaMm2) / 100).toBeCloseTo(30.7, 0);
  });

  it('leaves alone what lies below an earlier opening', async () => {
    const axis: Vec3 = [1, 0, 0];
    const within = (mesh: MeshData): Promise<MeshData> => booleanMeshes(mesh, box([70, 30, 30], 1, [40, 0, 0]), 'intersect');
    const first = (await openLayer(skull, sawn(50, 2, axis))).rest;
    const enlarged = await openLayer(first, sawn(68, 2, axis));
    expect(enlarged.deeperMm2).toBe(0);
    const plate = (deep: number): Promise<MeshData> => booleanMeshes(shell(85 - deep, 82 - deep), box([60, 44, 44], 4, [85, 0, 0]), 'intersect');
    const shelf = (deep: number): Promise<MeshData> => booleanMeshes(skull, box([4, 60, 20], 4, [83 - deep, -25, 0]), 'union');
    const cases: [string, MeshData][] = [
      // Bone of its own, as deep as the orbital roof can lie below the vault, and bone that hangs on the inner table beside the opening
      ...(await Promise.all([10, 17].map(async (deep): Promise<[string, MeshData]> => [`a plate ${deep} mm deep`, mergeMeshes([first, await plate(deep)])]))),
      ...(await Promise.all([12, 15].map(async (deep): Promise<[string, MeshData]> => [`a shelf ${deep} mm deep`, (await openLayer(await shelf(deep), sawn(50, 2, axis))).rest]))),
    ];
    for (const [name, opened] of cases) {
      const next = await openLayer(opened, sawn(68, 2, axis));
      closed(next.rest);
      expect(next.areaMm2 / enlarged.areaMm2, name).toBeCloseTo(1, 2);
      expect(next.deeperMm2, name).toBeGreaterThan(400);
      const [before, after] = (await Promise.all([opened, next.rest].map(within))).map((part) => enclosedVolume(part)!);
      expect(before, name).toBeGreaterThan(1500);
      expect(after / before, name).toBeGreaterThan(0.9);
      // Without any bone at its own height the outline is not on the layer.
      await expect(openLayer(opened, sawn(24, 2, axis)), name).rejects.toMatchObject({ code: 'empty_result', message: expect.stringMatching(/does not lie on/) });
    }
    // So near that it counts as the far wall of an air cell under the bone beside the opening: there it goes with the bone, in one cut.
    const near = await openLayer(mergeMeshes([first, await plate(12)]), { ...sawn(68, 2, axis), gapMm: 8 });
    closed(near.rest);
    expect(near.areaMm2 / enlarged.areaMm2).toBeCloseTo(1, 2);
    // What a drill has left of the bone itself belongs to it.
    const thinned = await subtractTools(skull, [{ kind: 'frustum', a: [120, 0, 0], b: [81, 0, 0], radiusA: 12, radiusB: 12 }]);
    const { rest } = await openLayer(thinned.mesh, sawn(68, 2, axis));
    await expect(within(rest).then((part) => enclosedVolume(part))).rejects.toMatchObject({ code: 'empty_result' });
  }, 60_000);

  it('does not take the wall of an earlier cut for the surface of the bone', async () => {
    // The walls of a burr hole are parallel, those of a craniotomy are not: seen from the point below the outline, one of the two stands in the light.
    const around = await measured((await openLayer(skull, drilled(side, 20))).rest, sawn(60, 2, side));
    right(around.outer, 'craniotomy around a burr hole, outside');
    right(around.inner, 'craniotomy around a burr hole, inside');

    // On the edge of a craniotomy, through which other bone can be seen far below.
    const [edge] = onSphere([[29, 0]], 85, side).normals;
    const opened = mergeMeshes([(await openLayer(skull, sawn(50, 2, side))).rest, shell(40, 34, 10)]);
    const beside = await measured(opened, drilled(edge, 14));
    right(beside.outer, 'burr hole on the edge, outside');
    right(beside.inner, 'burr hole on the edge, inside');
    expect(beside.areaMm2 / (Math.PI * 49)).toBeLessThan(0.8);
  });

  describe('that is thicker than the cut may be deep', () => {
    it('opens nothing on the inner surface when the cut ends in the bone', async () => {
      const thick = shell(85, 75);
      const cuts: Record<string, LayerCut> = { 'one burr hole': drilled(side, 14), 'a circle': sawn(50, 2, side), 'a circle with burr holes': sawn(50, 2, side, 2) };
      for (const [name, cut] of Object.entries(cuts)) {
        const through = await openLayer(thick, cut);
        const blind = await openLayer(thick, { ...cut, maxDepthMm: 5 });
        // The inner table is whole, as deep as the outer one is open.
        expect(surface(blind.rest, (radius) => radius < 75.1) / surface(thick, (radius) => radius < 75.1), name).toBeCloseTo(1, 6);
        expect(blind.innerAreaMm2, name).toBe(0);
        expect(blind.areaMm2 / through.areaMm2, name).toBeCloseTo(1, 3);
        expect(through.innerAreaMm2, name).toBeGreaterThan(140);
      }
    });

    it('opens the inner surface where the bone is thin enough, and only there', async () => {
      // Bone of 7 mm on one side of the outline and 13 mm on the other. It is nowhere thinner than 1 mm.
      const across = normalize(cross([0, 0, 1], side));
      const middle = scale(across, 9);
      const cavity = flipped(icosphere(75, 40));
      const uneven = mergeMeshes([icosphere(85, 40), { positions: cavity.positions.map((v, i) => v + middle[i % 3]), indices: cavity.indices }]);
      const within = (radius: number) => radius < 75.05;
      const next = (mm: number) => onSphere([[mm, 0]], 85, side).normals[0];
      const holes: LayerCut = { ...drilled(side, 14), points: [-20, 0, 20].map((mm) => scale(next(mm), 85)), normals: [-20, 0, 20].map(next), burrHoles: [-20, 0, 20].map((mm) => ({ center: scale(next(mm), 85), normal: next(mm), radiusMm: 7 })) };
      for (const [cut, name] of [[sawn(60, 2, side, 2), 'bone flap'], [holes, 'burr holes']] as const) {
        const opening = await openLayer(uneven, { ...cut, maxDepthMm: 9.4 });
        const lost = surface(uneven, within, middle) - surface(opening.rest, within, middle);
        const whole = (await openLayer(uneven, cut)).innerAreaMm2;
        expect(lost / whole, name).toBeGreaterThan(0.2);
        expect(lost / whole, name).toBeLessThan(0.8);
        expect(opening.innerAreaMm2 / lost, name).toBeGreaterThan(0.95);
        expect(opening.innerAreaMm2 / lost, name).toBeLessThan(1.05);
      }
    });
  });

  it('cuts a ridge between two openings of which nothing but steep sides is left', async () => {
    // 4 mm wide at its foot and 11 mm high, seen from below.
    const corners = [-30, 30].flatMap((z): Vec3[] => [[74, -1.5, z], [74, 2.5, z], [85, 0.5, z]]);
    const ridge: MeshData = { positions: Float32Array.from(corners.flat()), indices: Uint32Array.from([0, 1, 2, 3, 5, 4, 0, 3, 4, 0, 4, 1, 1, 4, 5, 1, 5, 2, 2, 5, 3, 2, 3, 0]) };
    closed(ridge);
    const outline = onSphere(openingOutline('circle', 20, 20), 85, [1, 0, 0]);
    const opening = await openLayer(ridge, { ...outline, slits: [{ points: outline.points, closed: true, widthMm: 2 }], panels: [{ line: outline.points, hinged: false }], burrHoles: [], ...layer });
    closed(opening.rest);
    expect(opening.pieces).toHaveLength(1);
    expect(enclosedVolume(opening.rest)! + opening.pieces[0].volumeMm3 + opening.lostMm3).toBeCloseTo(enclosedVolume(ridge)!, 1);
    for (const value of [opening.areaMm2, opening.innerAreaMm2, opening.panelAreaMm2, opening.thicknessMm]) expect(value).toBeGreaterThan(0);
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

    it('makes a cut that is asked for unless the line is open only where nothing has opened the layer along it', async () => {
      const scalp = shell(92, 86, 20);
      const limits = { burrHoles: [], gapMm: 2, maxDepthMm: 30 };
      const flap: LayerCut = { ...line, slits: [{ ...slit, unlessOpen: 'mostly' }], panels: [panel], ...limits };
      const once = await openLayer(scalp, { ...line, slits: [slit], panels: [panel], ...limits });
      expect(once.slits).toBe(1);
      const cut = await openLayer(scalp, { ...line, slits: [slit], panels: [], ...limits });
      const later = await openLayer(cut.rest, flap);
      expect(later.slits).toBe(0);
      expect(later.lostMm3).toBeLessThan(1);
      // Where the last third of the line is still closed, that is cut, and only that counts.
      const begun = await openLayer(scalp, { ...line, slits: [{ ...slit, points: line.points.slice(0, Math.round(line.points.length * 0.7)) }], panels: [], ...limits });
      const made = (skin: MeshData, unlessOpen: 'mostly' | 'throughout') => openLayer(skin, { ...line, slits: [{ ...slit, unlessOpen }], panels: [], ...limits });
      expect((await made(cut.rest, 'throughout')).slits).toBe(0);
      for (const unlessOpen of ['mostly', 'throughout'] as const) {
        const rest = await made(begun.rest, unlessOpen);
        expect(rest.slits, unlessOpen).toBe(1);
        expect((rest.cutMm + begun.cutMm) / once.cutMm, unlessOpen).toBeCloseTo(1, 1);
        expect(rest.lostMm3 / once.lostMm3, unlessOpen).toBeLessThan(0.35);
      }
      // On skin that is closed, and where another cut, 4 mm wide, only crosses the line of 189 mm twice.
      const crossing = onSphere(Array.from({ length: 25 }, (_, i): [number, number] => [i * 5 - 60, 0]), 92, side);
      const crossed = await openLayer(scalp, { ...crossing, slits: [{ points: crossing.points, closed: false, widthMm: 4 }], panels: [], ...limits });
      for (const [skin, share] of [[scalp, 1], [crossed.rest, 1 - 8 / 189]] as const) {
        const alone = await openLayer(skin, flap);
        expect(alone.slits).toBe(1);
        expect(alone.lostMm3 / once.lostMm3).toBeCloseTo(share, 2);
        closed(alone.pieces[0].mesh);
      }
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

    it('knows the line for open on a large head that is flat at the temple and filled, without a skull inside', async () => {
      // 150 x 190 x 220 mm. The point below the outline from which the skin is measured lies more than 120 mm deep.
      const axes: Vec3 = [75, 95, 110];
      const round = icosphere(1, 48);
      const head: MeshData = { positions: round.positions.map((v, i) => v * axes[i % 3]), indices: round.indices };
      const points = Array.from({ length: 120 }, (_, i): Vec3 => {
        const a = ((-50 + (280 * i) / 119) * Math.PI) / 180;
        const [y, z] = [Math.cos(a) * 50, Math.sin(a) * 50];
        return [75 * Math.sqrt(1 - (y / 95) ** 2 - (z / 110) ** 2), y, z];
      });
      const temple = { points, normals: points.map((p) => normalize([p[0] / 75 ** 2, p[1] / 95 ** 2, p[2] / 110 ** 2])) };
      expect(chartFor(temple.points, temple.normals).radius).toBeGreaterThan(122);
      const blade = { points, closed: false, widthMm: 1.5 };
      const base = { line: points, hinged: true };
      const limits = { burrHoles: [], gapMm: 2, maxDepthMm: 30 };
      const once = await openLayer(head, { ...temple, slits: [blade], panels: [base], ...limits });
      const cut = await openLayer(head, { ...temple, slits: [blade], panels: [], ...limits });
      const later = await openLayer(cut.rest, { ...temple, slits: [{ ...blade, unlessOpen: 'mostly' }], panels: [base], ...limits });
      expect(later.slits).toBe(0);
      expect(later.lostMm3).toBeLessThan(1);
      closed(later.rest);
      closed(later.pieces[0].mesh);
      // The same flap as in one go, down to 30 mm and not to twice that along the line.
      expect(later.pieces[0].volumeMm3 / once.pieces[0].volumeMm3).toBeCloseTo(1, 2);
      expect(later.panelAreaMm2 / once.panelAreaMm2).toBeCloseTo(1, 2);
      expect(later.thicknessMm).toBeCloseTo(once.thicknessMm, 1);
      // A blade that is drawn along the open line all the same finds nothing to take away.
      const again = await openLayer(cut.rest, { ...temple, slits: [blade], panels: [base], ...limits });
      expect(again.lostMm3).toBeLessThan(5);
    });
  });

  it('frees all of a flap whose base lies far from the line, as the forehead from a bicoronal incision', async () => {
    // A long head. The incision runs from ear to ear over its top, and the base of the flap between the same points 60 degrees further forward.
    const axes: Vec3 = [70, 105, 90];
    const oval = (m: MeshData): MeshData => ({ positions: m.positions.map((v, i) => (v * axes[i % 3]) / 90), indices: m.indices });
    const level = (p: Vec3) => Math.hypot(p[0] / axes[0], p[1] / axes[1], p[2] / axes[2]);
    const scalp = mergeMeshes([oval(icosphere(90, 30)), flipped(oval(icosphere(84, 30)))]);
    const over = (tilt: number): Vec3[] => Array.from({ length: 61 }, (_, i) => {
      const a = ((i * 3 - 90) * Math.PI) / 180;
      const d: Vec3 = [Math.sin(a), Math.cos(a) * Math.sin(tilt), Math.cos(a) * Math.cos(tilt)];
      return scale(d, 1 / level(d));
    });
    const [line, base] = [over(0), over(Math.PI / 3)];
    const { positions: p, indices: t } = scalp;
    let between = 0;
    for (let i = 0; i < t.length; i += 3) {
      const [a, b, c] = [0, 1, 2].map((k): Vec3 => [p[t[i + k] * 3], p[t[i + k] * 3 + 1], p[t[i + k] * 3 + 2]]);
      const middle = scale(add(add(a, b), c), 1 / 3);
      if (level(middle) > 0.97 && middle[1] > 0 && middle[1] * Math.cos(Math.PI / 3) < middle[2] * Math.sin(Math.PI / 3)) between += Math.hypot(...cross(sub(b, a), sub(c, a))) / 2;
    }

    const cut: LayerCut = {
      points: line, normals: line.map((q) => normalize([q[0] / axes[0] ** 2, q[1] / axes[1] ** 2, q[2] / axes[2] ** 2])),
      slits: [{ points: line, closed: false, widthMm: 1.5 }], panels: [{ line, closing: base.slice(1, -1).reverse(), hinged: true }], burrHoles: [], ...layer,
    };
    const { pieces, panelAreaMm2 } = await openLayer(scalp, cut);
    expect(panelAreaMm2 / between).toBeCloseTo(1, 1);
    // The inner surface of the scalp is smaller by about as much as the edges of the flap add.
    expect(surfaceArea(pieces[0].mesh) / (2 * between)).toBeCloseTo(1, 1);

    // A small muscle under the line is cut as well, however little of the flap it takes up.
    const muscle = transformMesh(icosphere(10, 8), translation(line[12]));
    expect((await openLayer(muscle, cut)).pieces[0].volumeMm3 / enclosedVolume(muscle)!).toBeCloseTo(0.5, 1);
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
    const { rest, pieces, hollowed, lostMm3, thicknessMm, areaMm2 } = await openLayer(sac, cut);
    expect(hollowed).toBe(true);
    closed(rest);
    // Loose pieces as an automatic segmentation leaves them: two are thinner than two walls and stay as they are, a third is hollow
    const beside = (size: Vec3, across: number): MeshData => {
      const at: Vec3 = [0, 0, 0];
      at[x] = across;
      at[axis] = 60;
      return box(size, 4, at);
    };
    const thin = [beside([3.2, 3.2, 0.4], 12), beside([0.3, 3.6, 1.8], -12)];
    const loose = await openLayer(mergeMeshes([sac, ...thin, beside([3, 3, 3], 20)]), cut);
    closed(loose.rest);
    expect(loose.pieces.map((piece) => piece.volumeMm3)).toEqual(pieces.map((piece) => expect.closeTo(piece.volumeMm3, 2)));
    expect(enclosedVolume(loose.rest)! - enclosedVolume(rest)!).toBeCloseTo(3.2 * 3.2 * 0.4 + 0.3 * 3.6 * 1.8 + 27 - 8, 1);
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
    const moved = (mm: number): LayerCut => {
      const along = (points: Vec3[]) => points.map((q) => q.with(axis, q[axis] + mm) as Vec3);
      return { ...cut, points: along(cut.points), slits: cut.slits.map((slit) => ({ ...slit, points: along(slit.points) })), panels: cut.panels.map((panel) => ({ ...panel, line: along(panel.line) })) };
    };
    const again = await openLayer(rest, moved(-40));
    expect(again.hollowed).toBe(false);
    closed(again.rest);
    expect(again.pieces[0].volumeMm3).toBeCloseTo(pieces[0].volumeMm3, 0);
    // One that lies over the first for 10 of its 30 mm opens the rest, and not the opposite wall below the first.
    const longer = await openLayer(rest, moved(20));
    const opposite = ({ positions: p }: MeshData) => Array.from({ length: p.length / 3 }, (_, i) => [p[i * 3], p[i * 3 + 1], p[i * 3 + 2]]).filter((q) => q[y] < -2).map((q) => q.map((v) => v.toFixed(2)).join()).sort();
    closed(longer.rest);
    expect(longer.areaMm2 / areaMm2).toBeCloseTo(20 / 30, 1);
    expect(opposite(longer.rest)).toEqual(opposite(rest));
  });

  it('says when the line misses the structure', async () => {
    const outline = onSphere(openingOutline('circle', 30, 30), 150, side);
    await expect(openLayer(skull, { ...outline, slits: [], panels: [{ line: outline.points, hinged: false }], burrHoles: [], ...layer }, 'Skull')).rejects.toThrow(/Skull/);
    // Near the edge of an opening, but inside it.
    const opened = (await openLayer(skull, sawn(50, 2, side))).rest;
    const [within] = onSphere([[18, 0]], 85, side).normals;
    await expect(openLayer(opened, drilled(within, 14), 'Skull')).rejects.toThrow('A burr hole does not meet the bone.');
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
  it('leaves what earlier cuts have separated from the base, and takes both halves that hang on it', async () => {
    // A T: cut across at z = 20 and from there down to the lower edge. The cuff above it has a cavity.
    const halves = [-1, 1].map((side) => box([10, 29.25, 54.25], 12, [0, side * 15.375, -7.875]));
    const hole = box([4, 4, 4], 2, [0, 10, 28]);
    const cuff = [box([10, 60, 14.25], 12, [0, 0, 27.875]), { positions: hole.positions, indices: hole.indices.map((_, i, all) => all[i - (i % 3) + [0, 2, 1][i % 3]]) }];
    const along = (n: number, at: (t: number) => Vec3) => ({ line: Array.from({ length: n }, (_, i) => at(i / (n - 1))), widthMm: 1.5 });
    const cuts = [along(31, (t) => [5, -30 + 60 * t, 20]), along(28, (t) => [5, 0, 20 - 55 * t])];
    const across = { hinge: [[5, -30, -10], [5, 30, -10]] as [Vec3, Vec3], outward: [1, 0, 0] as Vec3, free: [0, 0, 1] as Vec3 };
    const { rest, flap, volumeMm3 } = await detachAbove(mergeMeshes([...halves, ...cuff]), { ...across, cuts });
    closed(rest);
    closed(flap);
    expect(volumeMm3).toBeCloseTo(10 * 58.5 * 29.25, 0);
    expect(boundsOf(flap).max[2]).toBeCloseTo(19.25, 3);
    expect(enclosedVolume(rest)!).toBeCloseTo(10 * 58.5 * 25 + 10 * 60 * 14.25 - 64, 0);
    // Cut together with the skin, whose surface lies 12 mm above: the normals lead down to the muscle.
    const onSkin = cuts.map((c) => ({ ...c, line: c.line.map(([, y, z]): Vec3 => [17, y, z]), normals: c.line.map((): Vec3 => [1, 0, 0]) }));
    const alike = await detachAbove(mergeMeshes([...halves, ...cuff]), { ...across, cuts: onSkin });
    expect([alike.volumeMm3, alike.apart]).toEqual([volumeMm3, true]);
    // A cuff of a quarter of a millimeter is one as well, less than a hundredth of what is turned back.
    const narrow = await detachAbove(mergeMeshes([...halves, box([10, 60, 0.25], 12, [0, 0, 20.875])]), { ...across, cuts });
    expect(narrow.volumeMm3).toBeCloseTo(volumeMm3, 0);
    expect(narrow.apart).toBe(true);
    // Pieces that no cut has separated belong together.
    expect((await detachAbove(mergeMeshes([...halves, ...cuff]), across)).volumeMm3).toBeCloseTo(10 * 58.5 * 29.25 + 10 * 60 * 14.25 - 64, 0);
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

  it('measures the rim from the outside where parts of the structure overlap', async () => {
    // 30 x 20 x 20 mm in two parts that share 10 mm of its length: within a rim of 3 mm lie 24 x 14 x 14 mm
    const halves = mergeMeshes([box([20, 20, 20]), box([20, 20, 20], 1, [10, 0, 0])]);
    const { mesh, removedMm3, core } = await debulk(halves, 3);
    closed(mesh);
    expect(removedMm3 / (24 * 14 * 14)).toBeCloseTo(1, 1);
    expect(removedMm3).toBeCloseTo(enclosedVolume(core)!, 1);
    expect(removedMm3 + enclosedVolume(mesh)!).toBeCloseTo(12_000, 1);
  });

  it('names what was taken out before and does not fit what is left, however little that was moved', async () => {
    // 32 x 20 x 20 mm
    const first = await debulk(transformMesh(icosphere(10, 12), [1.6, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]), 6, [], 1.5);
    const again = (matrix: number[]) => debulk(transformMesh(first.mesh, matrix), 2, [first.core], 1.5);
    const [cos, sin] = [Math.cos(Math.PI / 60), Math.sin(Math.PI / 60)];
    const unmoved = await again([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
    expect(unmoved.apart).toEqual([]);
    for (const matrix of [...[0.15, 0.5, 9].map((mm) => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, mm, 0, 0, 1]), [cos, sin, 0, 0, -sin, cos, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]]) {
      const moved = await again(matrix);
      expect(moved.apart, String(matrix)).toEqual([0]);
      expect(enclosedVolume(moved.mesh)! / enclosedVolume(unmoved.mesh)!, String(matrix)).toBeGreaterThan(1.02);
      // Moved together with it, it fits.
      expect((await debulk(moved.mesh, 1, [transformMesh(first.core, matrix), moved.core], 1.5)).apart, String(matrix)).toEqual([]);
    }
  });
});

describe('a small remnant of a tumor', () => {
  it('fits its cavity as long as it was not moved, although its wall is a small part of that of the cavity', async () => {
    // The uppermost 3 mm of a ball with a radius of 20 mm
    const { front: cap, back: taken } = await splitByPlane(icosphere(20, 30), { normal: [0, 0, 1], constant: -17 });
    expect(enclosedVolume(cap)! / 1000).toBeCloseTo(0.53, 1);
    expect(surfaceArea(cap) * 0.5).toBeLessThan(surfaceArea(taken) * 0.1);
    expect((await debulk(cap, 0.8, [taken])).apart).toEqual([]);
    for (const mm of [-2, -0.4, -0.15, 0.15, 0.4, 2]) expect((await debulk(transformMesh(cap, translation([0, 0, mm])), 0.8, [taken])).apart, `${mm}`).toEqual([0]);
  });
});

describe('a tumor that was aspirated in several places', () => {
  it('is left with the rim that was chosen where these places run into each other', async () => {
    const strokes: [Vec3, Vec3][] = [[[-8, -2, 3], [4, 5, -6]], [[6, -4, 2], [-3, 6, 4]], [[0, 7, -3], [2, -8, 5]], [[-4, 0, -7], [7, 2, 6]]];
    let left = icosphere(20, 24);
    const taken: MeshData[] = [];
    for (const [a, b] of strokes) {
      const [part] = (await removeTools([left], [{ kind: 'capsule', a, b, radius: 5 }])).parts as { mesh: MeshData; removed: MeshData }[];
      taken.push(part.removed);
      left = part.mesh;
    }
    /** What lies in the outer `rimMm` of the ball and in none of the strokes, counted */
    const expected = (rimMm: number): number => {
      let count = 0;
      for (let x = -19.6; x < 20; x += 0.8) for (let y = -19.6; y < 20; y += 0.8) for (let z = -19.6; z < 20; z += 0.8) {
        const r = Math.hypot(x, y, z);
        if (r < 20 && r > 20 - rimMm && strokes.every((stroke) => nearestOnPath(stroke, [x, y, z]).distance > 5)) count++;
      }
      return count * 0.8 ** 3;
    };
    let cavity = mergeMeshes(taken);
    for (const rimMm of [5, 2]) {
      const { mesh, core, apart } = await debulk(left, rimMm, [cavity]);
      expect(apart, `${rimMm} mm`).toEqual([]);
      expect(enclosedVolume(mesh)! / expected(rimMm), `${rimMm} mm`).toBeCloseTo(1, 1);
      left = mesh;
      cavity = mergeMeshes([cavity, core]);
    }
  });
});

describe('the rim of a tumor in two parts that touch', () => {
  // A rim of 15 mm around a core of 9 mm that fills it: one tumor, in which the wall between both is no outside
  const ring = mergeMeshes([icosphere(15, 24), flipped(icosphere(9, 16))]);
  const ball = (radius: number) => (4 / 3) * Math.PI * radius ** 3;

  it('is measured from the outside, also when it is hollowed out further', async () => {
    // Surfaces that were built from two masks side by side do not touch everywhere
    for (const [coreMm, rimMm] of [[9, 2], [9, 5], [8.85, 3]] as const) {
      const both = mergeMeshes([ring, icosphere(coreMm, 16)]);
      const { mesh, removedMm3, core } = await debulk(both, rimMm);
      expect(checkSolidity(mesh).problem).toBeNull();
      expect(removedMm3 / ball(15 - rimMm), `core of ${coreMm} mm, rim of ${rimMm} mm`).toBeCloseTo(1, 1);
      expect(removedMm3 + measureMesh(mesh).volumeMm3!).toBeCloseTo(measureMesh(both).volumeMm3!, 0);
      if (rimMm !== 5) continue;
      const further = await debulk(mesh, 2, [core]);
      expect((removedMm3 + further.removedMm3) / ball(13)).toBeCloseTo(1, 1);
    }
  });
  it('is measured from both sides of a wall that has a gap behind it', async () => {
    // A core of 8 mm leaves a gap of 1 mm, so the walls on both sides of it are outside
    const apart = await debulk(mergeMeshes([ring, icosphere(8, 16)]), 2);
    expect(apart.removedMm3 / (ball(13) - ball(11) + ball(6))).toBeCloseTo(1, 1);
  });
  it('leaves nothing behind that lies deeper, also beside a cleft as narrow as the gap between two parts', async () => {
    // 40 x 30 x 30 mm with a cavity elsewhere, and a cleft of 0.3 mm from the top to the middle
    const split = await booleanMeshes(box([40, 30, 30], 8), box([0.3, 40, 20], 1, [0, 0, 10]), 'subtract');
    const whole = mergeMeshes([split, flipped(icosphere(3, 5, [12, 0, -3]))]);
    const { mesh, removedMm3 } = await debulk(whole, 4);
    expect(checkSolidity(mesh).problem).toBeNull();
    expect(removedMm3).toBeLessThan(32 * 22 * 22 - ball(7));
    const [before, left, near] = [new TriangleTree(whole), new TriangleTree(mesh), new NearestPoint()];
    const [behind, deep]: Vec3[][] = [[], []];
    for (let x = -19; x < 20; x += 1.3) for (let y = -14; y < 15; y += 1.3) for (let z = -14; z < 15; z += 1.3) {
      if (windingNumber(before, x, y, z) < 1 || before.nearest(x, y, z, near).squaredDistance < 4.6 ** 2) continue;
      deep.push([x, y, z]);
      if (windingNumber(left, x, y, z) > 0) behind.push([x, y, z]);
    }
    expect(deep.length).toBeGreaterThan(3000);
    expect(behind).toEqual([]);
  });
});

describe('a structure with a cavity that reaches out of it', () => {
  it('loses as much as one that is open there, and is not opened', async () => {
    const [outer, inner] = [icosphere(40, 16), icosphere(33, 16, [7.3, 0, 0])];
    const reaching = mergeMeshes([outer, flipped(inner)]);
    const open = await booleanMeshes(outer, inner, 'subtract');
    const at: Vec3 = [-40, 0, 0];
    const layers = { points: [at], normals: [[-1, 0, 0] as Vec3], slits: [], panels: [], burrHoles: [{ center: at, normal: [-1, 0, 0] as Vec3, radiusMm: 6 }], ...layer };
    const [hole, holeInOpen] = [await openLayer(reaching, layers), await openLayer(open, layers)];
    expect(hole.lostMm3 / holeInOpen.lostMm3).toBeCloseTo(1, 2);
    expect(hole.areaMm2 / holeInOpen.areaMm2).toBeCloseTo(1, 4);
    const way = { path: [[-45, 0, 0], [0, 0, 0]] as Vec3[], entryRadiusMm: 5, targetRadiusMm: 5, channelMm: 4, influence: 3, cut: true };
    const [channel, channelInOpen] = [await retractTissue(reaching, way), await retractTissue(open, way)];
    expect(channel.channelMm3 / channelInOpen.channelMm3).toBeCloseTo(1, 2);
    const [core, coreOfOpen] = [await debulk(reaching, 2, [], 3), await debulk(open, 2, [], 3)];
    expect(core.removedMm3 / coreOfOpen.removedMm3).toBeCloseTo(1, 2);
    // The thin place on the other side is as it was
    const walls = ({ positions, indices }: MeshData) => Array.from({ length: indices.length / 3 }, (_, t) => [0, 1, 2].every((k) => positions[3 * indices[3 * t + k]] > 38)).filter(Boolean).length;
    for (const { rest } of [{ rest: hole.rest }, { rest: channel.mesh }, { rest: core.mesh }]) expect(walls(rest)).toBe(walls(reaching));
    expect(walls(hole.rest)).toBeGreaterThan(walls(holeInOpen.rest));
  });

  it('loses as much at the thin place, also after a hole elsewhere has joined both walls', async () => {
    const [outer, inner] = [icosphere(85, 24), icosphere(75, 24, [0, 0, 10.3])];
    const bore: ToolSolid = { kind: 'capsule', a: [95, 0, 0], b: [60, 0, 0], radius: 7 };
    const [passed, open] = [(await subtractTools(mergeMeshes([outer, flipped(inner)]), [bore])).mesh, (await subtractTools(await booleanMeshes(outer, inner, 'subtract'), [bore])).mesh];
    const ball: ToolSolid = { kind: 'capsule', a: [0, 0, 85], b: [0, 0, 85], radius: 30 };
    expect((await subtractTools(passed, [ball])).removedMm3).toBeCloseTo((await subtractTools(open, [ball])).removedMm3, 1);
    const [part, partOfOpen] = [(await removeTools([passed], [ball])).parts[0], (await removeTools([open], [ball])).parts[0]] as { removed: MeshData; removedMm3: number }[];
    expect(part.removedMm3).toBeCloseTo(partOfOpen.removedMm3, 1);
    closed(part.removed);
    expect(enclosedVolume(part.removed)!).toBeCloseTo(partOfOpen.removedMm3, 1);
    // A flap of bone is there only at its edge
    const circle = onSphere(openingOutline('circle', 80, 80), 85, normalize([1e-3, 0, 1]));
    const cut: LayerCut = { ...circle, slits: [{ points: circle.points, closed: true, widthMm: 2 }], panels: [{ line: circle.points, hinged: false }], burrHoles: [], ...layer, crumbMm3: 0.5 };
    const [flap, flapOfOpen] = [await openLayer(passed, cut), await openLayer(open, cut)];
    expect(flapOfOpen.pieces[0].volumeMm3).toBeGreaterThan(1000);
    expect(flap.pieces[0].volumeMm3 / flapOfOpen.pieces[0].volumeMm3).toBeCloseTo(1, 2);
    expect(flap.lostMm3 / flapOfOpen.lostMm3).toBeCloseTo(1, 2);
    closed(flap.pieces[0].mesh);
    expect(enclosedVolume(flap.pieces[0].mesh)!).toBeCloseTo(flap.pieces[0].volumeMm3, 1);
  });
});

describe('a skull whose inner wall lies outside of the outer one in a place', () => {
  /** Moved up by this much more than the bone is thick */
  const parts = (out: number) => [icosphere(85, 16), icosphere(75, 16, scale(side, 10 + out))];
  const circle = (mm: number, axis: Vec3): LayerCut => {
    const { points, normals } = onSphere(openingOutline('circle', mm, mm), 85, axis);
    return { points, normals, slits: [{ points, closed: true, widthMm: 2 }], panels: [{ line: points, hinged: false }], burrHoles: [], ...layer };
  };
  const expectSolid = (mesh: MeshData, mm3: number, what: string): void => {
    expect(checkSolidity(mesh).problem, what).toBeNull();
    expect(Math.abs(enclosedVolume(mesh)! - mm3), what).toBeLessThan(Math.max(1, mm3 * 3e-4));
  };

  it('gives a flap only of bone that is there', async () => {
    const wide = circle(80, side);
    const beside = circle(40, normalize(add(side, scale(cross([0, 0, 1], side), 0.5))));
    for (const [out, cut, reaches] of [[0.3, wide, true], [2, wide, false], [2, beside, true]] as const) {
      const [outer, inner] = parts(out);
      const skull = mergeMeshes([outer, flipped(inner)]);
      if (!reaches) {
        await expect(openLayer(skull, cut, 'Skull')).rejects.toThrow('does not reach Skull.');
        continue;
      }
      const open = await openLayer(await booleanMeshes(outer, inner, 'subtract'), cut, 'Skull');
      const { rest, pieces: [piece], lostMm3 } = await openLayer(skull, cut, 'Skull');
      const right = open.pieces[0].volumeMm3;
      expect(Math.abs(piece.volumeMm3 - right), `${out}`).toBeLessThan(Math.max(1, right * 0.01));
      expect(Math.abs(lostMm3 - open.lostMm3), `${out}`).toBeLessThan(Math.max(1, open.lostMm3 * 0.01));
      expectSolid(piece.mesh, piece.volumeMm3, `${out}, flap`);
      expectSolid(rest, signedVolume(open.rest), `${out}, rest`);
    }
  });

  it('loses nothing to a tool, a corridor or a debulking that is not there', async () => {
    for (const out of [0.3, 2]) {
      const [outer, inner] = parts(out);
      const skull = mergeMeshes([outer, flipped(inner)]);
      const open = await booleanMeshes(outer, inner, 'subtract');
      const [there, near]: ToolSolid[] = [0, 0.45].map((aside) => ({ kind: 'mesh', mesh: icosphere(20, 10, scale(normalize(add(side, scale(cross([0, 0, 1], side), aside))), 85)) }));
      const [cuts, right] = [await removeTools([skull], [there]), await removeTools([open], [there])];
      const [cut, same] = [(await removeTools([skull], [near])).parts[0], (await removeTools([open], [near])).parts[0]];
      if (out > 1) expect([cuts.parts[0], right.parts[0]]).toEqual(['untouched', 'untouched']);
      expect(Math.abs(cuts.totalMm3 - right.totalMm3)).toBeLessThan(0.5);
      if (typeof cut === 'string' || typeof same === 'string') throw new Error(`${out}`);
      expect(Math.abs(cut.removedMm3 - same.removedMm3)).toBeLessThan(0.5);
      expectSolid(cut.mesh, signedVolume(same.mesh), `${out}, tool`);
      const way = { path: [scale(side, 95), scale(side, 60)], entryRadiusMm: 20, targetRadiusMm: 20, channelMm: 36, influence: 3, cut: true };
      if (out > 1) await expect(retractTissue(skull, way)).rejects.toThrow('does not pass through');
      const [rim, rimOfOpen] = [await debulk(skull, 2, [], 4), await debulk(open, 2, [], 4)];
      expect(rim.removedMm3 / rimOfOpen.removedMm3).toBeCloseTo(1, 3);
      expectSolid(rim.mesh, signedVolume(rimOfOpen.mesh), `${out}, rim`);
    }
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
  it('stays in bone that has its cortical plates as parts of their own', () => {
    // 20 mm thick, with 3 mm of cortical bone on both sides
    const block = box([40, 20, 40], 4, [0, 10, 0]);
    const [near, far] = [box([40, 3, 40], 4, [0, 1.5, 0]), box([40, 3, 40], 4, [0, 18.5, 0])];
    for (const parts of [[block], [block, near], [block, far], [block, near, far]]) expect(screwFit([mergeMeshes(parts)], [0.3, 0, 0.2], [0.3, 16, 0.2], 2), `${parts.length} parts`).toMatchObject({ inBone: 1, breachMm: 0, loose: false });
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
