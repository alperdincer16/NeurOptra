import { describe, expect, it } from 'vitest';
import type { Selection, SelectionMode } from './contract';
import type { MeshData, Vec3 } from './mesh';
import { mergeMeshes } from './parts';
import { selection } from './selection';
import { box, icosphere, randomizer, sheet, torus, translated, tube, withoutFaces } from './testing/shapes';
import { buildTopology } from './topology';

const pick = (mode: SelectionMode, ...elements: number[]): Selection => ({ mode, elements: Uint32Array.from(elements) });
const list = (selected: Selection | Uint32Array): number[] => [...(selected instanceof Uint32Array ? selected : selected.elements)];
const range = (n: number): number[] => Array.from({ length: n }, (_, i) => i);
const centroid = (mesh: MeshData, t: number): Vec3 =>
  [0, 1, 2].map((axis) => [0, 1, 2].reduce((sum, k) => sum + mesh.positions[3 * mesh.indices[3 * t + k] + axis], 0) / 3) as Vec3;

describe('combine', () => {
  const a = pick('face', 1, 3, 5, 7);
  const b = pick('face', 3, 4, 7, 9);
  it('follows set algebra', () => {
    expect(list(selection.combine(a, b, 'replace'))).toEqual([3, 4, 7, 9]);
    expect(list(selection.combine(a, b, 'add'))).toEqual([1, 3, 4, 5, 7, 9]);
    expect(list(selection.combine(a, b, 'subtract'))).toEqual([1, 5]);
    expect(list(selection.combine(a, b, 'intersect'))).toEqual([3, 7]);
  });
  it('matches sets for random selections', () => {
    const random = randomizer(2);
    for (let round = 0; round < 50; round++) {
      const [x, y] = [0, 1].map(() => range(40).filter(() => random() < 0.4));
      const [s, t] = [pick('edge', ...x), pick('edge', ...y)];
      expect(list(selection.combine(s, t, 'add'))).toEqual(range(40).filter((i) => x.includes(i) || y.includes(i)));
      expect(list(selection.combine(s, t, 'subtract'))).toEqual(x.filter((i) => !y.includes(i)));
      expect(list(selection.combine(s, t, 'intersect'))).toEqual(x.filter((i) => y.includes(i)));
    }
  });
  it('sorts careless input and treats another mode as nothing', () => {
    expect(list(selection.combine(pick('face', 5, 1, 5), pick('face', 4, 2, 2), 'add'))).toEqual([1, 2, 4, 5]);
    expect(selection.combine(pick('vertex', 1, 2), a, 'add')).toEqual(a);
    expect(list(selection.combine(pick('vertex', 1, 2), a, 'intersect'))).toEqual([]);
  });
});

describe('growing and shrinking', () => {
  const grid = buildTopology(sheet(10, 10, 10, 10));
  const middle = 5 * 11 + 5;
  it('adds one ring of vertices', () => {
    const ring = selection.expand(grid, pick('vertex', middle));
    expect(list(ring)).toEqual([middle - 12, middle - 11, middle - 1, middle, middle + 1, middle + 11, middle + 12]);
  });
  it('contract undoes expand away from the rim', () => {
    for (const mode of ['vertex', 'edge', 'face'] as const) {
      const start = selection.convert(grid, selection.expand(grid, pick('vertex', middle)), mode);
      expect(start.elements.length).toBeGreaterThan(0);
      const grown = selection.expand(grid, start);
      expect(grown.elements.length).toBeGreaterThan(start.elements.length);
      const back = list(selection.contract(grid, grown));
      for (const element of list(start)) expect(back).toContain(element);
    }
  });
  it('keeps full and empty selections as they are', () => {
    for (const mode of ['vertex', 'edge', 'face'] as const) {
      const all = selection.invert(grid, pick(mode));
      expect(selection.contract(grid, all)).toEqual(all);
      expect(selection.expand(grid, all)).toEqual(all);
      expect(list(selection.invert(grid, all))).toEqual([]);
    }
  });
});

describe('connected and convert', () => {
  const two = mergeMeshes([icosphere(5, 3), translated(box([2, 2, 2]), [20, 0, 0])]);
  const topology = buildTopology(two);
  it('selects whole pieces', () => {
    expect(list(selection.connected(topology, pick('face', 0)))).toEqual(range(180));
    expect(list(selection.connected(topology, pick('vertex', 95)))).toEqual(range(8).map((i) => 92 + i));
    const edges = selection.connected(topology, pick('edge', 0));
    expect(edges.elements.length).toBe(270);
  });
  it('converts between modes', () => {
    const face = pick('face', 7);
    const vertices = selection.toVertices(topology, face);
    expect(list(vertices)).toEqual([...two.indices.subarray(21, 24)].sort((a, b) => a - b));
    expect(list(selection.toFaces(topology, { mode: 'vertex', elements: vertices }))).toEqual([7]);
    const edges = selection.convert(topology, face, 'edge');
    expect(edges.elements.length).toBe(3);
    expect(list(selection.toFaces(topology, edges))).toEqual([7]);
    expect(list(selection.toFaces(topology, pick('vertex', 3)))).toEqual([]);
    expect(list(selection.convert(topology, pick('vertex', 3), 'edge'))).toEqual([]);
    expect(list(selection.toVertices(topology, edges))).toEqual(list(vertices));
  });
});

describe('withinSphere', () => {
  it('returns what lies in the sphere', () => {
    const mesh = icosphere(10, 20);
    const topology = buildTopology(mesh);
    const seed = 123;
    const center = centroid(mesh, seed);
    const inside = range(mesh.positions.length / 3).filter(
      (v) => Math.hypot(...center.map((x, k) => mesh.positions[3 * v + k] - x)) <= 3,
    );
    expect(list(selection.withinSphere(topology, seed, center, 3, 'vertex'))).toEqual(inside);
    const faces = list(selection.withinSphere(topology, seed, center, 3, 'face'));
    expect(faces).toEqual(range(mesh.indices.length / 3).filter((t) => Math.hypot(...centroid(mesh, t).map((x, k) => x - center[k])) <= 3));
    expect(list(selection.withinSphere(topology, seed, center, 3, 'edge')).length).toBeGreaterThan(faces.length);
  });
  it('does not leak through a thin wall', () => {
    // two sides of a slab 0.5 mm apart, brush radius 3 mm
    const slab = box([40, 40, 0.5], 40);
    const topology = buildTopology(slab);
    const seed = range(slab.indices.length / 3).find((t) => {
      const c = centroid(slab, t);
      return c[2] > 0.24 && Math.hypot(c[0], c[1]) < 1;
    })!;
    const vertices = selection.withinSphere(topology, seed, centroid(slab, seed), 3, 'vertex');
    expect(vertices.elements.length).toBeGreaterThan(20);
    for (const v of vertices.elements) expect(slab.positions[3 * v + 2]).toBeCloseTo(0.25, 5);
    // near the rim the surface really is connected inside the brush
    const rim = range(slab.indices.length / 3).find((t) => centroid(slab, t)[2] > 0.24 && centroid(slab, t)[0] > 19)!;
    const around = selection.withinSphere(topology, rim, centroid(slab, rim), 3, 'vertex');
    expect([...around.elements].some((v) => slab.positions[3 * v + 2] < 0)).toBe(true);
  });
  it('selects the face under the pointer even when it is larger than the brush', () => {
    const topology = buildTopology(box([100, 100, 100]));
    expect(list(selection.withinSphere(topology, 3, centroid(topology.mesh, 3), 0.5, 'face'))).toContain(3);
    expect(list(selection.withinSphere(topology, 999, [0, 0, 0], 5, 'face'))).toEqual([]);
  });
});

describe('withinScreenPolygon', () => {
  // looks down the z axis from z = 50 with a field of view of 90 degrees
  const [near, far] = [1, 100];
  const viewProjection = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, (far + near) / (near - far), -1, 0, 0, 0, 0];
  viewProjection[12] = 0;
  viewProjection[14] = (viewProjection[10] * -50) + (2 * far * near) / (near - far);
  viewProjection[15] = 50;
  const mesh = icosphere(10, 12);
  const topology = buildTopology(mesh);
  const screen = (p: ArrayLike<number>): [number, number] => [p[0] / (50 - p[2]), p[1] / (50 - p[2])];
  const lasso = range(60).map((i): [number, number] => {
    const r = i % 2 ? 0.12 : 0.05; // a star, not convex
    return [0.03 + r * Math.cos((i * Math.PI) / 30), r * Math.sin((i * Math.PI) / 30)];
  });
  const insideLasso = ([x, y]: [number, number]): boolean => {
    let inside = false;
    lasso.forEach(([x0, y0], i) => {
      const [x1, y1] = lasso[(i + 1) % lasso.length];
      if (y0 > y !== y1 > y && x < x0 + ((y - y0) / (y1 - y0)) * (x1 - x0)) inside = !inside;
    });
    return inside;
  };
  it('selects by screen position in every mode', () => {
    const vertices = range(mesh.positions.length / 3).filter((v) => insideLasso(screen(mesh.positions.subarray(3 * v, 3 * v + 3))));
    expect(vertices.length).toBeGreaterThan(10);
    expect(list(selection.withinScreenPolygon(topology, lasso, viewProjection, 'vertex'))).toEqual(vertices);
    const faces = range(mesh.indices.length / 3).filter((t) => insideLasso(screen(centroid(mesh, t))));
    expect(list(selection.withinScreenPolygon(topology, lasso, viewProjection, 'face'))).toEqual(faces);
    expect(selection.withinScreenPolygon(topology, lasso, viewProjection, 'edge').elements.length).toBeGreaterThan(faces.length);
  });
  it('skips the far side on request, with or without an eye point', () => {
    const facing = selection.withinScreenPolygon(topology, lasso, viewProjection, 'face', { visibleOnly: true, eye: [0, 0, 50] });
    expect(facing.elements.length).toBeGreaterThan(10);
    for (const t of facing.elements) expect(centroid(mesh, t)[2]).toBeGreaterThan(0);
    expect(selection.withinScreenPolygon(topology, lasso, viewProjection, 'face', { visibleOnly: true })).toEqual(facing);
    const vertices = selection.withinScreenPolygon(topology, lasso, viewProjection, 'vertex', { visibleOnly: true });
    for (const v of vertices.elements) expect(mesh.positions[3 * v + 2]).toBeGreaterThan(0);
  });
  it('ignores what is behind the camera and honors the accept callback', () => {
    const behind = buildTopology(translated(mesh, [0, 0, 100]));
    expect(list(selection.withinScreenPolygon(behind, lasso, viewProjection, 'vertex'))).toEqual([]);
    const upper = selection.withinScreenPolygon(topology, lasso, viewProjection, 'face', { accept: (_, p) => p[1] > 0 });
    for (const t of upper.elements) expect(centroid(mesh, t)[1]).toBeGreaterThan(0);
    expect(list(selection.withinScreenPolygon(topology, [[0, 0], [1, 1]], viewProjection, 'face'))).toEqual([]);
  });
});

describe('boundaryLoops', () => {
  it('orders the rims along the surface', () => {
    const pipe = tube(3, 10, 12, 4);
    const loops = selection.boundaryLoops(buildTopology(pipe));
    expect(loops.map((loop) => loop.length)).toEqual([12, 12]);
    for (const loop of loops) {
      const step = (loop[1] - loop[0] + 12) % 12;
      expect([1, 11]).toContain(step);
      loop.forEach((v, i) => expect((loop[(i + 1) % 12] - v + 12) % 12).toBe(step));
    }
    expect(selection.boundaryLoops(buildTopology(torus(5, 1, 10, 8)))).toEqual([]);
  });
  it('separates holes that touch in a vertex', () => {
    const grid = sheet(6, 6, 6, 6);
    // remove two quads that share only the vertex (3, 3)
    const quad = (i: number, j: number): number[] => [2 * (6 * j + i), 2 * (6 * j + i) + 1];
    const removed = [...quad(2, 2), ...quad(3, 3)];
    const loops = selection.boundaryLoops(buildTopology(withoutFaces(grid, (t) => removed.includes(t))));
    expect(loops.map((loop) => loop.length).sort((a, b) => a - b)).toEqual([4, 4, 24]);
    for (const loop of loops) expect(new Set(loop).size).toBe(loop.length);
  });
  it('finds rims of inconsistently oriented surfaces', () => {
    const grid = sheet(4, 4, 4, 4);
    for (let c = 0; c < grid.indices.length; c += 12) [grid.indices[c], grid.indices[c + 1]] = [grid.indices[c + 1], grid.indices[c]];
    expect(selection.boundaryLoops(buildTopology(grid)).map((loop) => loop.length)).toEqual([16]);
  });
});
