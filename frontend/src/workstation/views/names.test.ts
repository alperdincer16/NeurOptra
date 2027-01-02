import { beforeEach, describe, expect, it } from 'vitest';
import type { Mesh, Series, StageObject, Vec3 } from '@/lib/api/types';
import { IDENTITY } from '@/lib/vec';
import { frameSphere, STANDARD_VIEWS, ViewProjection } from '../engine/camera';
import { prepareMesh } from '../engine/mesh-prep';
import type { SceneItem, VolumeRendering } from '../engine/scene-renderer';
import { sphereMesh } from '../engine/shapes';
import { transferTexture } from '../engine/transfer';
import { Volume } from '../engine/volume';
import { resetCase, useCase } from '../state/case';
import { resetView, setView } from '../state/view';
import { besideModel, isNamed, nameLabels, nameOf, placeInView, type NamedPane } from './names';
import { recordingContext } from './canvas.fixtures';

const [WIDTH, HEIGHT] = [600, 400];
/** A ball in the scene */
function ball(id: string, center: Vec3, radius: number, more: Partial<SceneItem> = {}): SceneItem {
  const data = sphereMesh(center, radius);
  return { id, mesh: { data, prepared: prepareMesh(data), sphere: { center, radius } }, matrix: IDENTITY, color: '#ff0000', opacity: 1, clips: [], ...more } as unknown as SceneItem;
}
/** From the front: the patient's right is on the left. */
const front = () => new ViewProjection(frameSphere({ center: [0, 0, 0], radius: 60 }, STANDARD_VIEWS.anterior.from, STANDARD_VIEWS.anterior.up, { aspect: WIDTH / HEIGHT }), WIDTH, HEIGHT, { center: [0, 0, 0], radius: 200 });
const place = (item: SceneItem, scene: SceneItem[], volume: VolumeRendering | null = null) => placeInView(item, scene, front(), WIDTH, HEIGHT, volume);

describe('the place that a name points at', () => {
  const tumor = ball('tumor', [0, 0, 0], 10);

  it('lies on the side of the surface that faces the viewer', () => {
    const { at } = place(tumor, [tumor])!;
    expect(at[1]).toBeCloseTo(10, 0);
    expect(Math.hypot(at[0], at[2])).toBeLessThan(1);
  });

  it('is a part that shows where another structure covers the middle', () => {
    const cover = ball('cover', [0, 30, 0], 5);
    const { at } = place(tumor, [tumor, cover])!;
    expect(Math.hypot(at[0], at[2])).toBeGreaterThan(5);
    expect(at[1]).toBeGreaterThan(0);
  });

  it('exists for a structure inside others as long as these let it be seen', () => {
    const [skull, brain] = [0.4, 0.5].map((opacity, i) => ball(`layer ${i}`, [0, 0, 0], 40 - 10 * i, { opacity }));
    expect(place(tumor, [tumor, { ...skull, opacity: 1 }])).toBeNull();
    // 60% of 50% pass both layers. Of each only one wall counts.
    expect(place(tumor, [tumor, skull, brain])!.at[1]).toBeCloseTo(10, 0);
    expect(place(tumor, [tumor, skull, { ...brain, opacity: 0.7 }])).toBeNull();
  });

  it('follows what a clip plane leaves', () => {
    // Everything in front of the middle is cut away: the face of the cut is seen.
    const { at } = place(tumor, [{ ...tumor, clips: [{ normal: [0, -1, 0], constant: 0 }] }].map((item) => Object.assign(tumor, item)))!;
    tumor.clips = [];
    expect(at[1]).toBeCloseTo(0, 5);
  });

  it('is not a place behind the face that a clip plane cuts, but one on that face', () => {
    // Everything in front of the middle is cut away.
    const clips = [{ normal: [0, -1, 0] as Vec3, constant: 0 }];
    const brain = ball('brain', [0, 0, 0], 40, { clips });
    const deep = ball('tumor', [0, -20, 0], 8, { clips });
    expect(place(deep, [brain, deep])).toBeNull();
    expect(place({ ...deep, clips: [] }, [brain, { ...deep, clips: [] }])).toBeNull();
    // A structure that is cut together with the one around it shows its own face.
    const cut = ball('tumor', [0, 0, 0], 8, { clips });
    expect(place(cut, [brain, cut])!.at[1]).toBeCloseTo(0, 5);
    const { at } = place(brain, [brain, cut])!;
    expect(at[1]).toBeCloseTo(0, 5);
    expect(Math.hypot(at[0], at[2])).toBeGreaterThan(8);
  });

  it('is where a veil lies in front of nothing else, if there is such a place', () => {
    const skin = ball('skin', [0, 0, 0], 40, { opacity: 0.15 });
    const brain = ball('brain', [0, 0, 0], 28, { opacity: 0.9 });
    const { at } = place(skin, [skin, brain])!;
    expect(Math.hypot(at[0], at[2])).toBeGreaterThan(26); // past the brain, in perspective
    expect(place(brain, [skin, brain])!.at[1]).toBeGreaterThan(27);
    // Wrapped in a tighter veil it is named all the same, for there is no better place.
    expect(place(skin, [skin, ball('air', [0, 0, 0], 45, { opacity: 0.5 })])).not.toBeNull();
  });

  it('is not one that the images drawn in the scene hide', () => {
    // A block of soft tissue on a CT, from 10 to 30 mm in front of the middle
    const [size, mm] = [32, 4];
    const series = { id: 'ct', dims: [size, size, size], spacing: [mm, mm, mm], affine: [[mm, 0, 0, -62], [0, mm, 0, -62], [0, 0, mm, -62], [0, 0, 0, 1]], to_world: [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0], [0, 0, 0, 1]], frames: 1, intensity: { min: -1000, max: 1000, p01: -1000, p50: 0, p99: 900 }, window: { center: 40, width: 400 } } as unknown as Series;
    const data = Int16Array.from({ length: size ** 3 }, (_, i) => { const y = (Math.floor(i / size) % size) * mm - 62; return y > 10 && y < 30 ? 60 : -1000; });
    const { texture, lower, upper, mip } = transferTexture('ct-soft', series);
    const drawn = (density: number, clips: VolumeRendering['clips'] = []): VolumeRendering => ({ image: { volume: new Volume(series, 0, data) } as VolumeRendering['image'], transfer: texture, lower, upper, mip, density, clips });
    const behind = ball('tumor', [0, -10, 0], 10);
    const before = ball('vein', [0, 40, 0], 5);
    expect(place(behind, [behind, before], drawn(1.6))).toBeNull();
    expect(place(before, [behind, before], drawn(1.6))).not.toBeNull();
    expect(place(behind, [behind], drawn(0.02))).not.toBeNull(); // hardly there
    expect(place(behind, [behind], drawn(1.6, [{ normal: [0, -1, 0], constant: 5 }]))).not.toBeNull(); // cut away
  });

  it('is not looked for on a speck or outside the pane', () => {
    const speck = ball('speck', [0, 0, 0], 0.3);
    expect(place(speck, [speck])).toBeNull();
    const outside = ball('outside', [400, 0, 0], 10);
    expect(place(outside, [outside])).toBeNull();
  });
});

describe('names beside the model', () => {
  const box = { left: 200, right: 400 };
  const name = (x: number, y: number, size = 50) => ({ width: 80, size, at: { x, y } });

  it('stand on the side of their structure, in the order of the places, without covering each other', () => {
    const names = [name(250, 200), name(240, 205), name(260, 195), name(380, 100), name(390, 300)];
    const spots = besideModel(names, box, WIDTH, HEIGHT) as { x: number; y: number }[];
    expect(spots.map((s) => s.x < 300)).toEqual([true, true, true, false, false]);
    const left = [2, 0, 1].map((i) => spots[i].y);
    expect(left[1] - left[0]).toBeGreaterThanOrEqual(21);
    expect(left[2] - left[1]).toBeGreaterThanOrEqual(21);
    expect(spots[3].y).toBe(100);
    for (const spot of spots.slice(0, 3)) expect(spot.x + 40).toBeLessThanOrEqual(box.left);
    for (const spot of spots.slice(3)) expect(spot.x - 40).toBeGreaterThanOrEqual(box.right);
  });

  it('do not lie across the model: one name alone has its own side, too, and those of the middle are shared out', () => {
    const sides = (names: ReturnType<typeof name>[], model = box) => besideModel(names, model, WIDTH, HEIGHT).map((spot) => (spot!.x < 300 ? 'left' : 'right'));
    expect([sides([name(230, 200)]), sides([name(370, 200)])]).toEqual([['left'], ['right']]);
    expect(sides([name(230, 100), name(240, 200), name(299, 300)])).toEqual(['left', 'left', 'right']);
    expect(sides([name(300, 100), name(301, 150), name(299, 200), name(300, 250)]).sort()).toEqual(['left', 'left', 'right', 'right']);
    // Zoomed in, so that most of the model lies outside: what counts is the part that is seen.
    expect(sides([name(100, 200), name(500, 200)], { left: -3000, right: 700 })).toEqual(['left', 'right']);
  });

  it('stay in the pane when the model fills it, and clear of the orientation marker', () => {
    const names = [name(20, 395), name(10, 390), name(590, 399), name(580, 2)];
    const spots = besideModel(names, { left: -50, right: 900 }, WIDTH, HEIGHT) as { x: number; y: number }[];
    for (const { x, y } of spots) {
      expect(x - 40).toBeGreaterThanOrEqual(0);
      expect(x + 40).toBeLessThanOrEqual(WIDTH);
      expect(y).toBeGreaterThan(20);
      expect(y).toBeLessThan(HEIGHT);
    }
    expect(Math.max(spots[0].y, spots[1].y)).toBeLessThan(HEIGHT - 92);
  });

  it('go to the other side when one is full, and the smallest are left out when both are', () => {
    const names = Array.from({ length: 40 }, (_, i) => name(i < 39 ? 210 + i / 10 : 390, i * 9, i + 1));
    const spots = besideModel(names, box, WIDTH, HEIGHT);
    const shown = spots.flatMap((spot, i) => (spot ? [i] : []));
    expect(shown.length).toBe(Math.floor((HEIGHT - 36 - 96) / 21) + Math.floor((HEIGHT - 36 - 14) / 21));
    // The smallest ones are first in the list.
    expect(shown).toEqual(Array.from({ length: shown.length }, (_, i) => 40 - shown.length + i));
  });
});

describe('names in the 3D view', () => {
  const mesh = (id: string, name: string, more: Partial<Mesh> = {}) => ({ id, name, origin: 'imaging', source_method: 'automated', original_version: { id: `${id}-v1` }, current_version: { id: `${id}-v1` }, left_behind_ids: [], reconstruction_ids: [`${id}-v1`], ...more }) as unknown as Mesh;
  const scene = [ball('tumor', [-20, 0, 0], 10), ball('ventricle', [25, 0, 0], 10), ball('inside', [25, 0, 0], 4)];
  const object = (id: string, version = `${id}-v1`) => ({ mesh_id: id, version_id: version, transform: IDENTITY }) as unknown as StageObject;
  const pane = (more: Partial<NamedPane> = {}): NamedPane => ({ width: WIDTH, height: HEIGHT, resting: true, source: null, items: () => scene, objects: () => scene.map(({ id }) => object(id)), volume: () => null, ...more });
  const texts = (from: NamedPane, projection = front()) => nameLabels(recordingContext().ctx, from, projection).map((label) => label.text).sort();
  beforeEach(() => {
    resetCase();
    resetView();
    useCase.setState({ meshes: [mesh('tumor', 'Tumor'), mesh('ventricle', 'Lateral ventricle', { source_method: 'estimated' }), mesh('inside', 'Inside')] });
  });

  it('are those of all structures in view, and say what is only estimated', () => {
    setView({ names: 'all' });
    expect(texts(pane())).toEqual(['Lateral ventricle, estimated', 'Tumor']);
    expect(nameOf('nobody')).toBeNull();
  });

  it('say what a step has changed or made, and that a piece of an estimated structure is estimated', () => {
    setView({ names: 'all' });
    useCase.setState((s) => ({ meshes: [...s.meshes, mesh('flap', 'Flap', { origin: 'simulation', source_method: null, parent_mesh_id: 'ventricle' }), mesh('piece', 'Piece', { origin: 'simulation', source_method: null, parent_mesh_id: 'tumor' }), mesh('clip', 'Clip', { origin: 'imported', source_method: null })] }));
    expect(texts(pane({ objects: () => [object('tumor', 'smaller'), object('ventricle')] }))).toEqual(['Lateral ventricle, estimated', 'Tumor, simulated']);
    expect(['flap', 'piece', 'clip'].map((id) => nameOf(id, object(id)))).toEqual(['Flap, estimated, simulated', 'Piece, simulated', 'Clip']);
  });

  it('are known to the pane, so that the pointer does not repeat them', () => {
    const own = pane();
    setView({ names: 'all' });
    texts(own);
    expect(['tumor', 'ventricle', 'inside'].map((id) => isNamed(own, id))).toEqual([true, true, false]);
    setView({ names: 'selected', selectedMesh: null });
    texts(own);
    expect(isNamed(own, 'tumor')).toBe(false);
  });

  it('are that of the selected structure as long as no tool is used', () => {
    expect(texts(pane())).toEqual([]);
    setView({ selectedMesh: 'tumor' });
    expect(texts(pane())).toEqual(['Tumor']);
    expect(texts(pane({ source: {} }))).toEqual([]); // the step beside it, or a picture
    setView({ tool: 'sculpt' });
    expect(texts(pane())).toEqual([]);
    setView({ tool: 'navigate', names: 'off' });
    expect(texts(pane())).toEqual([]);
  });

  it('keep the places found last while the view turns, and look for new ones when it rests', () => {
    setView({ names: 'all' });
    let resting = true;
    const turning = { ...pane(), get resting() { return resting; } };
    const at = (projection: ViewProjection) => nameLabels(recordingContext().ctx, turning, projection).find((label) => label.text === 'Tumor')?.at.x;
    const before = at(front())!;
    resting = false;
    const back = new ViewProjection(frameSphere({ center: [0, 0, 0], radius: 60 }, STANDARD_VIEWS.posterior.from, STANDARD_VIEWS.posterior.up, { aspect: WIDTH / HEIGHT }), WIDTH, HEIGHT, { center: [0, 0, 0], radius: 200 });
    expect(at(back)).toBeCloseTo(WIDTH - before, -1);
    expect(at(back)! > WIDTH / 2).not.toBe(before > WIDTH / 2);
    resting = true;
    expect(at(back)).toBeDefined();
  });
});
