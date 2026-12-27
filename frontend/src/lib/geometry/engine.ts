/**
 * The geometry engine in the calling thread. The worker runs exactly this object; tests and
 * tools can use it directly.
 */
import { checkSolidity } from './audit';
import { CarveSessions } from './carve';
import { surfaceClearance } from './clearance';
import { decodeMesh, encodeMesh } from './codec';
import type { GeometryApi } from './contract';
import { booleanMeshes, splitByPlane, splitBySolid, subtractTools, toolMesh } from './cut';
import { surfaceDeviation } from './deviation';
import { extrudeFaces, thickenSurface } from './extrude';
import { fillHoles } from './fill';
import { lodIndices } from './lod';
import { measureMesh } from './measure';
import { mergeMeshes } from './parts';
import { pathClearance, pathInside } from './path';
import { meshQuality } from './quality';
import { remeshSurface } from './remesh';
import { repairMesh } from './repair';
import { sectionMesh } from './section';
import { deleteFaces, extractFaces, separateParts } from './separate';
import { simplifyMesh } from './simplify';
import { smoothMesh } from './smooth';
import { subdivideMesh } from './subdivide';
import { assertMesh } from './validate';
import { maskFromMesh, meshFromMask } from './voxel';
import { makeWatertight } from './watertight';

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
      assertMesh(mesh);
      return sectionMesh(mesh, plane);
    },

    async smooth(mesh, options) {
      return smoothMesh(mesh, options);
    },
    async simplify(mesh, options) {
      return simplifyMesh(mesh, options);
    },
    async remesh(mesh, options) {
      return remeshSurface(mesh, options);
    },
    async subdivide(mesh, options) {
      return subdivideMesh(mesh, options);
    },
    async repair(mesh, options) {
      return repairMesh(mesh, options);
    },
    async makeWatertight(mesh, options) {
      return makeWatertight(mesh, options);
    },
    async fillHoles(mesh, options) {
      return fillHoles(mesh, options);
    },
    async extrude(mesh, options) {
      return extrudeFaces(mesh, options);
    },
    async thicken(mesh, options) {
      return thickenSurface(mesh, options);
    },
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
      for (const mesh of meshes) assertMesh(mesh);
      return mergeMeshes(meshes);
    },

    async meshFromMask(mask, grid, options) {
      return meshFromMask(mask, grid, options?.smoothIterations);
    },
    async maskFromMesh(mesh, grid) {
      return maskFromMesh(mesh, grid);
    },

    async encode(mesh) {
      assertMesh(mesh);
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
