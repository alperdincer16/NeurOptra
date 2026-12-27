/**
 * The geometry engine in the calling thread. The worker runs exactly this object; tests and
 * tools can use it directly.
 */
import { checkSolidity } from './audit';
import { CarveSessions } from './carve';
import { surfaceClearance } from './clearance';
import { decodeMesh, encodeMesh } from './codec';
import { GeometryError, type GeometryApi } from './contract';
import { booleanMeshes, splitByPlane, splitBySolid, subtractTools, toolMesh } from './cut';
import { surfaceDeviation } from './deviation';
import { lodIndices } from './lod';
import { measureMesh } from './measure';
import { mergeMeshes } from './parts';
import { pathClearance, pathInside } from './path';
import { meshQuality } from './quality';
import { sectionMesh } from './section';
import { deleteFaces, extractFaces, separateParts } from './separate';
import { smoothMesh } from './smooth';
import { subdivideMesh } from './subdivide';
import { assertMesh } from './validate';

const pending = (): Promise<never> =>
  Promise.reject(new GeometryError('internal', 'This operation is not available yet.'));

export function createGeometryEngine(): GeometryApi {
  const sessions = new CarveSessions();
  return {
    async checkSolid(mesh) {
      assertMesh(mesh);
      return checkSolidity(mesh);
    },
    boolean: booleanMeshes,
    subtractTools,
    splitBySolid,
    splitByPlane,
    async toolMesh(tool) {
      return toolMesh(tool);
    },
    carveBegin: (target) => sessions.begin(target),
    carve: (session, tools) => sessions.carve(session, tools),
    async carveEnd(session) {
      sessions.end(session);
    },

    async measure(mesh) {
      assertMesh(mesh);
      return measureMesh(mesh);
    },
    async quality(mesh, options) {
      assertMesh(mesh);
      return meshQuality(mesh, options?.selfIntersections);
    },
    async deviation(mesh, reference) {
      return surfaceDeviation(mesh, reference);
    },
    async clearance(a, b) {
      return surfaceClearance(a, b);
    },
    async pathClearance(path, mesh) {
      return pathClearance(path, mesh);
    },
    async pathInside(path, mesh) {
      return pathInside(path, mesh);
    },
    async section(mesh, plane) {
      return sectionMesh(mesh, plane);
    },

    async smooth(mesh, options) {
      return smoothMesh(mesh, options);
    },
    simplify: pending,
    remesh: pending,
    async subdivide(mesh, options) {
      return subdivideMesh(mesh, options);
    },
    repair: pending,
    makeWatertight: pending,
    fillHoles: pending,
    extrude: pending,
    thicken: pending,
    async deleteFaces(mesh, faces) {
      return deleteFaces(mesh, faces);
    },
    async extractFaces(mesh, faces) {
      return extractFaces(mesh, faces);
    },
    async separate(mesh) {
      return separateParts(mesh);
    },
    async merge(meshes) {
      return mergeMeshes(meshes);
    },

    meshFromMask: pending,
    maskFromMesh: pending,

    async encode(mesh) {
      return encodeMesh(mesh);
    },
    async decode(npmg) {
      return decodeMesh(npmg);
    },
    async lodIndices(mesh, targetTriangles) {
      assertMesh(mesh);
      return lodIndices(mesh, targetTriangles);
    },
  };
}
