import { describe, expect, it } from 'vitest';
import { closedForm, signedVolume } from './audit';
import { treeOf } from './bvh';
import { booleanMeshes, subtractTools } from './cut';
import { windingNumber } from './intersections';
import { fromManifold, loadManifold, toManifold } from './manifold';
import { measureMesh } from './measure';
import type { MeshData, Vec3 } from './mesh';
import { measureParts } from './outward';
import { withoutSharedSpace } from './own-parts';
import { mergeMeshes } from './parts';
import { demonstrationHead } from './testing/head';
import { box, flipped, icosphere, randomizer, translated, tube, warped } from './testing/shapes';
import { weldExact } from './weld';

const cube = box([20, 20, 20]);
/** 12,000 mm³, of which the two share 4,000 */
const halfway = mergeMeshes([cube, translated(cube, [10, 0, 0])]);
const far = box([4, 4, 4], 1, [0, 60, 0]);
/** The surface a mesh becomes a solid with */
const solidOf = async (mesh: MeshData): Promise<MeshData> => {
  const solid = toManifold(await loadManifold(), mesh);
  try {
    return fromManifold(solid);
  } finally {
    solid.delete();
  }
};
/** The corners of each triangle as text, to compare them exactly */
const triangles = ({ positions, indices }: MeshData): string[] =>
  Array.from({ length: indices.length / 3 }, (_, t) => {
    const corners = [0, 1, 2].map((c) => positions.subarray(3 * indices[3 * t + c], 3 * indices[3 * t + c] + 3).join());
    const first = corners.indexOf(corners.toSorted()[0]);
    return [...corners.slice(first), ...corners.slice(0, first)].join(' ');
  });
const share = (surface: MeshData): boolean => withoutSharedSpace(surface, measureParts(surface), () => surface) !== surface;

describe('operations on a surface whose parts share space', () => {
  it('count it once', async () => {
    expect(signedVolume(await solidOf(halfway))).toBeCloseTo(12_000, 2);
    expect(signedVolume(await booleanMeshes(halfway, far, 'union'))).toBeCloseTo(12_064, 2);
    // Half of this one is in the space that the two share
    const tool = box([8, 8, 10], 1, [5, 0, 10]);
    expect(signedVolume(await booleanMeshes(halfway, tool, 'subtract'))).toBeCloseTo(11_680, 2);
    expect(signedVolume(await booleanMeshes(halfway, tool, 'intersect'))).toBeCloseTo(320, 2);
    expect(signedVolume(await booleanMeshes(far, halfway, 'union'))).toBeCloseTo(12_064, 2);
    const { mesh, removedMm3 } = await subtractTools(halfway, [{ kind: 'capsule', a: [5, 0, 10], b: [5, 0, 10], radius: 4 }]);
    expect(removedMm3).toBeCloseTo((2 / 3) * Math.PI * 64, 0);
    expect(signedVolume(mesh) + removedMm3).toBeCloseTo(12_000, 2);
  });

  it('leave the triangles of all other parts as they are', async () => {
    const other = icosphere(6, 8, [0, 0, 40]);
    const shell = [icosphere(9, 8, [0, 40, 0]), flipped(icosphere(5, 6, [0, 40, 0])), icosphere(3, 4, [0, 40, 0])];
    const result = new Set(triangles(await solidOf(mergeMeshes([other, halfway, ...shell]))));
    for (const part of [other, ...shell]) for (const triangle of triangles(part)) expect(result.has(triangle)).toBe(true);
  });

  it('keep each cavity with the solid around it', async () => {
    const shell = (x: number): MeshData[] => [icosphere(10, 12, [x, 0, 0]), flipped(icosphere(7, 10, [x, 0, 0]))];
    const walls = await booleanMeshes(mergeMeshes(shell(0)), mergeMeshes(shell(6)), 'union');
    const solid = await solidOf(mergeMeshes([...shell(0), ...shell(6)]));
    expect(signedVolume(solid)).toBeCloseTo(signedVolume(walls), 2);
    // More than in one shell, and the hollow of each ends at the wall of the other
    expect(signedVolume(solid)).toBeGreaterThan(1.3 * signedVolume(mergeMeshes(shell(0))));
  });

  it.each<[string, number, MeshData[]]>([
    ['overlap', 6500, [cube, flipped(box([10, 10, 10], 1, [-2, 0, 0])), flipped(box([10, 10, 10], 1, [3, 0, 0]))]],
    ['reach out of the solid', 7200, [cube, flipped(box([10, 10, 10], 1, [7, 0, 0]))]],
    ['are filled by another solid', 8000, [cube, flipped(box([10, 10, 10])), box([12, 12, 12])]],
    // What is in both solids is left where one of the cavities is, and gone where both are
    ['overlap in two solids that do', 12_000 - 1200 - 100, [halfway, flipped(box([10, 10, 10], 1, [-3, 0, 0])), flipped(box([10, 10, 10], 1, [-3, 5, 0]))]],
  ])('are exact where cavities %s', async (_which, space, parts) => {
    const surface = mergeMeshes(parts);
    expect(signedVolume(await solidOf(surface))).toBeCloseTo(space, 1);
    expect(measureMesh(surface).volumeMm3! / space).toBeCloseTo(1, 2);
  });

  it('do without a solid that lies in another one, and keep one in a cavity', async () => {
    const inner = icosphere(4, 6);
    expect(triangles(await solidOf(mergeMeshes([cube, inner])))).toHaveLength(12);
    const nested = mergeMeshes([cube, flipped(box([12, 12, 12])), inner]);
    expect(share(nested)).toBe(false);
    expect(signedVolume(await solidOf(nested))).toBeCloseTo(signedVolume(nested), 2);
  });

  it('agree at every point with how often the parts go around it', async () => {
    const random = randomizer(3);
    const near = (size: number): number => 2 * (random() - 0.5) * size;
    let sharing = 0;
    for (let n = 0; n < 60; n++) {
      // In every other case walls and edges coincide
      const at = (x: number, y: number, z: number): Vec3 => [x, y, z].map((v) => (n % 2 ? v : Math.round(v))) as Vec3;
      const shape = (size: number, center: Vec3): MeshData =>
        random() < 0.6 ? box(at(size, size * (0.7 + random()), size), 1 + Math.floor(2 * random()), center) : icosphere(0.6 * size, 4, center);
      const parts = [shape(20, [0, 0, 0])];
      if (random() < 0.7) parts.push(shape(20, at(near(14), near(6), near(6))));
      for (let k = Math.floor(3 * random()); k > 0; k--) parts.push(flipped(shape(6, at(near(5), near(5), near(5)))));
      if (random() < 0.5) parts.push(shape(4, at(near(9), near(9), near(9))));
      const surface = mergeMeshes(parts);
      if (share(surface)) sharing++;
      const [before, after] = [treeOf(surface), treeOf(await solidOf(surface))];
      for (let i = 0; i < 100; i++) {
        const point: Vec3 = [near(26), near(20), near(20)];
        expect(windingNumber(after, ...point), `${n}: ${point.join()}`).toBe(Number(windingNumber(before, ...point) > 0));
      }
    }
    expect(sharing).toBeGreaterThan(30);
  });
});

describe('a surface whose parts share nothing', () => {
  const turnedBy = (mesh: MeshData): MeshData => warped(mesh, (x, y, z) => [0.8 * x - 0.6 * y + 90, 0.48 * x + 0.64 * y - 0.6 * z - 70, 0.36 * x + 0.48 * y + 0.8 * z + 60]);
  const wall = [cube, box([20, 20, 20], 3, [20, 0, 0]), box([8, 7, 20], 2, [0, 13.5, 0])];

  it.each<[string, MeshData]>([
    ['with parts side by side', mergeMeshes([cube, translated(cube, [25, 3, 0])])],
    ['with parts that share a wall', mergeMeshes(wall)],
    ['with parts that share a wall, with rounded corners', turnedBy(mergeMeshes(wall))],
    ['with parts that share corners and edges', weldExact(mergeMeshes([cube, translated(cube, [20, 20, 0]), translated(cube, [20, -20, 20])]))],
    ['with a cavity flush with its side', mergeMeshes([cube, flipped(box([10, 10, 4], 1, [0, 0, 8]))])],
    ['with cavities and what is in them', mergeMeshes([icosphere(10, 12), flipped(icosphere(7, 10)), icosphere(3, 8, [2, 0, 0])])],
    ['of a single part that runs into itself, which nobody looks for', warped(tube(3, 60, 24, 60, true), (x, y, z) => [(8 + x) * Math.cos(z / 8), (8 + x) * Math.sin(z / 8), -y])],
  ])('stays as it is %s', async (_which, surface) => {
    const looked: number[] = [];
    const wasm = await loadManifold();
    const solid = toManifold(wasm, surface);
    expect(solid.numTri()).toBe(surface.indices.length / 3);
    expect(solid.volume()).toBeCloseTo(signedVolume(surface), 2);
    solid.delete();
    expect(withoutSharedSpace(surface, measureParts(surface), (...parts) => (looked.push(parts.length), null))).toBe(surface);
  });

  it('stays as it is in every surface of the demonstration head, triangle for triangle, away from a cut too', async () => {
    const head = demonstrationHead();
    for (const [key, surface] of head) {
      const closed = closedForm(surface)!;
      expect(share(closed), key).toBe(false);
    }
    const skull = head.get('skull')!;
    const at = [...skull.positions.subarray(0, 3)] as Vec3;
    const { mesh, removedMm3 } = await subtractTools(skull, [{ kind: 'capsule', a: at, b: at, radius: 5 }]);
    expect(removedMm3).toBeGreaterThan(50);
    const after = new Set(triangles(mesh));
    const closed = closedForm(skull)!;
    const { ofTriangle, volume } = measureParts(closed);
    // The kernel drops flat pairs of triangles, which enclose nothing.
    const gone = triangles(closed).filter((triangle, t) => !after.has(triangle) && Math.abs(volume[ofTriangle[t]]) > 1);
    expect(gone.length).toBeGreaterThan(0);
    for (const corners of gone) expect(corners.split(' ').some((corner) => Math.hypot(...corner.split(',').map((v, k) => Number(v) - at[k])) < 20)).toBe(true);
  });

  it('is looked at once, however often it becomes a solid', async () => {
    const wasm = await loadManifold();
    const surface = mergeMeshes([halfway, icosphere(5, 30, [0, 50, 0])]);
    const first = toManifold(wasm, surface);
    // What the two share does not come back with the second one, nor after the first is gone
    first.delete();
    const second = toManifold(wasm, surface);
    expect(second.volume()).toBeCloseTo(12_000 + signedVolume(icosphere(5, 30)), 1);
    second.delete();
  });
});
