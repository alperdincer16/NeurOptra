import { describe, expect, it } from 'vitest';
import type { Vec3 } from '@/lib/api/types';
import type { MeshData } from '@/lib/geometry/mesh';
import { mergeMeshes } from '@/lib/geometry/parts';
import { flipped, icosphere } from '@/lib/geometry/testing/shapes';
import { IDENTITY } from '@/lib/vec';
import { prepareMesh } from './mesh-prep';
import { isClipped, raycast, type HalfSpace, type SceneItem } from './scene-renderer';
import { sphereMesh } from './shapes';

function ball(id: string, center: Vec3, radius: number, clips: HalfSpace[] = [], more: Partial<SceneItem> = {}): SceneItem {
  const data = sphereMesh(center, radius);
  return { id, mesh: { data, prepared: prepareMesh(data), sphere: { center, radius } }, matrix: IDENTITY, clips, ...more } as unknown as SceneItem;
}
/** Hides everything in front of y = 0; leaves y > -10; leaves x > 0 */
const [front, back, side]: HalfSpace[] = [{ normal: [0, -1, 0], constant: 0 }, { normal: [0, 1, 0], constant: 10 }, { normal: [1, 0, 0], constant: 0 }];
/** From the front, looking to the back. Places to 5 mm, because a ball of triangles is not quite round. */
const look = (items: SceneItem[], x = 5, z = 1) => raycast(items, [x, 100, z], [0, -1, 0]).map(({ id, point, face, back: inside }) => ({ id, y: Math.round(point[1] / 5) * 5 + 0, cut: face < 0, inside }));

describe('what a ray meets', () => {
  it('is the face that a clip plane cuts, before the wall behind it', () => {
    expect(look([ball('brain', [0, 0, 0], 40)])).toEqual([{ id: 'brain', y: 40, cut: false, inside: false }, { id: 'brain', y: -40, cut: false, inside: true }]);
    expect(look([ball('brain', [0, 0, 0], 40, [front])])).toEqual([{ id: 'brain', y: 0, cut: true, inside: false }, { id: 'brain', y: -40, cut: false, inside: true }]);
    const [cut] = raycast([ball('brain', [0, 0, 0], 40, [front])], [5, 100, 0], [0, -1, 0]);
    expect(cut.normal.map((v) => v + 0)).toEqual([0, 1, 0]); // towards the viewer
    expect(cut.distance).toBeCloseTo(100, 6);
  });

  it('is that face also in a slab between two planes, where no wall is left behind it', () => {
    expect(look([ball('brain', [0, 0, 0], 40, [front, back])])).toEqual([{ id: 'brain', y: 0, cut: true, inside: false }]);
  });

  it('is nothing where another plane has taken the face away, or where the structure is not cut', () => {
    expect(look([ball('brain', [0, 0, 0], 40, [front, side])], -5)).toEqual([]);
    expect(look([ball('brain', [0, 0, 0], 40, [front, side])], 5)[0]).toMatchObject({ y: 0, cut: true });
    expect(look([ball('tumor', [0, -20, 0], 8, [front])])[0]).toMatchObject({ y: -15, cut: false });
    expect(look([ball('nose', [0, 60, 0], 8, [front])])).toEqual([]);
  });

  it('is not a face where the ray runs through a corner of a structure behind the plane', () => {
    const tumor = ball('tumor', [0, -20, 0], 8, [front]);
    const { positions } = tumor.mesh.data;
    for (let v = 0; v < positions.length; v += 3) expect(raycast([tumor], [positions[v], 100, positions[v + 2]], [0, -1, 0]).some((hit) => hit.face < 0)).toBe(false);
    const brain = ball('brain', [0, 0, 0], 40, [front]);
    const corners = brain.mesh.data.positions;
    for (let v = 0; v < corners.length; v += 3) {
      const [x, z] = [corners[v], corners[v + 2]];
      if (Math.hypot(x, z) < 38) expect(raycast([brain], [x, 100, z], [0, -1, 0])[0].face).toBe(-1);
    }
  });

  it('is the wall at the back in the space inside of a skull, and the cut face in its bone, also where a table of the bone is a part of its own', () => {
    const shell = (outer: number, inner: number): MeshData => mergeMeshes([icosphere(outer, 16), flipped(icosphere(inner, 16))]);
    for (const parts of [[], [shell(85, 82)], [shell(78, 75)], [shell(85, 82), shell(78, 75)]]) {
      const skull = ball('skull', [0, 0, 0], 85, [front], { mesh: ((data) => ({ data, prepared: prepareMesh(data), sphere: { center: [0, 0, 0], radius: 85 } }))(mergeMeshes([shell(85, 75), ...parts])) as unknown as SceneItem['mesh'] });
      expect(look([skull])[0], `${parts.length} tables`).toEqual({ id: 'skull', y: -75, cut: false, inside: false });
      for (const x of [76.5, 80, 83.5]) expect(look([skull], x)[0], `${x}`).toMatchObject({ y: 0, cut: true });
    }
  });

  it('is the smaller one of two structures that are cut in one plane, as it is drawn', () => {
    const [brain, tumor] = [ball('brain', [0, 0, 0], 40, [front]), ball('tumor', [0, 0, 0], 10, [front])];
    for (const items of [[brain, tumor], [tumor, brain]]) expect(look(items).slice(0, 2)).toMatchObject([{ id: 'tumor', cut: true }, { id: 'brain', cut: true }]);
  });

  it('is the inside of the wall where the face is not filled: in an open surface, and while the shape is being worked on', () => {
    const open = ball('dura', [0, 0, 0], 40, [front]);
    const opened = { ...open, mesh: { ...open.mesh, prepared: { ...open.mesh.prepared, closed: false } } } as SceneItem;
    for (const item of [opened, ball('dura', [0, 0, 0], 40, [front], { carve: [{ a: [0, 0, 0], b: [1, 0, 0], radius: 2 }] })]) expect(look([item])).toEqual([{ id: 'dura', y: -40, cut: false, inside: true }]);
  });

  it('is the wall ahead for an eye that already is behind the plane', () => {
    expect(raycast([ball('ventricle', [0, 0, 0], 40, [front])], [3, -5, 2], [0, -1, 0]).map((hit) => hit.face >= 0)).toEqual([true]);
    expect(isClipped([front], [0, 1, 0])).toBe(true);
    expect(isClipped([front], [0, -1, 0])).toBe(false);
  });
});
