import { describe, expect, it } from 'vitest';
import { signedVolume } from './audit';
import { TriangleTree } from './bvh';
import { fillHoles } from './fill';
import { countSelfIntersections } from './intersections';
import { emptyMesh, type MeshData } from './mesh';
import { meshQuality } from './quality';
import { inspect, solidProblems } from './testing/inspect';
import { box, brainlike, icosphere, sheet, soup, tube, warped, withoutFaces } from './testing/shapes';

const center = (mesh: MeshData, t: number): number[] =>
  [0, 1, 2].map((k) => [0, 1, 2].reduce((sum, c) => sum + mesh.positions[3 * mesh.indices[3 * t + c] + k], 0) / 3);
/** Without the triangles within an angle of the +z axis, in degrees */
const opened = (mesh: MeshData, degrees: number): MeshData =>
  withoutFaces(mesh, (t) => {
    const [x, y, z] = center(mesh, t);
    return z > Math.cos((degrees * Math.PI) / 180) * Math.hypot(x, y, z);
  });
const added = (before: MeshData, after: MeshData): MeshData => ({ positions: after.positions, indices: after.indices.slice(before.indices.length) });

describe('fillHoles', () => {
  it('replaces the missing part of a dome with a dome, not with a lid', () => {
    for (const [degrees, largest] of [[12, 0.02], [25, 0.15], [40, 1]]) {
      const holed = opened(icosphere(40, 30), degrees);
      const { mesh, filled } = fillHoles(holed);
      expect(filled).toBe(1);
      expect(solidProblems(mesh)).toEqual([]);
      const patch = added(holed, mesh);
      let deviation = 0;
      for (const v of new Set(patch.indices)) deviation = Math.max(deviation, Math.abs(Math.hypot(...patch.positions.subarray(3 * v, 3 * v + 3)) - 40));
      expect(deviation).toBeLessThan(largest);
      // a flat lid would lie this much lower
      expect(deviation).toBeLessThan(0.15 * 40 * (1 - Math.cos((degrees * Math.PI) / 180)));
      // triangles like those around, no fan
      const quality = meshQuality(patch);
      expect(quality.minAngleDeg).toBeGreaterThan(20);
      expect(quality.edgeLengthMm.mean / meshQuality(holed).edgeLengthMm.mean).toBeCloseTo(1, 0);
    }
  });
  it('closes the ends of a vessel with flat lids', () => {
    const open = tube(5, 40, 40, 40);
    const { mesh, filled } = fillHoles(open);
    expect(filled).toBe(2);
    expect(solidProblems(mesh)).toEqual([]);
    expect(signedVolume(mesh)).toBeCloseTo(signedVolume(tube(5, 40, 40, 40, true)), 2);
  });
  it('fills many holes without running into the surface, and changes nothing else', () => {
    const holed = withoutFaces(brainlike(40, 24, 4), (t) => t % 700 < 40);
    const copy = { positions: holed.positions.slice(), indices: holed.indices.slice() };
    const { mesh, filled } = fillHoles(holed);
    expect(holed).toEqual(copy);
    expect(filled).toBeGreaterThan(10);
    expect(inspect(mesh)).toMatchObject({ boundaryEdges: 0, crowdedEdges: 0, misorientedEdges: 0, degenerateTriangles: 0, unusedVertices: 0 });
    expect(countSelfIntersections(new TriangleTree(mesh))).toBe(0);
    const corners = (m: MeshData): Float32Array => soup({ positions: m.positions, indices: m.indices.slice(0, holed.indices.length) }).positions;
    const existing = corners(holed);
    expect(corners(mesh).every((x, i) => x === existing[i])).toBe(true);
    expect(signedVolume(mesh) / signedVolume(brainlike(40, 24, 4))).toBeCloseTo(1, 2);
  });
  it('honors the largest perimeter and the selection', () => {
    const small = opened(icosphere(40, 20), 8);
    const both = withoutFaces(small, (t) => center(small, t)[2] < -36); // about 107 mm around
    expect(fillHoles(both, { maxPerimeterMm: 60 }).filled).toBe(1);
    expect(inspect(fillHoles(both, { maxPerimeterMm: 60 }).mesh).boundaryEdges).toBeGreaterThan(0);
    expect(fillHoles(both, { maxPerimeterMm: 10 })).toEqual({ mesh: both, filled: 0 });
    const beside = Uint32Array.from({ length: both.indices.length / 3 }, (_, t) => t).filter((t) => center(both, t)[2] < -34);
    const one = fillHoles(both, { nearFaces: beside });
    expect(one.filled).toBe(1);
    expect(Math.min(...one.mesh.positions.filter((_, i) => i % 3 === 2))).toBeLessThan(-38);
  });
  it('leaves the outline of a sheet alone unless asked for it', () => {
    const flap = warped(sheet(40, 40, 16, 16), (x, y) => [x, y, 12 - (x * x + y * y) / 60]);
    expect(fillHoles(flap).filled).toBe(0);
    const hole = withoutFaces(flap, (t) => Math.hypot(...center(flap, t).slice(0, 2)) < 5);
    const { mesh, filled } = fillHoles(hole);
    expect(filled).toBe(1);
    expect(inspect(mesh).euler).toBe(1);
    const closed = fillHoles(flap, { nearFaces: Uint32Array.of(0) });
    expect(closed.filled).toBe(1);
    expect(solidProblems(closed.mesh)).toEqual([]);
    expect(fillHoles(sheet(40, 40, 6, 6), { nearFaces: Uint32Array.of(0) }).filled).toBe(0); // it would enclose nothing
  });
  it('copes with triangle soups, tiny holes and nothing to do', () => {
    const cube = withoutFaces(box([10, 10, 10], 4), (t) => t === 5);
    expect(solidProblems(fillHoles(cube).mesh)).toEqual([]);
    expect(solidProblems(fillHoles(soup(cube)).mesh)).toEqual([]);
    const ball = icosphere(10, 5);
    expect(fillHoles(ball)).toEqual({ mesh: ball, filled: 0 });
    expect(fillHoles(emptyMesh()).filled).toBe(0);
    expect(() => fillHoles(ball, { maxPerimeterMm: -1 })).toThrow('perimeter');
  });
});
