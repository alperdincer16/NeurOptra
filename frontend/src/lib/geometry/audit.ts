/** Is a surface closed, manifold and consistently oriented, and if not, what is wrong with it? */
import { buildEdgeTable, isCollapsed, type EdgeTable } from './connectivity';
import { GeometryError, type SolidCheck } from './contract';
import { findBoundaryLoops } from './loops';
import { vertexCount, type MeshData } from './mesh';
import { measureParts, partsInsideOut, type PartSizes } from './outward';
import { buildTopology } from './topology';
import { plural } from './validate';
import { mergeEqualVertices, applyMerge } from './weld';

export interface EdgeAudit {
  /** Edges with a single triangle */
  boundary: number;
  /** Edges where more than two triangles meet */
  nonManifold: number;
  /** Edges whose two triangles face opposite ways */
  misoriented: number;
  /** Edges where the directions of the triangles do not cancel. Zero means the surface encloses a volume. */
  unbalanced: number;
}

export function auditEdges(indices: Uint32Array, table: EdgeTable): EdgeAudit {
  const { cornerEdges, edgeUse } = table;
  const direction = new Int32Array(edgeUse.length);
  for (let c = 0; c < indices.length; c += 3) {
    if (isCollapsed(indices, c)) continue;
    const a = indices[c];
    const b = indices[c + 1];
    const d = indices[c + 2];
    direction[cornerEdges[c]] += a < b ? 1 : -1;
    direction[cornerEdges[c + 1]] += b < d ? 1 : -1;
    direction[cornerEdges[c + 2]] += d < a ? 1 : -1;
  }
  const audit: EdgeAudit = { boundary: 0, nonManifold: 0, misoriented: 0, unbalanced: 0 };
  for (let e = 0; e < edgeUse.length; e++) {
    if (edgeUse[e] === 1) audit.boundary++;
    else if (edgeUse[e] > 2) audit.nonManifold++;
    if (direction[e] !== 0) {
      audit.unbalanced++;
      if (edgeUse[e] === 2) audit.misoriented++;
    }
  }
  return audit;
}

/** Whether every edge is balanced, so that inside and outside are defined everywhere */
export function isClosed(mesh: MeshData): boolean {
  if (mesh.indices.length === 0) return false;
  return auditEdges(mesh.indices, buildEdgeTable(mesh.indices, vertexCount(mesh))).unbalanced === 0;
}

/**
 * The mesh in a form whose index buffer is closed: the mesh itself, or, for triangle soups whose
 * neighbors repeat their vertices, the mesh with exactly coinciding vertices merged. Null when
 * the surface is open either way.
 */
export const closedForm = (mesh: MeshData): MeshData | null => closeUp(mesh)?.mesh ?? null;

/** The closed form together with its edges */
function closeUp(mesh: MeshData): { mesh: MeshData; table: EdgeTable } | null {
  if (mesh.indices.length === 0) return null;
  const table = buildEdgeTable(mesh.indices, vertexCount(mesh));
  if (auditEdges(mesh.indices, table).unbalanced === 0) return { mesh, table };
  const merge = mergeEqualVertices(mesh.positions);
  if (merge.count === vertexCount(mesh)) return null;
  const welded = applyMerge(mesh, merge);
  const joined = buildEdgeTable(welded.indices, merge.count);
  return auditEdges(welded.indices, joined).unbalanced === 0 ? { mesh: welded, table: joined } : null;
}

/** Six times the volume under each component's triangles, summed per component around a common origin */
export function componentVolumes(mesh: MeshData, ofTriangle: Uint32Array, count: number): Float64Array {
  const { positions, indices } = mesh;
  const volumes = new Float64Array(count);
  if (indices.length === 0) return volumes;
  // Coordinates relative to a point of the mesh keep the products small and the sum accurate
  const ox = positions[3 * indices[0]];
  const oy = positions[3 * indices[0] + 1];
  const oz = positions[3 * indices[0] + 2];
  for (let c = 0, t = 0; c < indices.length; c += 3, t++) {
    const a = 3 * indices[c];
    const b = 3 * indices[c + 1];
    const d = 3 * indices[c + 2];
    const ax = positions[a] - ox;
    const ay = positions[a + 1] - oy;
    const az = positions[a + 2] - oz;
    const bx = positions[b] - ox;
    const by = positions[b + 1] - oy;
    const bz = positions[b + 2] - oz;
    const cx = positions[d] - ox;
    const cy = positions[d + 1] - oy;
    const cz = positions[d + 2] - oz;
    volumes[ofTriangle[t]] += (ax * (by * cz - bz * cy) + ay * (bz * cx - bx * cz) + az * (bx * cy - by * cx)) / 6;
  }
  return volumes;
}

/** Signed volume enclosed by the triangles; negative when the surface is inside out */
export function signedVolume(mesh: MeshData): number {
  return componentVolumes(mesh, new Uint32Array(mesh.indices.length / 3), 1)[0];
}

/** Checks whether a mesh can take part in Boolean operations and says in plain words what prevents it */
export function checkSolidity(mesh: MeshData, what = 'This surface'): SolidCheck {
  const problem = examine(mesh, what).problem;
  return { solid: problem === null, problem };
}

/** The closed form of a mesh that passes this check and its parts, or a GeometryError with the reason */
export function requireSolid(mesh: MeshData, what = 'This surface'): { closed: MeshData; parts: PartSizes } {
  const examined = examine(mesh, what);
  if (examined.problem === null) return examined;
  throw new GeometryError('not_solid', examined.problem);
}

function examine(mesh: MeshData, what: string): { closed: MeshData; parts: PartSizes; problem: null } | { problem: string } {
  if (mesh.indices.length === 0) return { problem: `${what} is empty.` };
  const closed = closeUp(mesh);
  if (!closed) return { problem: describeOpenings(mesh, what) };
  const parts = measureParts(closed.mesh, closed.table);
  const problem = describeVolume(closed.mesh, parts, what);
  return problem === null ? { closed: closed.mesh, parts, problem } : { problem };
}

/** Volume that no figure shows. Smoothing and rounding leave specks this small in reconstructed surfaces. */
const UNSEEN_MM3 = 1;

/** Why a closed surface is not a solid all the same: a part is inside out, or it encloses nothing */
function describeVolume(closed: MeshData, parts: PartSizes, what: string): string | null {
  let total = 0;
  let negative = 0;
  for (const volume of parts.volume) {
    total += volume;
    if (volume < 0) negative -= volume;
  }
  const unseen = Math.min(UNSEEN_MM3, (total + 2 * negative) / 100);
  if (negative > unseen) {
    // Most parts with a negative volume are cavities. That of the others would be subtracted from nothing.
    const turned = partsInsideOut(closed, parts);
    let wrong = 0;
    let right = 0;
    parts.volume.forEach((volume, part) => {
      if (!turned?.[part]) right += Math.abs(volume);
      else if (volume < 0) wrong -= volume;
    });
    if (turned && wrong > unseen) {
      if (right <= unseen) return `${what} is inside out. Use Repair to turn it the right way.`;
      const many = turned.reduce((sum, isTurned) => sum + isTurned, 0);
      // Nothing but the place tells which of the two it is. Repair takes it for a part.
      if (many === 1) return `${what} has a part that is inside out, or a cavity that lies largely outside. If it is a part, use Repair to turn it the right way.`;
      return `${what} has ${plural(many, 'part')} that are inside out, or cavities that lie largely outside. If they are parts, use Repair to turn them the right way.`;
    }
  }
  if (total > 0) return null;
  return negative > unseen ? `${what} encloses no volume.` : `${what} is flat and encloses no volume. Use Thicken to give it a thickness.`;
}

function describeOpenings(mesh: MeshData, what: string): string {
  const merge = mergeEqualVertices(mesh.positions);
  const welded = merge.count === vertexCount(mesh) ? mesh : applyMerge(mesh, merge);
  const topology = buildTopology(welded);
  const audit = auditEdges(welded.indices, buildEdgeTable(welded.indices, vertexCount(welded)));
  const { loops, openChains } = findBoundaryLoops(topology);
  const holes = loops.length + openChains.length;
  if (audit.nonManifold > 0 && audit.unbalanced > audit.boundary) {
    return `${what} has ${plural(audit.nonManifold, 'place')} where more than two triangles meet at one edge. Use Repair first.`;
  }
  if (holes > 0) return `${what} has ${plural(holes, 'hole')}. Use Repair > Fill holes first.`;
  if (audit.misoriented > 0) {
    return `${what} has ${plural(audit.misoriented, 'place')} where neighboring triangles face opposite ways. Use Repair first.`;
  }
  return `${what} is not a closed solid. Use Repair first.`;
}

/** The closed form of a mesh, or a GeometryError that explains what is missing */
export function requireClosed(mesh: MeshData, what = 'This surface'): MeshData {
  const closed = closedForm(mesh);
  if (closed) return closed;
  throw new GeometryError('not_solid', checkSolidity(mesh, what).problem ?? `${what} is not a closed solid.`);
}
