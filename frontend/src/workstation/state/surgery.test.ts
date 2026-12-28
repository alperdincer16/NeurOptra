import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Mesh, StageObject } from '@/lib/api/types';
import type { ToolSolid } from '@/lib/geometry/contract';
import { enclosedVolume } from '@/lib/geometry/measure';
import { transformMesh, type MeshData, type Vec3 } from '@/lib/geometry/mesh';
import { mergeMeshes } from '@/lib/geometry/parts';
import { solidProblems } from '@/lib/geometry/testing/inspect';
import { box, icosphere } from '@/lib/geometry/testing/shapes';
import { openingOutline } from '@/lib/surgery/presets';
import { frameMatrix, IDENTITY, scale } from '@/lib/vec';
import { useCase } from './case';
import type { OperationContext, OperationResult } from './operations';
import { carveAgain, craniotomy, incise, makeCorridor, packTools, reflection, resect, type CarveParams, type IncisionParams } from './surgery';

// The operations run here with the functions the worker serves, in this thread, and without a store of surfaces.
vi.mock('../session', async (original) => {
  const { createGeometryEngine } = await import('@/lib/geometry/engine');
  const { surgeryOps } = await import('@/lib/surgery/worker-ops');
  const geometry = { ...createGeometryEngine(), ...surgeryOps };
  const { signal } = new AbortController();
  return { ...(await original<typeof import('../session')>()), session: () => ({ geometry, signal }) };
});

interface Part { structure: string; mesh: MeshData; name?: string; parent?: string }
/** A step with these structures, and the case that knows them. */
function step(parts: Record<string, Part>): OperationContext {
  const meshes = Object.entries(parts).map(([id, part]) => ({ id, name: part.name ?? id, structure: part.structure, parent_mesh_id: part.parent ?? null, origin: part.parent ? 'simulation' : 'segmentation' }) as unknown as Mesh);
  useCase.setState({ meshes });
  const objects = meshes.map((mesh): StageObject => ({ mesh_id: mesh.id, version_id: `${mesh.id}-v1`, visible: true, opacity: 1, color: '#ffffff', wireframe: false, locked: false, transform: IDENTITY, flap: null }));
  return { objects, mesh: async (id) => parts[id].mesh, name: (id) => parts[id].name ?? id, structure: (id) => parts[id].structure };
}
const value = (result: { metrics?: { key: string; value: number }[] }, key: string): number | undefined => result.metrics?.find((m) => m.key === key)?.value;
const volume = (mesh: MeshData): number => enclosedVolume(mesh)!;
const ball = (center: Vec3, radius: number): ToolSolid => ({ kind: 'capsule', a: center, b: center, radius });
/** The step after an operation, as far as the following operations read it: changed surfaces in place, new structures added. */
function after(parts: Record<string, Part>, result: OperationResult): Record<string, Part> {
  const next = { ...parts };
  for (const change of result.changes ?? []) next[change.meshId] = { ...next[change.meshId], mesh: change.mesh };
  (result.created ?? []).forEach((made, i) => (next[`made-${Object.keys(next).length}-${i}`] = { structure: made.structure, mesh: made.mesh, name: made.name, parent: made.parentMeshId ?? undefined }));
  for (const id of result.removed ?? []) delete next[id];
  return next;
}
/** A layer between two spheres around the origin. */
const shell = (outer: number, inner: number): MeshData => {
  const inside = icosphere(inner, 40);
  return mergeMeshes([icosphere(outer, 40), { positions: inside.positions, indices: inside.indices.map((_, i, all) => all[i - (i % 3) + [0, 2, 1][i % 3]]) }]);
};
/** A flat outline in millimeters laid on a sphere around the origin, with its middle at the top. */
function onSphere(flat: [number, number][], radius: number): { line: Vec3[]; normals: Vec3[] } {
  const normals = flat.map(([u, v]): Vec3 => {
    const l = Math.hypot(u, v) || 1;
    return [(u / l) * Math.sin(l / radius), (v / l) * Math.sin(l / radius), Math.cos(l / radius)];
  });
  return { line: normals.map((n) => scale(n, radius)), normals };
}
const capArea = (radius: number, angle: number) => 2 * Math.PI * radius * radius * (1 - Math.cos(angle));
/** Simpson's rule. */
function integral(f: (s: number) => number, from: number, to: number, steps = 4000): number {
  const h = (to - from) / steps;
  let sum = 0;
  for (let i = 0; i <= steps; i++) sum += (i === 0 || i === steps ? 1 : i % 2 ? 4 : 2) * f(from + i * h);
  return (sum * h) / 3;
}
/** Volume of the solid of revolution with these radii along an axis. */
const revolved = (radius: (s: number) => number, from: number, to: number): number => integral((s) => Math.PI * radius(s) ** 2, from, to);

beforeEach(() => useCase.setState({ meshes: [] }));

describe('resection of what the corridor reaches', () => {
  const target: Vec3 = [0, 0, 0];
  const entry: Vec3 = [0, 0, 60];
  const tumor = icosphere(15, 24, target);
  /** A ball of 15 mm around the target, cut by a corridor that has `entry` and `at` mm radius at its two ends and keeps the latter beyond. */
  const reached = (entryMm: number, atMm: number) => revolved((s) => Math.min(Math.sqrt(Math.max(0, 225 - s * s)), s > 0 ? atMm + ((entryMm - atMm) * s) / 60 : atMm), -15, 15);

  it('removes the corridor as planned, continued beyond the target with its width there', async () => {
    for (const [entryMm, atMm] of [[15, 3], [3, 12], [9, 9]]) {
      const result = await resect.run(step({ tumor: { structure: 'tumor', mesh: tumor } }), { meshId: 'tumor', method: 'exposed', rimMm: 0, corridor: { path: [entry, target], entryRadiusMm: entryMm, targetRadiusMm: atMm }, around: [] });
      const removed = value(result, 'resected')! * 1000;
      // The round shapes are polyhedra: a little less than the exact solid.
      expect(removed / reached(entryMm, atMm), `${entryMm * 2} mm to ${atMm * 2} mm`).toBeGreaterThan(0.97);
      expect(removed / reached(entryMm, atMm), `${entryMm * 2} mm to ${atMm * 2} mm`).toBeLessThan(1.01);
      const [change] = result.changes!;
      expect(solidProblems(change.mesh)).toEqual([]);
      expect(enclosedVolume(change.mesh)! + removed).toBeCloseTo(enclosedVolume(tumor)!, 0);
    }
  });
});

describe('corridor through structures that overlap', () => {
  const corridor = { path: [[0, 0, 60], [0, 0, 0]] as Vec3[], entryRadiusMm: 5, targetRadiusMm: 5, method: 'corticectomy' as const, channelMm: 0, influence: 0, follow: [] };
  /** Volume a cylinder of 5 mm radius around the z axis has in common with solids of revolution of these heights. */
  const inCylinder = (height: (rho: number) => number) => integral((rho) => 2 * Math.PI * rho * height(rho), 0, 5);
  const brainTop = (rho: number) => Math.sqrt(1600 - rho * rho);

  it('counts tissue that two structures share once in the total', async () => {
    // The edema lies wholly inside the brain, as in an automatic segmentation: what it loses, the brain loses too.
    const parts = { brain: { structure: 'brain', mesh: icosphere(40, 24) }, edema: { structure: 'edema', mesh: icosphere(15, 16, [0, 0, 20]) } };
    const result = await makeCorridor.run(step(parts), { ...corridor, targets: ['brain', 'edema'] });
    const [brain, edema, total] = [value(result, 'removed:brain')!, value(result, 'removed:edema')!, value(result, 'removed')!];
    expect(brain * 1000 / inCylinder(brainTop)).toBeGreaterThan(0.98);
    expect(brain * 1000 / inCylinder(brainTop)).toBeLessThan(1.01);
    expect(edema * 1000 / inCylinder((rho) => 2 * Math.sqrt(225 - rho * rho))).toBeGreaterThan(0.98);
    expect(total).toBeCloseTo(brain, 4);
    expect(total).toBeLessThan(brain + edema - 2);
  });

  it('adds what only one of them loses', async () => {
    // The edema reaches 10 mm beyond the brain.
    const parts = { brain: { structure: 'brain', mesh: icosphere(40, 24) }, edema: { structure: 'edema', mesh: icosphere(15, 16, [0, 0, 35]) } };
    const result = await makeCorridor.run(step(parts), { ...corridor, targets: ['brain', 'edema'] });
    const [brain, edema, total] = [value(result, 'removed:brain')!, value(result, 'removed:edema')!, value(result, 'removed')!];
    const together = inCylinder((rho) => Math.max(brainTop(rho), 35 + Math.sqrt(225 - rho * rho)));
    expect(total * 1000 / together).toBeGreaterThan(0.98);
    expect(total * 1000 / together).toBeLessThan(1.01);
    expect(total).toBeGreaterThan(Math.max(brain, edema) + 0.5);
    expect(total).toBeLessThan(brain + edema - 1);
  });

  it('gives no total for a single structure, and the sum for structures apart', async () => {
    const one = await makeCorridor.run(step({ brain: { structure: 'brain', mesh: icosphere(40, 24) } }), { ...corridor, targets: ['brain'] });
    expect(value(one, 'removed')).toBeUndefined();
    const apart = { brain: { structure: 'brain', mesh: icosphere(12, 12, [0, 0, 15]) }, cerebellum: { structure: 'cerebellum', mesh: icosphere(12, 12, [0, 0, 42]) } };
    const two = await makeCorridor.run(step(apart), { ...corridor, targets: ['brain', 'cerebellum'] });
    expect(value(two, 'removed')).toBeCloseTo(value(two, 'removed:brain')! + value(two, 'removed:cerebellum')!, 6);
  });
});

describe('resection cavity', () => {
  const tumor = icosphere(15, 24);
  const strokes = (...tools: ToolSolid[]): CarveParams => ({ targets: ['tumor'], label: 'Aspirate tumor', strokes: packTools(tools) });
  const cavities = (parts: Record<string, Part>) => Object.values(parts).filter((part) => part.structure === 'cavity');

  it('is made from what the corridor reaches', async () => {
    const parts = { tumor: { structure: 'tumor', mesh: tumor } };
    const result = await resect.run(step(parts), { meshId: 'tumor', method: 'exposed', rimMm: 0, corridor: { path: [[0, 0, 60], [0, 0, 0]], entryRadiusMm: 6, targetRadiusMm: 6 }, around: [] });
    expect(result.created).toHaveLength(1);
    const [cavity] = result.created!;
    expect(cavity).toMatchObject({ name: 'Resection cavity', structure: 'cavity', parentMeshId: 'tumor' });
    expect(solidProblems(cavity.mesh)).toEqual([]);
    expect(volume(cavity.mesh)).toBeCloseTo(value(result, 'resected')! * 1000, 1);
    expect(volume(cavity.mesh) + volume(result.changes![0].mesh)).toBeCloseTo(volume(tumor), 0);
  });

  it('is made by the aspirator and grows with every further stroke, as one structure', async () => {
    let parts: Record<string, Part> = { tumor: { structure: 'tumor', mesh: tumor } };
    const first = await carveAgain.run(step(parts), strokes(ball([0, 0, 15], 6)));
    expect(first.created).toHaveLength(1);
    expect(first.created![0]).toMatchObject({ name: 'Resection cavity', structure: 'cavity', parentMeshId: 'tumor' });
    expect(volume(first.created![0].mesh)).toBeCloseTo(value(first, 'removed')! * 1000, 1);
    parts = after(parts, first);
    expect(cavities(parts)).toHaveLength(1);

    // The hand rested; the next strokes are an operation of their own, next to the first and elsewhere.
    const second = await carveAgain.run(step(parts), strokes(ball([4, 0, 12], 6), ball([-15, 0, 0], 4)));
    expect(second.created ?? []).toHaveLength(0);
    parts = after(parts, second);
    expect(cavities(parts)).toHaveLength(1);
    const [cavity] = cavities(parts);
    expect(solidProblems(cavity.mesh)).toEqual([]);
    expect(volume(cavity.mesh)).toBeCloseTo((value(first, 'removed')! + value(second, 'removed')!) * 1000, 0);
    expect(volume(cavity.mesh) + volume(parts.tumor.mesh)).toBeCloseTo(volume(tumor), 0);
  });

  it('takes in what a later complete removal takes out', async () => {
    let parts: Record<string, Part> = { tumor: { structure: 'tumor', mesh: tumor } };
    parts = after(parts, await carveAgain.run(step(parts), strokes(ball([0, 0, 15], 6))));
    const result = await resect.run(step(parts), { meshId: 'tumor', method: 'complete', rimMm: 0, corridor: null, around: [] });
    parts = after(parts, result);
    expect(parts.tumor).toBeUndefined();
    expect(cavities(parts)).toHaveLength(1);
    expect(solidProblems(cavities(parts)[0].mesh)).toEqual([]);
    expect(volume(cavities(parts)[0].mesh)).toBeCloseTo(volume(tumor), 0);
  });

  it('is not made for bone or brain', async () => {
    const result = await carveAgain.run(step({ brain: { structure: 'brain', mesh: tumor } }), { ...strokes(ball([0, 0, 15], 6)), targets: ['brain'] });
    expect(result.created ?? []).toHaveLength(0);
    expect(result.changes).toHaveLength(1);
  });
});

describe('surface of drilled bone', () => {
  /** A block of bone of 40 x 40 x 20 mm; its upper face lies in z = 10. */
  const bone = box([40, 40, 20], 4);
  const drill = (resumed: string[] | undefined, ...tools: ToolSolid[]): CarveParams => ({ targets: ['skull'], label: 'Drill', strokes: packTools(tools), ...(resumed && { resumed }) });
  const area = (result: OperationResult) => value(result, 'removed_area');
  const disc = (Math.PI * 16) / 100;

  it('reports how much of the surface as it was before drilling is gone', async () => {
    const result = await carveAgain.run(step({ skull: { structure: 'skull', mesh: bone } }), drill([], ball([0, 0, 10], 4)));
    expect(area(result)! / disc).toBeGreaterThan(0.98);
    expect(area(result)! / disc).toBeLessThan(1.02);
    expect(result.metrics!.find((m) => m.key === 'removed_area')).toMatchObject({ unit: 'cm²', basis: 'simulated', label: 'Bone surface removed, as it was before drilling' });
    expect(value(result, 'removed')! * 1000 / ((2 / 3) * Math.PI * 64)).toBeCloseTo(1, 1);
    // A hole through the bone takes surface from both sides.
    const through = await carveAgain.run(step({ skull: { structure: 'skull', mesh: bone } }), drill([], { kind: 'frustum', a: [0, 0, 14], b: [0, 0, -14], radiusA: 3, radiusB: 3 }));
    expect(area(through)! / ((2 * Math.PI * 9) / 100)).toBeCloseTo(1, 1);
  });

  it('does not count the surface the drill made when drilling goes on after a pause', async () => {
    let parts: Record<string, Part> = { skull: { structure: 'skull', mesh: bone } };
    const first = await carveAgain.run(step(parts), drill([], ball([0, 0, 10], 4)));
    parts = after(parts, first);
    // Deeper in the same place: only the floor of the pit goes, which the drill had made.
    const deeper = await carveAgain.run(step(parts), drill(['skull'], ball([0, 0, 8], 4)));
    expect(value(deeper, 'removed')).toBeGreaterThan(0.05);
    expect(area(deeper)).toBeCloseTo(0, 3);
    parts = after(parts, deeper);
    // Beside it: the part of the new disc that the first one had not taken.
    const beside = await carveAgain.run(step(parts), drill(['skull'], ball([3, 0, 10], 4)));
    const lens = 32 * Math.acos(3 / 8) - 1.5 * Math.sqrt(64 - 9);
    expect(area(beside)! / ((Math.PI * 16 - lens) / 100)).toBeGreaterThan(0.97);
    expect(area(beside)! / ((Math.PI * 16 - lens) / 100)).toBeLessThan(1.03);
    // All three together took the two discs.
    expect((area(first)! + area(deeper)! + area(beside)!) / ((2 * Math.PI * 16 - lens) / 100)).toBeCloseTo(1, 1);
  });

  it('starts from the surface it finds when drilling begins anew', async () => {
    let parts: Record<string, Part> = { skull: { structure: 'skull', mesh: bone } };
    parts = after(parts, await carveAgain.run(step(parts), drill([], ball([0, 0, 10], 4))));
    // Not a continuation: the pit is part of the surface now.
    const anew = await carveAgain.run(step(parts), drill([], ball([0, 0, 8], 4)));
    expect(area(anew)).toBeGreaterThan(0.2);
    // Another surface than the one the drill left, although the operation says it continues: also anew.
    const other = await carveAgain.run(step({ skull: { structure: 'skull', mesh: box([40, 40, 20], 2) } }), drill(['skull'], ball([0, 0, 10], 4)));
    expect(area(other)! / disc).toBeCloseTo(1, 1);
  });

  it('lets operations stored without a word on where drilling began go on from the operation before', async () => {
    let parts: Record<string, Part> = { skull: { structure: 'skull', mesh: bone } };
    const first = await carveAgain.run(step(parts), drill(undefined, ball([0, 0, 10], 4)));
    expect(area(first)! / disc).toBeCloseTo(1, 1);
    parts = after(parts, first);
    expect(area(await carveAgain.run(step(parts), drill(undefined, ball([0, 0, 8], 4))))).toBeCloseTo(0, 3);
  });

  it('gives no area for what is not bone', async () => {
    const tumor = await carveAgain.run(step({ tumor: { structure: 'tumor', mesh: bone } }), { ...drill([], ball([0, 0, 10], 4)), targets: ['tumor'] });
    expect(area(tumor)).toBeUndefined();
    expect(value(tumor, 'removed')).toBeGreaterThan(0.1);
  });
});

describe('opening of a craniotomy', () => {
  const skull = shell(85, 79);
  const outline = onSphere(openingOutline('circle', 56, 56), 85);
  const cut = (kerfMm: number, holes: number) => {
    const at = Array.from({ length: holes }, (_, i) => Math.round((i / holes) * outline.line.length) % outline.line.length);
    const burrHoles = at.map((k) => ({ center: outline.line[k], normal: outline.normals[k] }));
    return craniotomy.run(step({ skull: { structure: 'skull', mesh: skull } }), { meshId: 'skull', ...outline, kerfMm, burrHoles, burrDiameterMm: 12, maxDepthMm: 25, flap: 'lift', liftMm: 45 });
  };

  it('is as large as the hole in the bone: with the kerf and the burr holes', async () => {
    const [sawn, drilled, wide] = [await cut(2, 0), await cut(2, 2), await cut(3, 3)];
    // The saw runs with its middle on the outline of 56 mm, so the hole ends 1 mm outside it. Areas are in cm².
    expect(value(sawn, 'opening_area')! / (capArea(85, 29 / 85) / 100)).toBeCloseTo(1, 2);
    expect(value(sawn, 'opening_inner_area')! / (capArea(79, 29 / 85) / 100)).toBeCloseTo(1, 2);
    expect(value(sawn, 'opening_length')).toBeCloseTo(58, 0);
    expect(value(sawn, 'opening_width')).toBeCloseTo(58, 0);
    // Each burr hole of 12 mm on the outline adds what of it lies outside the kerf, on both surfaces.
    for (const key of ['opening_area', 'opening_inner_area']) {
      expect(value(drilled, key)! - value(sawn, key)!).toBeGreaterThan(0.6);
      expect(value(drilled, key)! - value(sawn, key)!).toBeLessThan(2 * Math.PI * 0.36);
      expect(value(wide, key)!).toBeGreaterThan(value(drilled, key)! + 0.8);
    }
    expect(value(drilled, 'opening_length')).toBeCloseTo(68, 0);
    expect(value(drilled, 'opening_width')).toBeCloseTo(58, 0);
  });
});

describe('flap along an incision', () => {
  // A horseshoe that is open towards -y, where the base of the flap lies.
  const flat = Array.from({ length: 30 }, (_, i): [number, number] => { const a = ((-50 + (280 * i) / 29) * Math.PI) / 180; return [Math.cos(a) * 40, Math.sin(a) * 40]; });
  const incision: IncisionParams = { ...onSphere(flat, 92), layers: ['scalp', 'muscle'], closed: false, closing: null, widthMm: 1, flap: false, angleDeg: 120, bendMm: 14 };
  const scalp = shell(92, 86);
  // Under the base of the flap and on both sides of it, but nowhere under the line.
  const down: Vec3 = [0, -Math.sin(30.64 / 92), Math.cos(30.64 / 92)];
  const muscle = transformMesh(box([40, 30, 4], 4), frameMatrix([1, 0, 0], [0, down[2], -down[1]], down, scale(down, 78)));
  const parts = { scalp: { structure: 'scalp', mesh: scalp }, muscle: { structure: 'temporal_muscle', mesh: muscle } };
  const radii = (m: MeshData): number[] => Array.from({ length: m.positions.length / 3 }, (_, i) => Math.hypot(...m.positions.subarray(i * 3, i * 3 + 3)));
  /** The operation as the plan keeps it, as far as a reflection reads it. */
  const stored = (params: IncisionParams, result: OperationResult) => ({ params: params as unknown as Record<string, unknown>, changes: result.changes!.map((c) => ({ mesh_id: c.meshId, before_version_id: `${c.meshId}-v1`, after_version_id: `${c.meshId}-v2` })) });

  it('measures the flap inside its line and leaves a layer alone that the line does not reach', async () => {
    const once = await incise.run(step(parts), { ...incision, flap: true });
    expect(once.changes!.map((c) => c.meshId)).toEqual(['scalp']);
    expect(once.notes).toEqual(['muscle is not reached and stays as it is.']);
    expect(once.created).toHaveLength(1);
    // The horseshoe: 280° of a circle of 40 mm and the triangle to its base. On the sphere a little less than flat.
    const flatArea = (Math.PI * 1600 * 280) / 360 + 0.5 * 1600 * Math.sin((80 * Math.PI) / 180);
    expect(value(once, 'flap_area')! / (flatArea / 100)).toBeGreaterThan(0.95);
    expect(value(once, 'flap_area')! / (flatArea / 100)).toBeLessThan(1);
    // 280° around a circle of latitude with a radius of 92 mm × sin(40 / 92).
    expect(value(once, 'incision_length')).toBeCloseTo(189.2, 0);
  });

  it('is reflected later without cutting the line a second time', async () => {
    const once = await incise.run(step(parts), { ...incision, flap: true });
    const first = await incise.run(step(parts), incision);
    expect(first.changes!.map((c) => c.meshId)).toEqual(['scalp']);
    expect(first.created).toEqual([]);
    const later = reflection(stored(incision, first), 120, 14);
    expect(later).toMatchObject({ layers: ['scalp'], flap: true, cutBefore: true, angleDeg: 120, bendMm: 14, widthMm: 1 });
    const cut = after(parts, first);
    const second = await incise.run(step(cut), later);
    expect(second.label).toBe('Reflect flap');
    expect(second.changes!.map((c) => c.meshId)).toEqual(['scalp']);
    expect(second.created).toHaveLength(1);
    expect(second.created![0].fold).not.toBeNull();
    // The same flap as with cut and flap in one operation, and no tissue is lost again.
    expect(volume(second.created![0].mesh) / volume(once.created![0].mesh)).toBeCloseTo(1, 2);
    expect(volume(second.changes![0].mesh) + volume(second.created![0].mesh)).toBeCloseTo(volume(cut.scalp.mesh), 0);
    expect(value(second, 'flap_area')! / value(once, 'flap_area')!).toBeCloseTo(1, 2);
    // The cut was made and measured by the incision.
    expect(value(first, 'incision_length')).toBeCloseTo(189.2, 0);
    expect(value(second, 'incision_length')).toBeUndefined();
  });

  it('leaves a layer alone that the incision did not reach, also when the flap is reflected later', async () => {
    const first = await incise.run(step(parts), incision);
    const cut = after(parts, first);
    // Asked for all layers again, the muscle under the base would be split off without any cut along the line.
    const all = await incise.run(step(cut), { ...reflection(stored(incision, first), 120, 14), layers: incision.layers });
    expect(all.changes!.map((c) => c.meshId)).toEqual(['scalp', 'muscle']);
    const second = await incise.run(step(cut), reflection(stored(incision, first), 120, 14));
    expect(second.changes!.map((c) => c.meshId)).toEqual(['scalp']);
    expect(second.notes).toEqual([]);
  });

  it('ends at the skull where the skin is one filled body, also when it is reflected later', async () => {
    const head = { scalp: { structure: 'scalp', mesh: icosphere(92, 40) }, skull: { structure: 'skull', mesh: shell(86, 80) } };
    const line = { ...incision, layers: ['scalp'] };
    const once = await incise.run(step(head), { ...line, flap: true });
    expect(Math.min(...radii(once.created![0].mesh))).toBeGreaterThan(85);
    const first = await incise.run(step(head), line);
    const second = await incise.run(step(after(head, first)), reflection(stored(line, first), 120, 14));
    // No lip into the head along the old cut.
    expect(Math.min(...radii(second.created![0].mesh))).toBeGreaterThan(85);
    expect(volume(second.created![0].mesh) / volume(once.created![0].mesh)).toBeCloseTo(1, 2);
    expect(value(second, 'flap_area')! / value(once, 'flap_area')!).toBeCloseTo(1, 2);
    expect(value(second, 'layer_thickness')).toBeCloseTo(value(once, 'layer_thickness')!, 1);
  });
});
