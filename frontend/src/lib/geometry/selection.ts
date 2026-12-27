/** Element selections: set operations, growing, conversions, brush and lasso picking. */
import { findComponents, NONE } from './connectivity';
import type { MeshTopology, Selection, SelectionApi, SelectionMode } from './contract';
import { floodOf } from './flood';
import { findBoundaryLoops } from './loops';
import type { Vec3 } from './mesh';

const elementCount = (topology: MeshTopology, mode: SelectionMode): number =>
  mode === 'vertex'
    ? topology.mesh.positions.length / 3
    : mode === 'edge'
      ? topology.edges.length / 2
      : topology.mesh.indices.length / 3;

function flagsOf(selection: Selection, count: number): Uint8Array {
  const flags = new Uint8Array(count);
  const { elements } = selection;
  for (let i = 0; i < elements.length; i++) if (elements[i] < count) flags[elements[i]] = 1;
  return flags;
}

/** Indices whose flag equals `value`, sorted by construction */
function collect(flags: Uint8Array, value: 0 | 1 = 1): Uint32Array {
  let count = 0;
  for (let i = 0; i < flags.length; i++) if (flags[i] === value) count++;
  const elements = new Uint32Array(count);
  for (let i = 0, out = 0; i < flags.length; i++) if (flags[i] === value) elements[out++] = i;
  return elements;
}

/** The elements in ascending order without repeats; returns the input when it already is */
function sortedUnique(elements: Uint32Array): Uint32Array {
  let ascending = true;
  for (let i = 1; i < elements.length && ascending; i++) ascending = elements[i] > elements[i - 1];
  if (ascending) return elements;
  const sorted = elements.slice().sort();
  let count = 0;
  for (let i = 0; i < sorted.length; i++) if (i === 0 || sorted[i] !== sorted[i - 1]) sorted[count++] = sorted[i];
  return sorted.slice(0, count);
}

/** Selections of different modes have nothing in common: the current one then counts as empty */
function combine(current: Selection, added: Selection, how: 'replace' | 'add' | 'subtract' | 'intersect'): Selection {
  const b = sortedUnique(added.elements);
  if (how === 'replace') return { mode: added.mode, elements: b.slice() };
  const a = current.mode === added.mode ? sortedUnique(current.elements) : new Uint32Array(0);
  const out = new Uint32Array(how === 'add' ? a.length + b.length : a.length);
  let count = 0;
  let j = 0;
  if (how === 'add') {
    let i = 0;
    while (i < a.length || j < b.length) {
      const next = j >= b.length || (i < a.length && a[i] <= b[j]) ? a[i] : b[j];
      if (i < a.length && a[i] === next) i++;
      if (j < b.length && b[j] === next) j++;
      out[count++] = next;
    }
  } else {
    const keepCommon = how === 'intersect';
    for (let i = 0; i < a.length; i++) {
      while (j < b.length && b[j] < a[i]) j++;
      if ((j < b.length && b[j] === a[i]) === keepCommon) out[count++] = a[i];
    }
  }
  return { mode: added.mode, elements: out.slice(0, count) };
}

/** Vertices touched by the flagged elements */
function touchedVertices(topology: MeshTopology, mode: SelectionMode, flags: Uint8Array): Uint8Array {
  if (mode === 'vertex') return flags;
  const vertices = new Uint8Array(topology.mesh.positions.length / 3);
  const corners = mode === 'edge' ? topology.edges : topology.mesh.indices;
  const size = mode === 'edge' ? 2 : 3;
  for (let element = 0; element < flags.length; element++) {
    if (!flags[element]) continue;
    for (let c = size * element; c < size * element + size; c++) vertices[corners[c]] = 1;
  }
  return vertices;
}

/** Elements that share a vertex with a flagged one, including the flagged ones */
function grow(topology: MeshTopology, mode: SelectionMode, flags: Uint8Array): Uint8Array {
  if (mode === 'vertex') {
    const grown = flags.slice();
    const { edges } = topology;
    for (let e = 0; e < edges.length; e += 2) {
      if (flags[edges[e]]) grown[edges[e + 1]] = 1;
      if (flags[edges[e + 1]]) grown[edges[e]] = 1;
    }
    return grown;
  }
  const vertices = touchedVertices(topology, mode, flags);
  const grown = new Uint8Array(flags.length);
  const corners = mode === 'edge' ? topology.edges : topology.mesh.indices;
  const size = mode === 'edge' ? 2 : 3;
  for (let element = 0, c = 0; element < flags.length; element++, c += size) {
    grown[element] = vertices[corners[c]] | vertices[corners[c + 1]] | (size === 3 ? vertices[corners[c + 2]] : 0);
  }
  return grown;
}

function expand(topology: MeshTopology, selection: Selection): Selection {
  const flags = flagsOf(selection, elementCount(topology, selection.mode));
  return { mode: selection.mode, elements: collect(grow(topology, selection.mode, flags)) };
}

/** Removes the elements that touch an unselected one. The rim of an open surface does not shrink. */
function contract(topology: MeshTopology, selection: Selection): Selection {
  const flags = flagsOf(selection, elementCount(topology, selection.mode));
  for (let i = 0; i < flags.length; i++) flags[i] ^= 1;
  return { mode: selection.mode, elements: collect(grow(topology, selection.mode, flags), 0) };
}

function invert(topology: MeshTopology, selection: Selection): Selection {
  return { mode: selection.mode, elements: collect(flagsOf(selection, elementCount(topology, selection.mode)), 0) };
}

const components = new WeakMap<Uint32Array, Uint32Array>();

function componentOfVertices(topology: MeshTopology): Uint32Array {
  let labels = components.get(topology.triangleEdges);
  if (!labels) {
    labels = findComponents(topology.mesh.indices, topology.mesh.positions.length / 3).ofVertex;
    components.set(topology.triangleEdges, labels);
  }
  return labels;
}

function connected(topology: MeshTopology, selection: Selection): Selection {
  const { mode } = selection;
  const flags = flagsOf(selection, elementCount(topology, mode));
  const labels = componentOfVertices(topology);
  const corners = mode === 'edge' ? topology.edges : topology.mesh.indices;
  const labelOf = (element: number): number =>
    mode === 'vertex' ? labels[element] : labels[corners[(mode === 'edge' ? 2 : 3) * element]];
  const wanted = new Uint8Array(labels.length);
  for (let element = 0; element < flags.length; element++) {
    if (flags[element] && labelOf(element) !== NONE) wanted[labelOf(element)] = 1;
  }
  for (let element = 0; element < flags.length; element++) {
    const label = labelOf(element);
    if (label !== NONE && wanted[label]) flags[element] = 1;
  }
  return { mode, elements: collect(flags) };
}

/**
 * Towards larger elements only complete ones are kept: an edge needs both its vertices, a face
 * all its vertices or edges. Towards smaller elements everything touched is selected.
 */
function convert(topology: MeshTopology, selection: Selection, mode: SelectionMode): Selection {
  if (mode === selection.mode) return { mode, elements: sortedUnique(selection.elements).slice() };
  const flags = flagsOf(selection, elementCount(topology, selection.mode));
  const { edges, triangleEdges } = topology;
  const { indices } = topology.mesh;
  if (mode === 'vertex') return { mode, elements: collect(touchedVertices(topology, selection.mode, flags)) };
  const out = new Uint8Array(elementCount(topology, mode));
  if (mode === 'edge') {
    if (selection.mode === 'vertex') {
      for (let e = 0; e < out.length; e++) out[e] = flags[edges[2 * e]] & flags[edges[2 * e + 1]];
    } else {
      for (let c = 0; c < triangleEdges.length; c++) if (flags[(c / 3) | 0]) out[triangleEdges[c]] = 1;
    }
  } else {
    const corners = selection.mode === 'vertex' ? indices : triangleEdges;
    for (let t = 0, c = 0; t < out.length; t++, c += 3) {
      out[t] = flags[corners[c]] & flags[corners[c + 1]] & flags[corners[c + 2]];
    }
  }
  return { mode, elements: collect(out) };
}

/**
 * Vertices inside the sphere, edges by their midpoint, faces by their centroid. The face under
 * the pointer always belongs to a face selection, however large it is.
 */
function withinSphere(
  topology: MeshTopology,
  seedTriangle: number,
  center: Vec3,
  radius: number,
  mode: SelectionMode,
): Selection {
  const { positions, indices } = topology.mesh;
  const flood = floodOf(topology);
  flood.run(positions, seedTriangle, center[0], center[1], center[2], radius);
  if (mode === 'vertex') return { mode, elements: flood.vertices.slice(0, flood.vertexCount).sort() };
  const limit = radius * radius;
  const found: number[] = [];
  const isInside = (a: number, b: number, c: number, weight: number): boolean => {
    let squared = 0;
    for (let axis = 0; axis < 3; axis++) {
      const third = weight === 3 ? positions[3 * c + axis] : 0;
      const d = (positions[3 * a + axis] + positions[3 * b + axis] + third) / weight - center[axis];
      squared += d * d;
    }
    return squared <= limit;
  };
  for (let i = 0; i < flood.triangleCount; i++) {
    const t = flood.triangles[i];
    if (mode === 'face') {
      if (t === seedTriangle || isInside(indices[3 * t], indices[3 * t + 1], indices[3 * t + 2], 3)) found.push(t);
    } else {
      for (let c = 3 * t; c < 3 * t + 3; c++) {
        const e = topology.triangleEdges[c];
        if (isInside(topology.edges[2 * e], topology.edges[2 * e + 1], 0, 2)) found.push(e);
      }
    }
  }
  return { mode, elements: sortedUnique(Uint32Array.from(found)) };
}

/** Point-in-polygon test by the even-odd rule; polygon edges are binned by height so long lassos stay fast */
class PolygonTest {
  private readonly minX: number;
  private readonly maxX: number;
  private readonly minY: number;
  private readonly maxY: number;
  private readonly rows: number[][] = [];
  private readonly polygon: readonly [number, number][];

  constructor(polygon: readonly [number, number][]) {
    this.polygon = polygon;
    let [minX, maxX, minY, maxY] = [Infinity, -Infinity, Infinity, -Infinity];
    for (const [x, y] of polygon) {
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
    [this.minX, this.maxX, this.minY, this.maxY] = [minX, maxX, minY, maxY];
    const rowCount = Math.max(1, Math.min(256, polygon.length));
    for (let r = 0; r < rowCount; r++) this.rows.push([]);
    for (let i = 0; i < polygon.length; i++) {
      const y0 = polygon[i][1];
      const y1 = polygon[(i + 1) % polygon.length][1];
      const last = this.rowOf(Math.max(y0, y1));
      for (let r = this.rowOf(Math.min(y0, y1)); r <= last; r++) this.rows[r].push(i);
    }
  }

  private rowOf(y: number): number {
    const height = this.maxY - this.minY;
    const row = height > 0 ? Math.floor(((y - this.minY) / height) * this.rows.length) : 0;
    return Math.min(this.rows.length - 1, Math.max(0, row));
  }

  contains(x: number, y: number): boolean {
    if (!(x >= this.minX && x <= this.maxX && y >= this.minY && y <= this.maxY)) return false;
    const { polygon } = this;
    let inside = false;
    for (const i of this.rows[this.rowOf(y)]) {
      const [x0, y0] = polygon[i];
      const [x1, y1] = polygon[(i + 1) % polygon.length];
      if (y0 > y !== y1 > y && x < x0 + ((y - y0) / (y1 - y0)) * (x1 - x0)) inside = !inside;
    }
    return inside;
  }
}

/** Vertices are tested at their position, edges at their midpoint, faces at their centroid */
function withinScreenPolygon(
  topology: MeshTopology,
  polygon: [number, number][],
  viewProjection: ArrayLike<number>,
  mode: SelectionMode,
  options: { visibleOnly?: boolean; eye?: Vec3; accept?: (element: number, point: Vec3) => boolean } = {},
): Selection {
  if (polygon.length < 3) return { mode, elements: new Uint32Array(0) };
  const { positions, indices } = topology.mesh;
  const m = viewProjection;
  const test = new PolygonTest(polygon);
  const { accept } = options;
  const facing = options.visibleOnly ? facingFlags(topology, m, options.eye, mode) : null;
  const count = elementCount(topology, mode);
  const out = new Uint8Array(count);
  for (let element = 0; element < count; element++) {
    if (facing && !facing[element]) continue;
    let x: number;
    let y: number;
    let z: number;
    if (mode === 'vertex') {
      x = positions[3 * element];
      y = positions[3 * element + 1];
      z = positions[3 * element + 2];
    } else if (mode === 'edge') {
      const a = 3 * topology.edges[2 * element];
      const b = 3 * topology.edges[2 * element + 1];
      x = (positions[a] + positions[b]) / 2;
      y = (positions[a + 1] + positions[b + 1]) / 2;
      z = (positions[a + 2] + positions[b + 2]) / 2;
    } else {
      const a = 3 * indices[3 * element];
      const b = 3 * indices[3 * element + 1];
      const c = 3 * indices[3 * element + 2];
      x = (positions[a] + positions[b] + positions[c]) / 3;
      y = (positions[a + 1] + positions[b + 1] + positions[c + 1]) / 3;
      z = (positions[a + 2] + positions[b + 2] + positions[c + 2]) / 3;
    }
    const w = m[3] * x + m[7] * y + m[11] * z + m[15];
    if (!(w > 0)) continue; // behind the camera
    const screenX = (m[0] * x + m[4] * y + m[8] * z + m[12]) / w;
    const screenY = (m[1] * x + m[5] * y + m[9] * z + m[13]) / w;
    if (!test.contains(screenX, screenY)) continue;
    if (accept && !accept(element, [x, y, z])) continue;
    out[element] = 1;
  }
  return { mode, elements: collect(out) };
}

/** Elements with at least one triangle that faces the viewer */
function facingFlags(topology: MeshTopology, m: ArrayLike<number>, eye: Vec3 | undefined, mode: SelectionMode): Uint8Array {
  const { positions, indices } = topology.mesh;
  const faces = new Uint8Array(indices.length / 3);
  for (let t = 0, c = 0; t < faces.length; t++, c += 3) {
    const a = 3 * indices[c];
    const b = 3 * indices[c + 1];
    const d = 3 * indices[c + 2];
    if (eye) {
      const ux = positions[b] - positions[a];
      const uy = positions[b + 1] - positions[a + 1];
      const uz = positions[b + 2] - positions[a + 2];
      const vx = positions[d] - positions[a];
      const vy = positions[d + 1] - positions[a + 1];
      const vz = positions[d + 2] - positions[a + 2];
      const towards =
        (uy * vz - uz * vy) * (eye[0] - positions[a]) +
        (uz * vx - ux * vz) * (eye[1] - positions[a + 1]) +
        (ux * vy - uy * vx) * (eye[2] - positions[a + 2]);
      faces[t] = towards > 0 ? 1 : 0;
    } else {
      // Without an eye point the winding on the screen tells the side
      const [ax, ay, aw] = project(m, positions, a);
      const [bx, by, bw] = project(m, positions, b);
      const [cx, cy, cw] = project(m, positions, d);
      faces[t] = ax * (by * cw - bw * cy) - ay * (bx * cw - bw * cx) + aw * (bx * cy - by * cx) > 0 ? 1 : 0;
    }
  }
  if (mode === 'face') return faces;
  const flags = new Uint8Array(elementCount(topology, mode));
  const corners = mode === 'edge' ? topology.triangleEdges : indices;
  for (let c = 0; c < corners.length; c++) if (faces[(c / 3) | 0]) flags[corners[c]] = 1;
  return flags;
}

function project(m: ArrayLike<number>, positions: Float32Array, i: number): Vec3 {
  const x = positions[i];
  const y = positions[i + 1];
  const z = positions[i + 2];
  return [
    m[0] * x + m[4] * y + m[8] * z + m[12],
    m[1] * x + m[5] * y + m[9] * z + m[13],
    m[3] * x + m[7] * y + m[11] * z + m[15],
  ];
}

export const selection: SelectionApi = {
  combine,
  expand,
  contract,
  invert,
  connected,
  convert,
  toFaces: (topology, selected) => convert(topology, selected, 'face').elements,
  toVertices: (topology, selected) => convert(topology, selected, 'vertex').elements,
  withinSphere,
  withinScreenPolygon,
  boundaryLoops: (topology) => findBoundaryLoops(topology).loops,
};
