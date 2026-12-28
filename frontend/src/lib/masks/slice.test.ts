import { describe, expect, it } from 'vitest';
import { along, cross, dot, invertAffine, normalize, rotate, sub, transformPoint, type Vec3 } from '@/lib/vec';
import { brushVoxels, gridAxes, layerAxis, layerDrift, outlineVoxels, sliceLayer, voxelCenterNear, voxelOnSlice, type VoxelGrid, type VoxelSet } from './slice';

type Triad = [Vec3, Vec3, Vec3];
const STRAIGHT: Triad = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
function grid(dims: Vec3, spacing: Vec3, directions: Triad = STRAIGHT, origin: Vec3 = [0, 0, 0]): VoxelGrid {
  const worldFromVoxel = [...directions[0].map((v) => v * spacing[0]), 0, ...directions[1].map((v) => v * spacing[1]), 0, ...directions[2].map((v) => v * spacing[2]), 0, ...origin, 1];
  return { dims, worldFromVoxel, voxelFromWorld: invertAffine(worldFromVoxel) };
}
/** A grid turned about the left-right axis, as an oblique axial acquisition is. */
const tilted = (degrees: number): Triad => {
  const a = (degrees * Math.PI) / 180;
  return [[1, 0, 0], [0, Math.cos(a), Math.sin(a)], [0, -Math.sin(a), Math.cos(a)]];
};
function voxels(set: VoxelSet): Vec3[] {
  const out: Vec3[] = [];
  for (let k = set.box.min[2]; k < set.box.max[2]; k++) for (let j = set.box.min[1]; j < set.box.max[1]; j++) for (let i = set.box.min[0]; i < set.box.max[0]; i++) if (set.has(i, j, k)) out.push([i, j, k]);
  return out;
}
const world = (g: VoxelGrid, voxel: Vec3): Vec3 => transformPoint(g.worldFromVoxel, voxel);

describe('the voxel layer of a slice', () => {
  it('is one whole layer for a plane that lies between two, whatever rounding does', () => {
    const g = grid([64, 64, 56], [0.8, 0.8, 0.8], STRAIGHT, [-25.23, -26.73, -19.69]);
    for (const noise of [0, 3e-13, -3e-13, 7e-12, -7e-12]) {
      const through = world(g, [31.5, 31.5, 27.5 + noise]);
      const layer = sliceLayer(g, through, [0, 0, 1]);
      expect(layer.axis).toBe(2);
      expect(layer.drift).toBe(0);
      expect([layer.at(0, 0, 0), layer.at(63, 0, 0), layer.at(17, 63, 0)]).toEqual([28, 28, 28]);
      const taken = voxels(brushVoxels(g, through, world(g, [40, 33, 27.5 + noise]), 3, [0, 0, 1]));
      expect(taken.length).toBeGreaterThan(50);
      expect(new Set(taken.map((v) => v[2]))).toEqual(new Set([28]));
    }
    // In the middle of a layer and looking from the other side it is that layer.
    expect(sliceLayer(g, world(g, [3, 4, 12]), [0, 0, -1]).at(9, 9, 9)).toBe(12);
    expect(sliceLayer(g, world(g, [3, 4, 12.4]), [0, 0, 1]).at(9, 9, 9)).toBe(12);
    expect(sliceLayer(g, world(g, [3, 4, 12.6]), [0, 0, 1]).at(9, 9, 9)).toBe(13);
  });

  it('runs its lines along the axis that leads farthest across the plane, and names the layers by direction', () => {
    // Long voxels, tilted by 20 degrees, seen on the coronal plane: a step along the long axis crosses the
    // plane by 1.7 mm, one along the anterior-posterior axis by 0.47 mm.
    const g = grid([40, 40, 12], [0.5, 0.5, 5], tilted(20));
    expect(sliceLayer(g, [0, 0, 0], [0, 1, 0]).axis).toBe(2);
    // The layers most nearly parallel to the coronal plane are those across the anterior-posterior axis all the same.
    expect(layerAxis(g.worldFromVoxel, [0, 1, 0])).toBe(1);
    expect(layerAxis(grid([40, 40, 12], [0.5, 0.5, 5], tilted(6)).worldFromVoxel, [0, 1, 0])).toBe(1);
    expect(layerAxis(g.worldFromVoxel, [0, 0, 1])).toBe(2);
    expect(layerAxis(g.worldFromVoxel, [-1, 0, 0])).toBe(0);
  });
});

describe('what a tool takes on a slice', () => {
  interface Plane { right: Vec3; up: Vec3; normal: Vec3; center: Vec3 }
  /** Distance between two pixels in mm. */
  const PIXEL = 0.15;
  /**
   * The voxels a pane shows around the middle of a plane. The rule is that of the shader
   * (engine/slice-renderer.ts): a pixel shows the voxel whose cell it lies in.
   */
  function shown(g: VoxelGrid, { center, right, up }: Plane, halfMm: number): Vec3[] {
    const seen = new Map<string, Vec3>();
    const n = Math.round(halfMm / PIXEL);
    for (let y = -n; y <= n; y++) for (let x = -n; x <= n; x++) {
      const voxel = transformPoint(g.voxelFromWorld, along(along(center, right, (x + 0.37) * PIXEL), up, (y + 0.41) * PIXEL)).map((q) => Math.floor(q + 0.5)) as Vec3;
      if (voxel.every((v, a) => v >= 0 && v < g.dims[a])) seen.set(voxel.join(), voxel);
    }
    return [...seen.values()];
  }
  /** Whether a plane runs through the cell of a voxel. */
  function cuts(g: VoxelGrid, { center, normal }: Plane, [i, j, k]: Vec3): boolean {
    const sides = [-0.5, 0.5].flatMap((a) => [-0.5, 0.5].flatMap((b) => [-0.5, 0.5].map((c) => dot(sub(world(g, [i + a, j + b, k + c]), center), normal))));
    return Math.min(...sides) < 0 && Math.max(...sides) > 0;
  }
  /**
   * A tool that works on an area of a slice takes every voxel the slice shows whose center lies inside
   * it, seen from the front, none whose center lies outside it, and none that the slice does not show.
   * `inside` is how many mm a place on the slice lies inside the area, negative outside. Returns how
   * many centers lie inside.
   */
  function expectWhatIsShown(g: VoxelGrid, plane: Plane, set: VoxelSet, inside: (x: number, y: number) => number): number {
    const taken = voxels(set);
    const has = new Set(taken.map((v) => v.join()));
    let within = 0;
    const missing: string[] = [];
    const beside: string[] = [];
    for (const voxel of shown(g, plane, 9)) {
      const center = sub(world(g, voxel), plane.center);
      const deep = inside(dot(center, plane.right), dot(center, plane.up));
      if (deep > 1e-9) within++;
      if (deep > 1e-9 && !has.has(voxel.join())) missing.push(voxel.join());
      if (deep < -1e-9 && has.has(voxel.join())) beside.push(voxel.join());
    }
    expect({ missing, beside, unseen: taken.filter((v) => !cuts(g, plane, v)) }).toEqual({ missing: [], beside: [], unseen: [] });
    return within;
  }

  const spacings: Vec3[] = [[1, 1, 1], [0.5, 0.5, 3], [0.5, 0.5, 5]];
  const cases = spacings.flatMap((spacing) => [0, 0.4, 2, 6, 20, 37].map((degrees) => [spacing.join(' x '), degrees, spacing] as const));
  /** Three panes on a grid that is turned about the left-right axis and by half as much about the front-back one. */
  function panes(spacing: Vec3, degrees: number): { g: VoxelGrid; planes: Plane[] } {
    const turn = (v: Vec3) => rotate(rotate(v, [1, 0, 0], (degrees * Math.PI) / 180), [0, 1, 0], (degrees * Math.PI) / 360);
    const dims = spacing.map((mm) => Math.ceil(44 / mm)) as Vec3;
    const g = grid(dims, spacing, STRAIGHT.map(turn) as Triad, [-11.3, -9.1, -13.7]);
    const center = world(g, dims.map((n, a) => n / 2 + [0.21, -0.34, 0.13][a]) as Vec3);
    return { g, planes: [
      { right: [-1, 0, 0], up: [0, 1, 0], normal: [0, 0, 1], center },
      { right: [-1, 0, 0], up: [0, 0, 1], normal: [0, -1, 0], center },
      { right: [0, 1, 0], up: [0, 0, 1], normal: [1, 0, 0], center },
    ] };
  }

  it.each(cases)('is what the slice shows under the brush: %s mm, tilted by %d degrees', (_name, degrees, spacing) => {
    const { g, planes } = panes(spacing, degrees);
    for (const plane of planes) {
      const within = expectWhatIsShown(g, plane, brushVoxels(g, plane.center, plane.center, 5.5, plane.normal), (x, y) => 5.5 - Math.hypot(x, y));
      expect(within).toBeGreaterThan(10);
      // A stroke of 6 mm to the right and 2 mm up, 6 mm wide.
      const from = along(along(plane.center, plane.right, -3), plane.up, -1);
      const to = along(along(plane.center, plane.right, 3), plane.up, 1);
      expectWhatIsShown(g, plane, brushVoxels(g, from, to, 3, plane.normal), (x, y) => {
        const t = Math.min(1, Math.max(0, ((x + 3) * 6 + (y + 1) * 2) / 40));
        return 3 - Math.hypot(x + 3 - 6 * t, y + 1 - 2 * t);
      });
    }
  });

  it.each(cases)('is what the slice shows inside an outline: %s mm, tilted by %d degrees', (_name, degrees, spacing) => {
    // An angle: 13 mm high and wide, its arms 7 mm thick.
    const corners: [number, number][] = [[-6, -6.5], [7, -6.5], [7, 0.5], [1, 0.5], [1, 6.5], [-6, 6.5]];
    const inside = (x: number, y: number) => {
      const box = (left: number, bottom: number, right: number, top: number) => Math.min(x - left, right - x, y - bottom, top - y);
      return Math.max(box(-6, -6.5, 7, 0.5), box(-6, -6.5, 1, 6.5));
    };
    const { g, planes } = panes(spacing, degrees);
    for (const plane of planes) {
      const points = corners.map(([x, y]) => along(along(plane.center, plane.right, x), plane.up, y));
      expect(expectWhatIsShown(g, plane, outlineVoxels(g, points, plane), inside)).toBeGreaterThan(10);
      // Corners from a slice in front of this one: the outline is filled on the slice in view.
      const before = points.map((point) => along(point, plane.normal, 2.4));
      expectWhatIsShown(g, plane, outlineVoxels(g, before, plane), inside);
    }
  });

  it.each(cases)('is the voxel under the pointer when the brush is thinner than a voxel: %s mm, tilted by %d degrees', (_name, degrees, spacing) => {
    const { g, planes } = panes(spacing, degrees);
    let seed = 5;
    const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    for (const plane of planes) for (let n = 0; n < 60; n++) {
      const point = along(along(plane.center, plane.right, 16 * random() - 8), plane.up, 16 * random() - 8);
      const under = transformPoint(g.voxelFromWorld, point).map((q) => Math.floor(q + 0.5)) as Vec3;
      expect(voxels(brushVoxels(g, point, point, 1e-4, plane.normal))).toEqual([under]);
      expect(voxelOnSlice(g, point, plane.normal)).toEqual(under);
    }
  });
});

describe('the brush', () => {
  it('always takes the voxel under the pointer, and only that one when it is thinner than a voxel', () => {
    const g = grid([40, 40, 12], [0.5, 0.5, 5], STRAIGHT, [-3.1, 2.2, 7.7]);
    let seed = 11;
    const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    for (let n = 0; n < 200; n++) {
      // Sagittal: the plane lies in the layer i = 20 and the pointer is anywhere between the slice centers.
      const at: Vec3 = [20, 3 + random() * 30, 2 + random() * 8];
      const disc = voxels(brushVoxels(g, world(g, at), world(g, at), 0.1, [-1, 0, 0]));
      expect(disc).toEqual([[20, Math.floor(at[1] + 0.5), Math.floor(at[2] + 0.5)]]);
      const off: Vec3 = [at[0] + random() - 0.5, at[1], at[2]];
      const ball = voxels(brushVoxels(g, world(g, off), world(g, off), 0.1, null));
      expect(ball).toContainEqual([Math.floor(off[0] + 0.5), Math.floor(off[1] + 0.5), Math.floor(off[2] + 0.5)]);
      expect(ball.length).toBeLessThanOrEqual(2);
    }
  });

  it('takes the voxels along a thin stroke without a break', () => {
    const g = grid([40, 40, 12], [0.5, 0.5, 5]);
    // From voxel (20, 4, 3) to (20, 31, 8) on the sagittal plane, 0.2 mm wide.
    const taken = voxels(brushVoxels(g, world(g, [20, 4.2, 3.3]), world(g, [20, 31.4, 8.1]), 0.1, [-1, 0, 0]));
    expect(new Set(taken.map((v) => v[0]))).toEqual(new Set([20]));
    const path = taken.sort((a, b) => a[1] - b[1] || a[2] - b[2]);
    expect(path[0]).toEqual([20, 4, 3]);
    expect(path.at(-1)).toEqual([20, 31, 8]);
    for (let n = 1; n < path.length; n++) expect(path[n][1] - path[n - 1][1] + Math.abs(path[n][2] - path[n - 1][2])).toBe(1);
  });

  it('is round in millimetres on anisotropic voxels', () => {
    const g = grid([60, 60, 20], [0.5, 0.5, 5]);
    const center = world(g, [30, 30, 10]);
    const disc = voxels(brushVoxels(g, center, center, 12, [-1, 0, 0]));
    const reach = (axis: number) => Math.max(...disc.map((v) => v[axis])) - Math.min(...disc.map((v) => v[axis]));
    expect(reach(1)).toBe(48); // 24 mm of 0.5 mm voxels
    expect(reach(2)).toBe(4); // 24 mm of 5 mm voxels: centers within 12 mm
    const ball = voxels(brushVoxels(g, center, center, 12, null));
    expect(Math.abs(ball.length * 1.25 - (4 / 3) * Math.PI * 12 ** 3) / ((4 / 3) * Math.PI * 12 ** 3)).toBeLessThan(0.05);
  });
});

describe('an outline', () => {
  it('fills the voxels inside it in one layer', () => {
    const g = grid([64, 64, 56], [0.8, 0.8, 0.8], STRAIGHT, [-25.23, -26.73, -19.69]);
    const z = world(g, [0, 0, 27.5])[2];
    const points: Vec3[] = [[-10, -10, z], [6, -10, z], [6, 6, z], [-10, 6, z]];
    const taken = voxels(outlineVoxels(g, points, { right: [1, 0, 0], up: [0, 1, 0], normal: [0, 0, 1] }));
    expect(new Set(taken.map((v) => v[2]))).toEqual(new Set([28]));
    expect(taken.length).toBe(400);
  });
});

describe('slices and voxel layers', () => {
  it('measures how far a plane runs out of its layers', () => {
    const straight = grid([256, 256, 180], [1, 1, 1]);
    expect(layerDrift(straight, [0, 0, 1])).toEqual({ axis: 2, voxels: 0, inLayers: true });
    // Axial planes of the world leave the layers of a grid tilted by 3 degrees by tan(3°) voxels per voxel.
    const oblique = grid([61, 61, 40], [1, 1, 1], tilted(3));
    expect(layerDrift(oblique, [0, 0, 1]).voxels).toBeCloseTo(60 * Math.tan((3 * Math.PI) / 180), 6);
    expect(layerDrift(oblique, [0, 0, 1]).inLayers).toBe(false);
    // Long voxels: the drift counts in voxels of the layer axis.
    const thick = grid([1, 121, 30], [0.5, 0.5, 5], tilted(3));
    expect(layerDrift(thick, [0, 0, 1])).toMatchObject({ axis: 2, inLayers: false });
    expect(layerDrift(thick, [0, 0, 1]).voxels).toBeCloseTo((120 * 0.5 * Math.tan((3 * Math.PI) / 180)) / 5, 6);
  });

  it('counts a slice as lying in the layers only when an outline on it cannot be split between two', () => {
    // A tilt of 0.3 degrees is not seen on screen. The plane goes through the center of layer 10 at the front of the image.
    const slight = grid([64, 160, 24], [1, 1, 1], tilted(0.3));
    const axes = { right: [1, 0, 0] as Vec3, up: [0, 1, 0] as Vec3, normal: [0, 0, 1] as Vec3 };
    const at = (i: number, j: number): Vec3 => {
      const p = world(slight, [i, j, 10]);
      return [p[0], p[1], world(slight, [0, 0, 10])[2]];
    };
    const layersOf = (set: VoxelSet) => [...new Set(voxels(set).map((v) => v[2]))].sort((a, b) => a - b);
    // Near that point an outline lies in layer 10; 100 voxels further back the same plane is nearer to the next layer for part of it.
    expect(layersOf(outlineVoxels(slight, [at(10, 5), at(40, 5), at(40, 35), at(10, 35)], axes))).toEqual([10]);
    expect(layersOf(outlineVoxels(slight, [at(10, 80), at(40, 80), at(40, 110), at(10, 110)], axes)).length).toBe(2);
    expect(layerDrift(slight, axes.normal).inLayers).toBe(false);
    // On slices that follow the grid the same outline is one layer.
    const [right, up, normal] = gridAxes(slight.worldFromVoxel);
    expect(layerDrift(slight, normal).inLayers).toBe(true);
    const on = (i: number, j: number): Vec3 => world(slight, [i, j, 10]);
    expect(layersOf(outlineVoxels(slight, [on(10, 80), on(40, 80), on(40, 110), on(10, 110)], { right, up, normal }))).toEqual([10]);
  });

  it('finds slice directions that follow the grid', () => {
    // An oblique acquisition: the slices follow the voxel axes and then lie in whole layers.
    const oblique = grid([64, 64, 40], [0.9, 0.9, 3], tilted(7));
    const axes = gridAxes(oblique.worldFromVoxel);
    expect(axes.map((axis) => axis.map((v) => +v.toFixed(9)))).toEqual(tilted(7).map((axis) => axis.map((v) => +v.toFixed(9))));
    for (const normal of axes) expect(layerDrift(oblique, normal).voxels).toBeLessThan(1e-9);
    // A sagittal acquisition: the voxel axes run to posterior, inferior and right.
    const sagittal = grid([64, 64, 40], [1, 1, 1.2], [[0, -1, 0], [0, 0, -1], [1, 0, 0]]);
    expect(gridAxes(sagittal.worldFromVoxel)).toEqual([[1, 0, 0], [0, 1, 0], [0, 0, 1]]);
    // A tilted gantry: slices stacked along the table. Three planes at right angles cannot all be layers; the chosen one is.
    const sheared = grid([64, 64, 40], [0.5, 0.5, 2], [[1, 0, 0], [0, Math.cos(0.2), -Math.sin(0.2)], [0, 0, 1]]);
    for (const exact of [0, 1, 2] as const) {
      const triad = gridAxes(sheared.worldFromVoxel, exact);
      expect(layerDrift(sheared, triad[exact]).voxels).toBeLessThan(1e-9);
      expect(Math.abs(dot(triad[0], triad[1])) + Math.abs(dot(triad[1], triad[2])) + Math.abs(dot(triad[0], triad[2]))).toBeLessThan(1e-12);
      expect(dot(cross(triad[0], triad[1]), triad[2])).toBeCloseTo(1, 12);
      expect(triad.map((axis, a) => axis[a] > 0.9)).toEqual([true, true, true]);
    }
    expect(layerDrift(sheared, gridAxes(sheared.worldFromVoxel, 2)[1]).voxels).toBeGreaterThan(1);
  });

  it('puts a position on the center of its voxel', () => {
    const g = grid([64, 64, 40], [0.9, 0.9, 3], tilted(7), [-20, -30, -40]);
    expect(voxelCenterNear(g, world(g, [11.4, 12.5, 7.3]))).toEqual(world(g, [11, 13, 7]));
    expect(voxelCenterNear(g, world(g, [-5, 70, 39.6]))).toEqual(world(g, [0, 63, 39]));
    expect(normalize(gridAxes(g.worldFromVoxel)[2])).toEqual(gridAxes(g.worldFromVoxel)[2]);
  });
});
