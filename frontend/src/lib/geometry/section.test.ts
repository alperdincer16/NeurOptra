import { describe, expect, it } from 'vitest';
import type { Plane } from './contract';
import type { MeshData, Vec3 } from './mesh';
import { mergeMeshes } from './parts';
import { sectionMesh } from './section';
import { box, brainlike, flipped, icosphere, randomizer, sheet, soup, torus, tube, withoutFaces } from './testing/shapes';

const at = (normal: Vec3, distance: number): Plane => ({ normal, constant: -distance });

function randomDirection(random: () => number): Vec3 {
  const z = 2 * random() - 1;
  const phi = 2 * Math.PI * random();
  return [Math.sqrt(1 - z * z) * Math.cos(phi), Math.sqrt(1 - z * z) * Math.sin(phi), z];
}

/** Cross-section area from the divergence theorem: the volumes on both sides of two close planes */
function areaByVolume(mesh: MeshData, { normal, constant }: Plane): number {
  const step = 0.01;
  const frontVolume = (c: number): number => {
    let volume = 0;
    for (let t = 0; t < mesh.indices.length; t += 3) {
      // clip each triangle's prism to the front side; height above the plane
      const p = [0, 1, 2].map((k) => {
        const v = 3 * mesh.indices[t + k];
        return [mesh.positions[v], mesh.positions[v + 1], mesh.positions[v + 2]];
      });
      const h = p.map((q) => q[0] * normal[0] + q[1] * normal[1] + q[2] * normal[2] + c);
      const clipped: number[][] = [];
      const heights: number[] = [];
      for (let k = 0; k < 3; k++) {
        const n = (k + 1) % 3;
        if (h[k] >= 0) {
          clipped.push(p[k]);
          heights.push(h[k]);
        }
        if (h[k] >= 0 !== h[n] >= 0) {
          const s = h[k] / (h[k] - h[n]);
          clipped.push(p[k].map((x, i) => x + s * (p[n][i] - x)));
          heights.push(0);
        }
      }
      for (let k = 1; k + 1 < clipped.length; k++) {
        const u = clipped[k].map((x, i) => x - clipped[0][i]);
        const v = clipped[k + 1].map((x, i) => x - clipped[0][i]);
        const shadow =
          ((u[1] * v[2] - u[2] * v[1]) * normal[0] + (u[2] * v[0] - u[0] * v[2]) * normal[1] + (u[0] * v[1] - u[1] * v[0]) * normal[2]) / 2;
        volume += (shadow * (heights[0] + heights[k] + heights[k + 1])) / 3;
      }
    }
    return volume;
  };
  return (frontVolume(constant + step) - frontVolume(constant - step)) / (2 * step);
}

describe('sectionMesh', () => {
  it('outlines a sphere with one closed circle', () => {
    const { loops, areaMm2 } = sectionMesh(icosphere(10, 40), at([0, 0, 1], 6));
    expect(loops).toHaveLength(1);
    expect(loops[0].closed).toBe(true);
    expect(areaMm2! / (Math.PI * 64)).toBeCloseTo(1, 2);
    const { points } = loops[0];
    for (let i = 0; i < points.length; i += 3) {
      expect(points[i + 2]).toBeCloseTo(6, 5);
      expect(Math.hypot(points[i], points[i + 1])).toBeCloseTo(8, 1);
      const j = (i + 3) % points.length;
      expect(points[i] * points[j + 1] - points[i + 1] * points[j]).toBeGreaterThan(0); // counter-clockwise
    }
  });

  it('subtracts holes', () => {
    const { loops, areaMm2 } = sectionMesh(torus(10, 3, 120, 60), at([0, 0, 1], 0));
    expect(loops).toHaveLength(2);
    expect(areaMm2! / (Math.PI * (169 - 49))).toBeCloseTo(1, 2);
    const hollow = mergeMeshes([icosphere(10, 20), flipped(icosphere(5, 20))]);
    expect(sectionMesh(hollow, at([1, 0, 0], 0)).areaMm2! / (Math.PI * 75)).toBeCloseTo(1, 1);
  });

  it('has the area that volume differences predict, for any plane', () => {
    const random = randomizer(8);
    const mesh = brainlike(40, 24, 3, 0.12);
    for (let i = 0; i < 25; i++) {
      const plane = at(randomDirection(random), 60 * random() - 30);
      const { loops, areaMm2 } = sectionMesh(mesh, plane);
      expect(loops.every((loop) => loop.closed)).toBe(true);
      expect(areaMm2! / areaByVolume(mesh, plane)).toBeCloseTo(1, 3);
    }
  });

  it('copes with planes through vertices, edges and faces', () => {
    const cube = box([2, 2, 2], 4);
    expect(sectionMesh(cube, at([0, 0, 1], 0)).areaMm2).toBeCloseTo(4, 5);
    expect(sectionMesh(cube, at([0, 0, 1], 0.5)).areaMm2).toBeCloseTo(4, 5);
    expect(sectionMesh(cube, at([Math.SQRT1_2, Math.SQRT1_2, 0], 0)).areaMm2).toBeCloseTo(4 * Math.SQRT2, 5);
    // on the top face the cube still counts, one step further it does not
    expect(sectionMesh(cube, at([0, 0, 1], 1)).areaMm2).toBeCloseTo(4, 5);
    expect(sectionMesh(cube, at([0, 0, 1], 1.001))).toEqual({ loops: [], areaMm2: 0 });
    for (const { points } of sectionMesh(cube, at([0, 0, 1], 0)).loops) {
      for (let i = 0; i < points.length; i += 3) {
        const j = (i + 3) % points.length;
        expect(points.slice(i, i + 3)).not.toEqual(points.slice(j, j + 3));
      }
    }
  });

  it('marks outlines of open surfaces as open and gives no area for them', () => {
    const { loops, areaMm2 } = sectionMesh(sheet(10, 10, 5, 5), at([1, 0, 0], 0.3));
    expect(loops).toHaveLength(1);
    expect(loops[0].closed).toBe(false);
    expect(areaMm2).toBeNull();
    const cut = withoutFaces(icosphere(10, 10), (t) => t % 97 === 0);
    expect(sectionMesh(cut, at([0, 0, 1], 0.1)).loops.length).toBeGreaterThan(0);
    // both ends of the open tube are away from the plane: the outline is closed
    expect(sectionMesh(tube(3, 10, 40, 10), at([0, 0, 1], 5)).areaMm2! / (Math.PI * 9)).toBeCloseTo(1, 1);
  });

  it('does not fail on soups, flipped triangles and empty meshes', () => {
    expect(sectionMesh(soup(icosphere(5, 4)), at([0, 0, 1], 0.1)).loops.length).toBeGreaterThan(0);
    const mixed = icosphere(5, 8);
    for (let c = 0; c < mixed.indices.length; c += 9) [mixed.indices[c], mixed.indices[c + 1]] = [mixed.indices[c + 1], mixed.indices[c]];
    const { loops } = sectionMesh(mixed, at([0, 0, 1], 0.1));
    expect(loops).toHaveLength(1);
    expect(loops[0].closed).toBe(true);
    expect(sectionMesh({ positions: new Float32Array(0), indices: new Uint32Array(0) }, at([0, 0, 1], 0))).toEqual({ loops: [], areaMm2: 0 });
  });
});
