import { describe, expect, it } from 'vitest';
import { nextCorner, NONE } from './connectivity';
import { cutToManifold } from './cutting';
import { HalfedgeMesh } from './halfedge';
import type { MeshData } from './mesh';
import { inspect, solidProblems } from './testing/inspect';
import { box, icosphere, randomizer, sheet, torus, tube, withoutFaces } from './testing/shapes';

const editable = (mesh: MeshData): HalfedgeMesh => {
  const form = cutToManifold(mesh.positions, mesh.indices);
  return new HalfedgeMesh(form.positions, form.indices, form.twins);
};

/** Checks every invariant of the structure */
function verify(mesh: HalfedgeMesh): void {
  const outgoing = new Map<number, number>();
  for (let h = 0; h < 3 * mesh.triangleSlots; h++) {
    if (mesh.from[h] === NONE) continue;
    outgoing.set(mesh.from[h], (outgoing.get(mesh.from[h]) ?? 0) + 1);
    const twin = mesh.twin[h];
    if (twin === NONE) continue;
    if (mesh.twin[twin] !== h || mesh.from[twin] !== mesh.to(h) || mesh.to(twin) !== mesh.from[h]) throw new Error(`twin of ${h}`);
  }
  for (let v = 0; v < mesh.vertexSlots; v++) {
    const start = mesh.out[v];
    if (start === NONE) {
      if (outgoing.has(v)) throw new Error(`vertex ${v} lost its triangles`);
      continue;
    }
    if (mesh.from[start] !== v) throw new Error(`out of ${v}`);
    let count = 0;
    let rim = false;
    let h = start;
    do {
      count++;
      if (mesh.twin[h] === NONE) rim = true;
      h = mesh.turn(h);
    } while (h !== NONE && h !== start);
    if (count !== outgoing.get(v)) throw new Error(`fan of ${v}: ${count} of ${outgoing.get(v)}`);
    if (rim !== (mesh.twin[start] === NONE)) throw new Error(`rim of ${v}`);
  }
}

describe('HalfedgeMesh', () => {
  it('survives thousands of random edits with its topology intact', () => {
    const holed = withoutFaces(torus(10, 4, 16, 10), (t) => t % 53 < 2);
    for (const [seed, mesh] of [icosphere(10, 4), holed, tube(3, 10, 8, 5), sheet(4, 4, 6, 6), box([1, 1, 1])].entries()) {
      const random = randomizer(seed + 1);
      const edited = editable(mesh);
      verify(edited);
      const before = inspect(edited.finish());
      const done = [0, 0, 0];
      for (let i = 0; i < 4000; i++) {
        const h = Math.floor(3 * edited.triangleSlots * random());
        if (edited.from[h] === NONE) continue;
        const kind = random();
        if (kind < 0.33) {
          const [a, b] = [3 * edited.from[h], 3 * edited.to(h)];
          const p = edited.positions;
          const v = edited.addVertex((p[a] + p[b]) / 2, (p[a + 1] + p[b + 1]) / 2, (p[a + 2] + p[b + 2]) / 2);
          const second = edited.split(h, v);
          expect(edited.from[second]).toBe(v);
          done[0]++;
        } else if (kind < 0.67) {
          if (edited.canCollapse(h)) {
            edited.collapse(h);
            done[1]++;
          }
        } else if (edited.canFlip(h)) {
          edited.flip(h);
          done[2]++;
        }
        if (i % 40 === 0) verify(edited);
      }
      verify(edited);
      expect(Math.min(...done)).toBeGreaterThan(300);
      const { positions, indices } = edited.finish();
      const after = inspect({ positions, indices });
      expect(after).toMatchObject({ euler: before.euler, crowdedEdges: 0, misorientedEdges: 0, pinchedVertices: 0, duplicateTriangles: 0, unusedVertices: 0 });
      if (before.boundaryEdges === 0) expect(after.boundaryEdges).toBe(0);
    }
  });

  it('can be collapsed down to the smallest solid but not further', () => {
    const edited = editable(icosphere(5, 6));
    let progress = true;
    while (progress) {
      progress = false;
      for (let h = 0; h < 3 * edited.triangleSlots; h++) {
        if (edited.from[h] !== NONE && edited.canCollapse(h)) {
          edited.collapse(h);
          progress = true;
        }
      }
    }
    verify(edited);
    expect(edited.finish().indices.length / 3).toBe(4);
  });

  it('keeps the shape when splitting and finds edges', () => {
    const mesh = icosphere(5, 3);
    const edited = editable(mesh);
    for (let h = 0; h < mesh.indices.length; h++) {
      const [a, b] = [edited.from[h], edited.to(h)];
      expect(edited.find(a, b)).toBe(h);
      const p = edited.positions;
      const mid = [0, 1, 2].map((k) => (p[3 * a + k] + p[3 * b + k]) / 2);
      edited.split(h, edited.addVertex(mid[0], mid[1], mid[2]));
      expect(edited.find(a, b)).toBe(NONE);
    }
    const result = edited.finish();
    expect(inspect(result).area).toBeCloseTo(inspect(mesh).area, 3);
    expect(solidProblems({ positions: result.positions, indices: result.indices })).toEqual([]);
    const flat = editable(sheet(1, 1, 1, 1));
    const rim = [0, 1, 2].find((h) => flat.twin[h] === NONE)!;
    expect(flat.find(flat.to(rim), flat.from[rim])).toBe(rim);
  });
});

describe('cutToManifold', () => {
  it('leaves clean surfaces as they are', () => {
    const mesh = icosphere(5, 5);
    const form = cutToManifold(mesh.positions, mesh.indices);
    expect(form.indices).toEqual(mesh.indices);
    expect(form.onCut.includes(1)).toBe(false);
    form.twins.forEach((twin, c) => expect(form.indices[twin]).toBe(form.indices[nextCorner(c)]));
  });
  it('separates everything that branches and remembers where it came from', () => {
    // three fins at one edge, plus a triangle that touches a vertex only, plus a collapsed one
    const mesh: MeshData = {
      positions: Float32Array.of(0, 0, 0, 2, 0, 0, 1, 2, 0, 1, 0, 2, 1, -2, 0, 5, 5, 5, 6, 5, 5),
      indices: Uint32Array.of(0, 1, 2, 0, 1, 3, 1, 0, 4, 2, 5, 6, 3, 3, 0),
    };
    const form = cutToManifold(mesh.positions, mesh.indices);
    expect(form.indices).toHaveLength(12);
    expect(inspect(form)).toMatchObject({ crowdedEdges: 0, pinchedVertices: 0 });
    form.indices.forEach((v, c) => expect(form.source[v]).toBe(mesh.indices[c]));
    expect([0, 1, 2].every((v) => form.onCut[v] === 1)).toBe(true);
    expect(form.onCut[3] + form.onCut[4]).toBe(0);
    verify(new HalfedgeMesh(form.positions, form.indices, form.twins));
  });
});
