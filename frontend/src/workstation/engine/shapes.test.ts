import { describe, expect, it } from 'vitest';
import type { Trajectory, Vec3 } from '@/lib/api/types';
import { checkSolidity } from '@/lib/geometry/audit';
import { measureMesh } from '@/lib/geometry/measure';
import type { MeshData } from '@/lib/geometry/mesh';
import { dist } from '@/lib/vec';
import { contactCenters, corridorMesh, implantParts, smallContour, sphereMesh, sweep } from './shapes';

const trajectory = (points: Vec3[], corridor: Trajectory['corridor']): Trajectory =>
  ({ id: 't', name: '', purpose: 'surgical', points, color: '#fff', visible: true, preferred: false, corridor, implant: null, notes: '', created_at: '' });

describe('swept shapes', () => {
  it('makes closed solids of the right volume, also with bends', () => {
    const cylinder = sweep([[0, 0, 0], [0, 0, 50]], [5, 5], 96);
    expect(checkSolidity(cylinder).solid).toBe(true);
    expect(measureMesh(cylinder).volumeMm3! / (Math.PI * 25 * 50)).toBeCloseTo(1, 2);
    const bent = sweep([[0, 0, 0], [0, 0, 40], [0, 25, 70]], [4, 4, 4], 64);
    expect(checkSolidity(bent).solid).toBe(true);
    // A mitered tube has the volume of its axis length times its cross-section.
    expect(measureMesh(bent).volumeMm3! / (Math.PI * 16 * (40 + Math.hypot(25, 30)))).toBeCloseTo(1, 1);
    expect(checkSolidity(sphereMesh([1, 2, 3], 4)).solid).toBe(true);
  });

  it('draws a corridor as it is opened: from in front of the entry on, where a cone is wider still', () => {
    const extent = ({ positions }: MeshData) => [0, 1, 2].map((axis) => {
      const values = Array.from(positions).filter((_, i) => i % 3 === axis);
      return [Math.min(...values), Math.max(...values)].map((v) => Math.round(v * 10) / 10);
    });
    // 18 mm in front of the entry, 1.5 times its radius, the cone has a radius of 16.8 mm.
    const cone = corridorMesh(trajectory([[0, 0, 0], [30, 0, 0]], { shape: 'cone', entry_radius_mm: 12, target_radius_mm: 4 }))!;
    expect(extent(cone)).toEqual([[-18, 30], [-16.8, 16.8], [-16.8, 16.8]]);
    expect(measureMesh(cone).volumeMm3! / ((Math.PI * 48 * (16.8 ** 2 + 16.8 * 4 + 16)) / 3)).toBeCloseTo(1, 2);
    // A bend that was set onto the entry gives the first part no direction. The corridor still points to the target.
    const tube = corridorMesh(trajectory([[0, 0, 0], [0, 0, 0], [30, 0, 0]], { shape: 'cylinder', entry_radius_mm: 5, target_radius_mm: 2 }))!;
    expect(extent(tube)).toEqual([[-7.5, 30], [-5, 5], [-5, 5]]);
  });

  it('places screws from the entry point and electrode contacts from the tip', () => {
    const [shaft] = implantParts([[0, 0, 0], [0, 40, 0]], { kind: 'screw', diameter_mm: 6, length_mm: 45, head_diameter_mm: 12, head_length_mm: 8 });
    let reach = 0;
    for (let i = 1; i < shaft.mesh.positions.length; i += 3) reach = Math.max(reach, shaft.mesh.positions[i]);
    expect(reach).toBeCloseTo(45, 1);
    const centers = contactCenters([[0, 0, 60], [0, 0, 0]], { kind: 'electrode', diameter_mm: 1.27, contacts: 4, contact_length_mm: 1.5, contact_spacing_mm: 0.5, tip_length_mm: 1.5 });
    expect(centers.map((c) => c[2])).toEqual([2.25, 4.25, 6.25, 8.25]);
  });

  it('cuts a corridor with a slice plane', () => {
    const tube = sweep([[0, 0, -20], [0, 0, 20]], [6, 6], 64);
    const outline = smallContour(tube, [0, 0, 1], 3);
    expect(outline.length).toBeGreaterThanOrEqual(64);
    for (const [a] of outline) expect(dist(a, [0, 0, 3])).toBeCloseTo(6, 0);
  });
});
