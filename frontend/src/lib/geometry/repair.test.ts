import { describe, expect, it } from 'vitest';
import { checkSolidity, signedVolume } from './audit';
import type { RepairReport } from './contract';
import { emptyMesh, type MeshData } from './mesh';
import { measureParts } from './outward';
import { mergeMeshes } from './parts';
import { repairMesh } from './repair';
import { demonstrationHead } from './testing/head';
import { inspect, solidProblems } from './testing/inspect';
import { box, brainlike, flipped, icosphere, randomizer, sheet, soup, torus, translated, tube, withoutFaces } from './testing/shapes';
import { weldExact } from './weld';

const nothing: RepairReport = {
  weldedVertices: 0, removedDegenerate: 0, removedDuplicateTriangles: 0, flippedTriangles: 0,
  resolvedNonManifoldEdges: 0, resolvedNonManifoldVertices: 0, filledHoles: 0, removedComponents: 0,
};
const append = (mesh: MeshData, points: number[], triangles: number[]): MeshData => ({
  positions: Float32Array.of(...mesh.positions, ...points),
  indices: Uint32Array.of(...mesh.indices, ...triangles),
});

describe('repairMesh', () => {
  it('leaves clean surfaces exactly as they are', () => {
    const cavity = mergeMeshes([icosphere(10, 8), flipped(icosphere(4, 5))]);
    for (const mesh of [brainlike(40, 20), torus(10, 3, 30, 20), cavity, withoutFaces(icosphere(10, 6), (t) => t < 30), sheet(10, 10, 5, 5)]) {
      const { mesh: result, report } = repairMesh(mesh);
      expect(report).toEqual(nothing);
      expect(inspect(result).area).toBeCloseTo(inspect(mesh).area, 3);
      expect(result.indices.length).toBe(mesh.indices.length);
    }
    expect(repairMesh(emptyMesh())).toEqual({ mesh: emptyMesh(), report: nothing });
  });
  it('joins loose triangles, also when their corners do not match exactly', () => {
    const ball = icosphere(10, 10);
    const random = randomizer(3);
    for (const noise of [0, 0.002]) {
      const loose = soup(ball);
      const { mesh, report } = repairMesh({ positions: loose.positions.map((x) => x + noise * (random() - 0.5)), indices: loose.indices }, { weldToleranceMm: 0.01 });
      expect(solidProblems(mesh)).toEqual([]);
      expect(mesh.positions.length).toBe(ball.positions.length);
      expect(report).toEqual({ ...nothing, weldedVertices: loose.positions.length / 3 - ball.positions.length / 3 });
      expect(signedVolume(mesh)).toBeCloseTo(signedVolume(ball), 0);
    }
  });
  it('turns triangles outwards but keeps cavities', () => {
    const random = randomizer(4);
    const mixed = brainlike(40, 12);
    let turned = 0;
    for (let c = 0; c < mixed.indices.length; c += 3) {
      if (random() < 0.7) continue;
      [mixed.indices[c + 1], mixed.indices[c + 2]] = [mixed.indices[c + 2], mixed.indices[c + 1]];
      turned++;
    }
    const { mesh, report } = repairMesh(mixed);
    expect(solidProblems(mesh)).toEqual([]);
    expect(report).toEqual({ ...nothing, flippedTriangles: turned });
    const ball = icosphere(10, 8);
    expect(repairMesh(flipped(ball)).report.flippedTriangles).toBe(1280);
    const inverted = flipped(mergeMeshes([ball, flipped(icosphere(4, 5))]));
    expect(signedVolume(repairMesh(inverted).mesh)).toBeCloseTo(signedVolume(ball) - signedVolume(icosphere(4, 5)), 1);
  });
  it('recognizes cavities when the walls have holes', () => {
    const near = (mesh: MeshData, direction: number): ((t: number) => boolean) => (t) => direction * mesh.positions[3 * mesh.indices[3 * t]] > 0.8 * Math.hypot(...mesh.positions.subarray(0, 3));
    const [outer, inner] = [icosphere(20, 12), icosphere(17, 12)];
    const walls = [[outer, inner], [withoutFaces(outer, near(outer, 1)), inner], [outer, withoutFaces(inner, near(inner, 1))], [withoutFaces(outer, near(outer, 1)), withoutFaces(inner, near(inner, -1))]];
    for (const [wall, lining] of walls) {
      const shell = mergeMeshes([wall, flipped(lining), icosphere(3, 4)]);
      expect(repairMesh(shell).report).toEqual(nothing);
      const { mesh, report } = repairMesh(flipped(shell));
      expect(report).toEqual({ ...nothing, flippedTriangles: shell.indices.length / 3 });
      expect(mesh).toEqual(repairMesh(shell).mesh);
    }
  });
  it('turns real anatomy as a whole, with its cavities and all loose pieces', () => {
    // folds that touch themselves leave pieces without a thickness, which have no inside
    const solids = (mesh: MeshData): number[] => [...measureParts(mesh).volume].filter((volume) => Math.abs(volume) > 0.01);
    for (const [key, surface] of demonstrationHead()) {
      const right = repairMesh(surface);
      const { mesh, report } = repairMesh(flipped(surface));
      expect(right.report.flippedTriangles, key).toBe(0);
      expect(report.flippedTriangles, key).toBeGreaterThan(0.998 * (surface.indices.length / 3));
      expect(mesh.indices.length, key).toBe(right.mesh.indices.length);
      const [turned, expected] = [solids(mesh), solids(right.mesh)];
      expect(turned.length, key).toBe(expected.length);
      turned.forEach((volume, i) => expect(volume, key).toBeCloseTo(expected[i], 3));
    }
  });
  it('separates what touches and removes what is there twice', () => {
    const cube = box([10, 10, 10], 3);
    const [face, edge, corner] = [[10, 0, 0], [10, 10, 0], [10, 10, 10]].map((offset) => repairMesh(mergeMeshes([cube, translated(cube, offset as [number, number, number])])));
    for (const { mesh } of [face, edge, corner]) {
      expect(solidProblems(mesh)).toEqual([]);
      expect(signedVolume(mesh)).toBeCloseTo(2000, 1);
    }
    const joined = repairMesh({ ...cube, indices: Uint32Array.of(...cube.indices, ...cube.indices.slice(0, 12)) });
    expect(joined.report).toEqual({ ...nothing, removedDuplicateTriangles: 4 });
    expect(solidProblems(joined.mesh)).toEqual([]);
    for (const second of [cube, flipped(cube)]) {
      const twice = repairMesh(mergeMeshes([cube, second]));
      expect(signedVolume(twice.mesh)).toBeCloseTo(1000, 1);
      expect(twice.report.removedDuplicateTriangles).toBe(cube.indices.length / 3);
    }
  });
  it('removes fins, flat triangles, dust and unused vertices', () => {
    const ball = icosphere(10, 8);
    const count = ball.positions.length / 3;
    const [a, b] = ball.indices;
    const messy = mergeMeshes([append(ball, [0, 0, 30, 5, 5, 5], [a, b, count, a, a, b]), icosphere(0.1, 2, [30, 0, 0])]);
    // an open piece counts as small when its area could not enclose the volume
    expect(inspect(repairMesh(messy, { removeComponentsBelowMm3: 1 }).mesh).boundaryEdges).toBe(3);
    const { mesh, report } = repairMesh(messy, { removeComponentsBelowMm3: 20 });
    expect(solidProblems(mesh)).toEqual([]);
    expect(signedVolume(mesh)).toBeCloseTo(signedVolume(ball), 2);
    expect(report.removedDegenerate).toBeGreaterThan(0);
    expect(report.removedComponents).toBeGreaterThan(0);
    expect(() => repairMesh(ball, { removeComponentsBelowMm3: 1e6 })).toThrow('part');
  });
  it('keeps a solid closed where two triangles lie back to back beside it', () => {
    const ball = icosphere(10, 8);
    // a pair that stands alone, as simplifying a thin place leaves it
    const pair = { positions: Float32Array.of(20, 0, 0, 22, 0, 0, 20, 1, 0), indices: Uint32Array.of(0, 1, 2, 0, 2, 1) };
    const panel = { fillHolesUpToPerimeterMm: 60, removeComponentsBelowMm3: 0 };
    const beside = mergeMeshes([ball, pair]);
    expect(repairMesh(beside, panel)).toEqual({ mesh: beside, report: nothing });
    // also when the surface has a hole, which is closed
    const holed = repairMesh(mergeMeshes([withoutFaces(ball, (t) => t === 0), pair]), panel);
    expect(holed.report).toEqual({ ...nothing, filledHoles: 1 });
    expect(checkSolidity(holed.mesh)).toEqual({ solid: true, problem: null });
    // in a surface that stays open one side is enough
    const open = repairMesh(mergeMeshes([tube(5, 20, 24, 20), pair]));
    expect(open.report).toEqual({ ...nothing, removedDuplicateTriangles: 1 });
  });
  it('keeps the surfaces of the demonstration closed, with their volume, and finds nothing the second time', () => {
    for (const [name, mesh] of demonstrationHead()) {
      const { mesh: repaired, report } = repairMesh(mesh, { fillHolesUpToPerimeterMm: 60, removeComponentsBelowMm3: 0 });
      expect(report.leftAsItWas, name).toBeUndefined();
      expect(checkSolidity(repaired), name).toEqual({ solid: true, problem: null });
      expect(signedVolume(repaired), name).toBeCloseTo(signedVolume(mesh), 0);
      expect(repairMesh(repaired, { fillHolesUpToPerimeterMm: 60 }).report, name).toEqual(nothing);
    }
  });
  it('opens no solid by taking away a wall on its corners, whichever way it faces', () => {
    const cube = weldExact(box([10, 10, 10]));
    for (const solid of [cube, flipped(cube)]) {
      // two such pairs on corners of the cube, one of them in its face
      const mesh = append(solid, [], [0, 1, 3, 0, 3, 1, 0, 1, 2, 0, 2, 1]);
      const { mesh: repaired, report } = repairMesh(mesh, { fillHolesUpToPerimeterMm: 60 });
      expect(checkSolidity(repaired)).toEqual({ solid: true, problem: null });
      expect(signedVolume(repaired)).toBeCloseTo(1000, 3);
      expect(report).toEqual({ ...nothing, removedDuplicateTriangles: 4, flippedTriangles: solid === cube ? 0 : 12 });
    }
  });
  it('removes solids that are there twice and keeps one of each, also with more walls on them', () => {
    const ball = icosphere(10, 8);
    const [a, b, c] = ball.indices;
    const both = mergeMeshes([append(ball, [], [a, b, c, a, c, b]), icosphere(5, 6, [30, 0, 0])]);
    const { mesh, report } = repairMesh(mergeMeshes([both, both]));
    expect(report).toEqual({ ...nothing, removedDuplicateTriangles: both.indices.length / 3 + 2 });
    expect(signedVolume(mesh)).toBeCloseTo(signedVolume(both), 2);
  });
  it('leaves a closed surface as it was when it would enclose something else, and says so', () => {
    const shell = mergeMeshes([icosphere(12, 6), flipped(icosphere(9, 5))]);
    // Of the two shells at one place only the cavities are equal. Without its own, one of them would fill that of the other.
    const beside = { positions: shell.positions.map((v, i) => (i < 30 ? v + 0.012 : v)), indices: shell.indices };
    const twice = mergeMeshes([shell, beside]);
    expect(repairMesh(twice, { fillHolesUpToPerimeterMm: 60 })).toEqual({ mesh: twice, report: { ...nothing, leftAsItWas: true } });
    // Only a part that is inside out is turned
    const small = icosphere(3, 3, [40, 0, 0]);
    const { mesh, report } = repairMesh(mergeMeshes([twice, flipped(small)]));
    expect(report).toEqual({ ...nothing, flippedTriangles: small.indices.length / 3, leftAsItWas: true });
    expect(signedVolume(mesh)).toBeCloseTo(signedVolume(twice) + signedVolume(small), 2);
  });
  it('closes holes up to a perimeter', () => {
    const open = tube(5, 20, 24, 20);
    expect(repairMesh(open).report.filledHoles).toBe(0);
    const { mesh, report } = repairMesh(open, { fillHolesUpToPerimeterMm: 40 });
    expect(report.filledHoles).toBe(2);
    expect(solidProblems(mesh)).toEqual([]);
    expect(repairMesh(open, { fillHolesUpToPerimeterMm: 20 }).report.filledHoles).toBe(0);
  });
  it('does only what is asked for', () => {
    const wrong = flipped(icosphere(10, 4));
    expect(repairMesh(wrong, { fixOrientation: false }).report).toEqual(nothing);
    const flat = append(icosphere(10, 4), [], [0, 1, 1]);
    expect(repairMesh(flat, { removeDegenerate: false, splitNonManifold: false }).mesh.indices.length).toBeGreaterThanOrEqual(960);
    expect(() => repairMesh(wrong, { weldToleranceMm: NaN })).toThrow('weld tolerance');
    expect(() => repairMesh(wrong, { fillHolesUpToPerimeterMm: -1 })).toThrow('perimeter');
  });

  it('makes manifold, consistent surfaces out of random damage, and a second run finds almost nothing', () => {
    const shapes = [box([10, 10, 10], 3), icosphere(8, 4), torus(8, 3, 14, 8), tube(4, 12, 10, 6), sheet(10, 10, 6, 6)];
    let unsettled = 0;
    for (let seed = 1; seed <= 150; seed++) {
      const random = randomizer(seed);
      const pick = (n: number): number => Math.floor(n * random());
      let mesh = shapes[pick(shapes.length)];
      if (random() < 0.4) mesh = mergeMeshes([mesh, translated(shapes[pick(shapes.length)], [pick(3) * 5, pick(3) * 5, pick(3) * 5])]);
      if (random() < 0.4) mesh = soup(mesh);
      const indices = Array.from(mesh.indices);
      const triangles = indices.length / 3;
      const vertices = mesh.positions.length / 3;
      for (let i = pick(6); i > 0; i--) indices.splice(3 * pick(indices.length / 3), 3); // holes
      for (let i = pick(6); i > 0; i--) indices.push(...indices.slice(3 * pick(triangles / 2), 3 * pick(triangles / 2) + 3).slice(0, 3)); // copies or nothing
      while (indices.length % 3 !== 0) indices.pop();
      for (let i = pick(6); i > 0; i--) indices.push(pick(vertices), pick(vertices), pick(vertices)); // anything
      for (let i = pick(6); i > 0; i--) {
        const c = 3 * pick(indices.length / 3);
        [indices[c], indices[c + 1]] = [indices[c + 1], indices[c]];
      }
      const damaged = { positions: mesh.positions.map((x) => (random() < 0.01 ? x + 1e-5 : x)), indices: Uint32Array.from(indices) };
      const copy = { positions: damaged.positions.slice(), indices: damaged.indices.slice() };
      const { mesh: repaired } = repairMesh(damaged);
      expect(damaged).toEqual(copy);
      expect({ seed, ...inspect(repaired) }).toMatchObject({ seed, crowdedEdges: 0, misorientedEdges: 0, pinchedVertices: 0, duplicateTriangles: 0, unusedVertices: 0, notFinite: 0 });
      if (Object.values(repairMesh(repaired).report).some((value) => value > 0)) unsettled++;
    }
    expect(unsettled).toBeLessThanOrEqual(2);
  });
});
