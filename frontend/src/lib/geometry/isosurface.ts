/**
 * The surface between the inside and the outside of a voxel grid, by marching cubes.
 *
 * The result is always closed and manifold. The cases are not taken from the classic table but
 * derived here from one rule per cube face, which two neighboring cubes apply alike: diagonal
 * inside corners are separated. In addition, no triangle has a diagonal inside a cube face,
 * where the neighboring cube could use the same one.
 */
import { GrowingIndices, GrowingPoints } from './buffers';
import type { Vec3 } from './mesh';

/** Corner i of a cube lies at (i & 1, i >> 1 & 1, i >> 2). Edges 0-3 run along x, 4-7 along y, 8-11 along z. */
const EDGE_CORNERS = [
  [0, 1], [2, 3], [4, 5], [6, 7],
  [0, 2], [1, 3], [4, 6], [5, 7],
  [0, 4], [1, 5], [2, 6], [3, 7],
] as const;
/** Corners of each face, counter-clockwise seen from outside the cube */
const FACES = [
  [0, 4, 6, 2], [1, 3, 7, 5],
  [0, 1, 5, 4], [2, 6, 7, 3],
  [0, 2, 3, 1], [4, 5, 7, 6],
] as const;

const edgeBetween = (a: number, b: number): number =>
  EDGE_CORNERS.findIndex(([p, q]) => (p === a && q === b) || (p === b && q === a));
const facesOfEdge = (edge: number): number[] =>
  FACES.flatMap((face, i) => (EDGE_CORNERS[edge].every((corner) => (face as readonly number[]).includes(corner)) ? [i] : []));
const EDGE_FACES = EDGE_CORNERS.map((_, edge) => facesOfEdge(edge));
const shareFace = (a: number, b: number): boolean => EDGE_FACES[a].some((face) => EDGE_FACES[b].includes(face));

/** Triangles of each of the 256 cases as triples of cube edges */
const CASES: readonly Uint8Array[] = Array.from({ length: 256 }, (_, inside) => {
  // On every face, each run of inside corners is cut off by a line from the edge where the walk
  // around the face enters the run to the edge where it leaves. Together the lines form loops.
  const next = new Map<number, number>();
  for (const face of FACES) {
    for (let i = 0; i < 4; i++) {
      const isInside = (k: number): boolean => ((inside >> face[(k + 8) % 4]) & 1) === 1;
      if (!isInside(i) || isInside(i - 1)) continue;
      let end = i;
      while (isInside(end + 1)) end++;
      next.set(edgeBetween(face[(i + 3) % 4], face[i]), edgeBetween(face[end % 4], face[(end + 1) % 4]));
    }
  }
  const triangles: number[] = [];
  while (next.size > 0) {
    const loop = [next.keys().next().value!];
    for (;;) {
      const last = loop[loop.length - 1];
      const following = next.get(last)!;
      next.delete(last);
      if (following === loop[0]) break;
      loop.push(following);
    }
    const found = triangulate(loop);
    if (!found) throw new Error('Every loop of a cube can be triangulated without face diagonals');
    triangles.push(...found);
  }
  return Uint8Array.from(triangles);
});

/** Triangles of a loop of cube edges without diagonals inside a cube face, or null */
function triangulate(loop: number[]): number[] | null {
  if (loop.length < 3) return [];
  const last = loop.length - 1;
  for (let i = 1; i < last; i++) {
    if ((i > 1 && shareFace(loop[0], loop[i])) || (i < last - 1 && shareFace(loop[i], loop[last]))) continue;
    const before = triangulate(loop.slice(0, i + 1));
    const after = before && triangulate(loop.slice(i));
    if (before && after) return [...before, loop[0], loop[i], loop[last], ...after];
  }
  return null;
}

/**
 * Extracts the surface around the grid points with a nonzero `inside` byte, in grid coordinates,
 * oriented outwards. Everything beyond the grid is outside. With `distance` (any field that
 * changes sign between inside and outside points) the vertices are placed by interpolation,
 * otherwise halfway. They keep a small distance from the grid points so that no triangle degenerates.
 */
export function extractSurface(inside: Uint8Array, dims: Vec3, distance?: Float32Array): { points: GrowingPoints; indices: Uint32Array } {
  const [nx, ny, nz] = dims;
  // A frame of outside points around the grid saves all border checks
  const width = nx + 2;
  const layer = width * (ny + 2);
  let below = new Uint8Array(layer);
  let above = new Uint8Array(layer);
  const loadLayer = (k: number, target: Uint8Array): void => {
    target.fill(0);
    if (k >= nz) return;
    for (let j = 0; j < ny; j++) {
      const from = nx * (j + ny * k);
      const to = 1 + width * (j + 1);
      for (let i = 0; i < nx; i++) target[to + i] = inside[from + i] ? 1 : 0;
    }
  };

  const points = new GrowingPoints();
  const triangles = new GrowingIndices();
  // Vertex on each grid edge, plus one; along x and y for the layer below and above, along z in between
  let xBelow = new Uint32Array(layer);
  let xAbove = new Uint32Array(layer);
  let yBelow = new Uint32Array(layer);
  let yAbove = new Uint32Array(layer);
  const zBetween = new Uint32Array(layer);
  const stores = [xBelow, xBelow, xAbove, xAbove, yBelow, yBelow, yAbove, yAbove, zBetween, zBetween, zBetween, zBetween];
  const offsets = EDGE_CORNERS.map(([corner]) => (corner & 1) + width * ((corner >> 1) & 1));

  const fieldAt = (i: number, j: number, k: number): number =>
    i < 0 || j < 0 || k < 0 || i >= nx || j >= ny || k >= nz ? NaN : distance![i + nx * (j + ny * k)];
  const vertexOn = (edge: number, i: number, j: number, k: number): number => {
    const [a, b] = EDGE_CORNERS[edge];
    const x = i + (a & 1);
    const y = j + ((a >> 1) & 1);
    const z = k + (a >> 2);
    let at = 0.5;
    if (distance) {
      const from = fieldAt(x, y, z);
      const to = fieldAt(i + (b & 1), j + ((b >> 1) & 1), k + (b >> 2));
      const crossing = from / (from - to);
      if (crossing >= 0 && crossing <= 1) at = Math.min(0.98, Math.max(0.02, crossing));
    }
    return points.push(x + (edge < 4 ? at : 0), y + (edge >= 4 && edge < 8 ? at : 0), z + (edge >= 8 ? at : 0));
  };

  const vertex = new Uint32Array(12);
  for (let k = -1; k < nz; k++) {
    loadLayer(k + 1, above);
    for (let j = 0; j <= ny; j++) {
      let at = j * width;
      let left = below[at] | (below[at + width] << 2) | (above[at] << 4) | (above[at + width] << 6);
      for (let i = 0; i <= nx; i++, at++) {
        const right = below[at + 1] | (below[at + 1 + width] << 2) | (above[at + 1] << 4) | (above[at + 1 + width] << 6);
        const kind = left | (right << 1);
        left = right;
        if (kind === 0 || kind === 255) continue;
        const cut = CASES[kind];
        for (let c = 0; c < cut.length; c++) {
          const edge = cut[c];
          const store = stores[edge];
          const slot = at + offsets[edge];
          if (store[slot] === 0) store[slot] = vertexOn(edge, i - 1, j - 1, k) + 1;
          vertex[edge] = store[slot] - 1;
        }
        for (let c = 0; c < cut.length; c += 3) triangles.push3(vertex[cut[c]], vertex[cut[c + 1]], vertex[cut[c + 2]]);
      }
    }
    [below, above] = [above, below];
    [xBelow, xAbove] = [xAbove, xBelow];
    [yBelow, yAbove] = [yAbove, yBelow];
    stores[0] = stores[1] = xBelow;
    stores[2] = stores[3] = xAbove;
    stores[4] = stores[5] = yBelow;
    stores[6] = stores[7] = yAbove;
    xAbove.fill(0);
    yAbove.fill(0);
    zBetween.fill(0);
  }
  return { points, indices: triangles.finish() };
}
