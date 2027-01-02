import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Mesh, StageObject } from '@/lib/api/types';
import type { ToolSolid } from '@/lib/geometry/contract';
import { booleanMeshes } from '@/lib/geometry/cut';
import { enclosedVolume } from '@/lib/geometry/measure';
import { transformMesh, type MeshData, type Vec3 } from '@/lib/geometry/mesh';
import { mergeMeshes } from '@/lib/geometry/parts';
import { solidProblems } from '@/lib/geometry/testing/inspect';
import { box, icosphere } from '@/lib/geometry/testing/shapes';
import { solidIntervals } from '@/lib/surgery/chart';
import { openingOutline } from '@/lib/surgery/presets';
import { surgeryOps } from '@/lib/surgery/worker-ops';
import { frameMatrix, IDENTITY, scale } from '@/lib/vec';
import { useCase } from './case';
import type { OperationContext, OperationResult } from './operations';
import { carveAgain, craniotomy, incise, laminectomy, makeCorridor, openDura, packTools, reflection, resect, tissueAround, type CarveParams, type CraniotomyParams, type IncisionParams, type LaminectomyParams, type ResectParams } from './surgery';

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
/** A layer between two spheres around the origin; the inner one can lie to one side. */
const shell = (outer: number, inner: number, middle: Vec3 = [0, 0, 0]): MeshData => {
  const inside = icosphere(inner, 40, middle);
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

describe('resection of a tumor whose own parts share space', () => {
  /** 12,000 mm³, of which the two share 4,000 */
  const tumor = mergeMeshes([box([20, 20, 20]), box([20, 20, 20], 1, [10, 0, 0])]);
  const resected = (more: Partial<ResectParams>) => resect.run(step({ tumor: { structure: 'tumor', mesh: tumor } }), { meshId: 'tumor', method: 'complete', rimMm: 0, corridor: null, around: [], ...more });

  it('counts that space once, in what is removed and in the cavity', async () => {
    const complete = await resected({});
    expect(value(complete, 'resected')).toBeCloseTo(12, 2);
    expect(volume(complete.created![0].mesh) / 12_000).toBeCloseTo(1, 3);

    // A cylinder of 2 mm through both of them
    const corridor = { path: [[5, 0, 60], [5, 0, 0]] as Vec3[], entryRadiusMm: 2, targetRadiusMm: 2 };
    const exposed = await resected({ method: 'exposed', corridor });
    expect(value(exposed, 'resected')! * 1000).toBeCloseTo(Math.PI * 4 * 20, 0);
    expect(volume(exposed.changes![0].mesh) + value(exposed, 'resected')! * 1000).toBeCloseTo(12_000, 0);

    const debulked = await resected({ method: 'debulk', rimMm: 3 });
    expect(value(debulked, 'resected')! * 1000).toBeCloseTo(volume(debulked.created![0].mesh), 0);
    expect(volume(debulked.changes![0].mesh) + value(debulked, 'resected')! * 1000).toBeCloseTo(12_000, 0);
  });
});

describe('resection of a tumor that lies in the corridor as a whole', () => {
  it('takes all of it out', async () => {
    const parts = { tumor: { structure: 'tumor', mesh: icosphere(8, 12) } };
    const result = await resect.run(step(parts), { meshId: 'tumor', method: 'exposed', rimMm: 0, corridor: { path: [[0, 0, 60], [0, 0, 0]], entryRadiusMm: 12, targetRadiusMm: 12 }, around: [] });
    expect(result).toMatchObject({ label: 'Resect exposed part of tumor', removed: ['tumor'], changes: [] });
    expect(value(result, 'resected')).toBeCloseTo(volume(parts.tumor.mesh) / 1000, 6);
    expect(volume(result.created![0].mesh)).toBeCloseTo(volume(parts.tumor.mesh), 3);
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

  it('does not count the place of a tumor as brain or edema, nor that of its cavity', async () => {
    // As in an automatic segmentation: the brain is one filled body, with the edema and the tumor in it.
    const at: Vec3 = [0, 0, 20];
    const parts: Record<string, Part> = { brain: { structure: 'brain', mesh: icosphere(40, 30) }, edema: { structure: 'edema', mesh: icosphere(14, 20, at) }, tumor: { structure: 'tumor', mesh: icosphere(10, 20, at), name: 'Tumor' } };
    const toTumor = { ...corridor, path: [[0, 0, 60], at] as Vec3[], targets: ['brain', 'edema'] };
    const above = (radius: number) => (rho: number) => 20 + Math.sqrt(radius * radius - rho * rho);
    const brainMm3 = inCylinder((rho) => brainTop(rho) - above(10)(rho));
    const edemaMm3 = inCylinder((rho) => above(14)(rho) - above(10)(rho));
    const ratio = (result: OperationResult, key: string, expected: number) => (value(result, key)! * 1000) / expected;
    const note = 'What is removed in the place of a tumor or its cavity is not counted as brain or edema.';
    const check = (result: OperationResult, what: string) => {
      for (const [key, expected] of [['removed:brain', brainMm3], ['removed:edema', edemaMm3], ['removed', brainMm3]] as const) {
        expect(ratio(result, key, expected), `${what}, ${key}`).toBeGreaterThan(0.97);
        expect(ratio(result, key, expected), `${what}, ${key}`).toBeLessThan(1.03);
      }
      expect(result.notes, what).toEqual([note]);
    };
    const shown = step(parts);
    check(await makeCorridor.run(shown, toTumor), 'tumor shown');
    const hidden = step(parts);
    hidden.objects = hidden.objects.map((o) => ({ ...o, visible: o.mesh_id !== 'tumor' }));
    check(await makeCorridor.run(hidden, toTumor), 'tumor hidden');
    // Taken out while brain and edema were hidden: they still fill the cavity.
    check(await makeCorridor.run(step(after(parts, await resect.run(step(parts), { meshId: 'tumor', method: 'complete', rimMm: 0, corridor: null, around: [] }))), toTumor), 'cavity');
    // The slit of a retraction, and the aspirator held on the brain
    const slit = await makeCorridor.run(step(parts), { ...toTumor, method: 'retraction', channelMm: 8, influence: 3 });
    const whole = await makeCorridor.run(step({ brain: parts.brain, edema: parts.edema }), { ...toTumor, method: 'retraction', channelMm: 8, influence: 3 });
    const shareOfTumor = (Math.PI * 16 * (10 + 4)) / 1000;
    expect(value(whole, 'removed:brain')! - value(slit, 'removed:brain')!).toBeGreaterThan(shareOfTumor * 0.85);
    expect(value(slit, 'removed')).toBeCloseTo(value(slit, 'removed:brain')!, 3);
    const strokes = packTools([{ kind: 'capsule', a: [0, 0, 45], b: at, radius: 5 }]);
    const aspirated = await carveAgain.run(step(parts), { targets: ['brain'], label: 'Aspirate brain', strokes, around: [] });
    const held = inCylinder((rho) => Math.min(brainTop(rho), 45 + Math.sqrt(25 - rho * rho)) - above(10)(rho));
    expect(ratio(aspirated, 'removed', held)).toBeGreaterThan(0.97);
    expect(ratio(aspirated, 'removed', held)).toBeLessThan(1.03);
    // The tumor that is aspirated counts as a whole, and so does brain in which there is none.
    expect(ratio(await carveAgain.run(step(parts), { targets: ['tumor'], label: 'Aspirate tumor', strokes, around: [] }), 'removed', inCylinder((rho) => Math.sqrt(100 - rho * rho) + Math.sqrt(25 - rho * rho)))).toBeGreaterThan(0.95);
    expect((await carveAgain.run(step({ brain: parts.brain }), { targets: ['brain'], label: 'Aspirate brain', strokes, around: [] })).notes).toEqual([]);
    // An open tumor encloses no place that could be left out. That is said.
    const { positions, indices } = parts.tumor.mesh;
    const open = await makeCorridor.run(step({ ...parts, tumor: { ...parts.tumor, mesh: { positions, indices: indices.slice(3) } } }), toTumor);
    expect(open.notes).toEqual(['The surface of Tumor is open. The figures can count its place as brain or edema.']);
  });

  it('says how much tissue a retraction leaves in the corridor where the path bends', async () => {
    const brain: Record<string, Part> = { brain: { structure: 'brain', mesh: icosphere(60, 32) } };
    const notes = async (...target: Vec3[]) => (await makeCorridor.run(step(brain), {
      path: [[0, 0, 62], ...target], entryRadiusMm: 9, targetRadiusMm: 9, method: 'retraction', channelMm: 2, influence: 3, targets: ['brain'], follow: [],
    })).notes!.filter((note) => note.startsWith('The corridor is not free'));
    expect(await notes([0, 0, 20])).toEqual([]);
    expect(await notes([0, 0, 35], [25, 0, 35])).toEqual([expect.stringMatching(/^The corridor is not free where its path bends: 1\.\d+ mL of tissue still lies in it\.$/)]);
  });

  it('says what the slit of a retraction takes from each structure, and nothing for one that is only pushed aside', async () => {
    const parts = { brain: { structure: 'brain', mesh: icosphere(40, 24) }, edema: { structure: 'edema', mesh: icosphere(15, 16, [0, 0, 20]) }, arteries: { structure: 'arteries', mesh: icosphere(3, 6, [7, 0, 20]) } };
    const retraction = { ...corridor, method: 'retraction' as const, channelMm: 4, influence: 2.5, follow: ['arteries'] };
    const result = await makeCorridor.run(step(parts), { ...retraction, targets: ['brain', 'edema'] });
    const [brain, edema, total] = [value(result, 'removed:brain')!, value(result, 'removed:edema')!, value(result, 'removed')!];
    // A slit of 4 mm from the surface to the target, which is less than the tissue that is pushed aside.
    expect(brain * 1000 / (Math.PI * 4 * 40)).toBeGreaterThan(0.95);
    expect(brain * 1000 / (Math.PI * 4 * 40)).toBeLessThan(1.05);
    expect(edema * 1000 / (Math.PI * 4 * 30)).toBeGreaterThan(0.95);
    expect(total).toBeCloseTo(brain, 3);
    expect(result.changes!.map((c) => c.meshId)).toContain('arteries');
    expect(value(result, 'removed:arteries')).toBeUndefined();
    const one = await makeCorridor.run(step({ brain: parts.brain }), { ...retraction, targets: ['brain'], follow: [] });
    expect(value(one, 'removed:brain')).toBeCloseTo(brain, 6);
    expect(value(one, 'removed')).toBeUndefined();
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

  it('does not count as the outside of the tumor when that is hollowed out further', async () => {
    const whole: Record<string, Part> = { tumor: { structure: 'tumor', mesh: icosphere(20, 24) } };
    const debulk = (parts: Record<string, Part>, rimMm: number) => resect.run(step(parts), { meshId: 'tumor', method: 'debulk', rimMm, corridor: null, around: [] });
    /** Volume of a rim around a ball with a radius of 20 mm */
    const rim = (mm: number) => (4 / 3) * Math.PI * (20 ** 3 - (20 - mm) ** 3);
    const innermost = ({ positions: p }: MeshData) => Math.min(...Array.from({ length: p.length / 3 }, (_, i) => Math.hypot(p[i * 3], p[i * 3 + 1], p[i * 3 + 2])));
    const twice = after(whole, await debulk(whole, 10));
    const { notes: thinnerNotes, ...changed } = await debulk(twice, 3);
    const thinner = after(twice, changed as OperationResult);
    expect(volume(thinner.tumor.mesh) / rim(3)).toBeCloseTo(1, 1);
    // One rim, and not another one that floats in the cavity: all of it lies in the outer 3 mm.
    expect(innermost(thinner.tumor.mesh)).toBeGreaterThan(16.5);
    expect(volume(thinner.tumor.mesh) + Object.values(thinner).filter((part) => part.structure === 'cavity').reduce((sum, part) => sum + volume(part.mesh), 0)).toBeCloseTo(volume(whole.tumor.mesh), 0);
    await expect(debulk(thinner, 5)).rejects.toThrow('What is left lies in a rim of 5 mm, so nothing was removed. Choose a thinner rim.');
    // Moved by hand, the tumor has its hollow beside the cavity: the rim is left there as well, and that is said.
    const moved = after({ ...twice, tumor: { ...twice.tumor, mesh: transformMesh(twice.tumor.mesh, [...IDENTITY.slice(0, 12), 10, 0, 0, 1]) } }, { changes: [] } as unknown as OperationResult);
    const beside = await debulk(moved, 3);
    expect(volume(after(moved, beside).tumor.mesh)).toBeGreaterThan(rim(3) * 1.2);
    const APART = 'tumor and Resection cavity do not fit together where they lie now. The rim is left beside the hollow in tumor as well, so more of it stays.';
    expect(beside.notes).toEqual([APART]);
    expect(thinnerNotes).toEqual([]);

    // After a pit from the outside to the middle, the rim is left where the surface of the tumor was, and not along the pit.
    const pit = after(whole, await carveAgain.run(step(whole), strokes(ball([0, 0, 20], 5), ball([0, 0, 12], 5), ball([0, 0, 4], 5))));
    const hollow = after(pit, await debulk(pit, 3));
    expect(innermost(hollow.tumor.mesh)).toBeGreaterThan(16.5);
    expect(volume(hollow.tumor.mesh)).toBeLessThan(rim(3));
  }, 90_000);

  it('is not made for bone or brain', async () => {
    const result = await carveAgain.run(step({ brain: { structure: 'brain', mesh: tumor } }), { ...strokes(ball([0, 0, 15], 6)), targets: ['brain'] });
    expect(result.created ?? []).toHaveLength(0);
    expect(result.changes).toHaveLength(1);
  });
});

describe('tissue around a tumor that is removed', () => {
  // The brain is one filled body in which tumor and edema lie, as in an automatic segmentation.
  const at: Vec3 = [0, 0, 20];
  const anatomy: Record<string, Part> = {
    tumor: { structure: 'tumor', mesh: icosphere(10, 12, at) }, brain: { structure: 'brain', mesh: icosphere(40, 24) }, edema: { structure: 'edema', mesh: icosphere(14, 14, at) },
  };
  const around = ['brain', 'edema'];
  const complete: ResectParams = { meshId: 'tumor', method: 'complete', rimMm: 0, corridor: null, around };
  const lost = (parts: Record<string, Part>, id: string) => volume(anatomy[id].mesh) - volume(parts[id].mesh);
  const cavityOf = (parts: Record<string, Part>) => Object.values(parts).find((part) => part.structure === 'cavity')!.mesh;
  /** How much of a structure lies inside the cavity. */
  const inside = async (mesh: MeshData, cavity: MeshData): Promise<number> => (await surgeryOps.removeTools([mesh], [{ kind: 'mesh', mesh: cavity }])).totalMm3;
  const strokes = (...tools: ToolSolid[]): CarveParams => ({ targets: ['tumor'], label: 'Aspirate tumor', strokes: packTools(tools) });
  const aspirate = (parts: Record<string, Part>, params: CarveParams) => carveAgain.run(step(parts), params);
  const ways: Record<string, (parts: Record<string, Part>) => Promise<OperationResult>> = {
    'aspirated in part': (parts) => aspirate(parts, { ...strokes(ball([0, 0, 28], 5), ball([4, 0, 22], 4)), around }),
    // Operations stored before the tissue around was noted open it as well when the step is computed again.
    'aspirated by an operation stored earlier': (parts) => aspirate(parts, strokes(ball([0, 0, 28], 5))),
    'debulked from inside': (parts) => resect.run(step(parts), { ...complete, method: 'debulk', rimMm: 5 }),
    'resected as far as a corridor reaches': (parts) => resect.run(step(parts), { ...complete, method: 'exposed', corridor: { path: [[0, 0, 60], at], entryRadiusMm: 4, targetRadiusMm: 4 } }),
  };

  it.each(Object.keys(ways))('is opened with the tumor %s, and nothing stays in the cavity when the rest is taken out', async (way) => {
    const first = await ways[way](anatomy);
    let parts = after(anatomy, first);
    const removed = (value(first, 'removed') ?? value(first, 'resected'))! * 1000;
    expect(removed).toBeGreaterThan(100);
    for (const id of around) {
      expect(lost(parts, id), id).toBeCloseTo(removed, 0);
      expect(await inside(parts[id].mesh, cavityOf(parts)), id).toBeLessThan(0.01);
      expect(solidProblems(parts[id].mesh), id).toEqual([]);
    }
    parts = after(parts, await resect.run(step(parts), complete));
    for (const id of around) {
      expect(lost(parts, id), id).toBeCloseTo(volume(anatomy.tumor.mesh), 0);
      expect(await inside(parts[id].mesh, cavityOf(parts)), id).toBeLessThan(0.01);
      expect(solidProblems(parts[id].mesh), id).toEqual([]);
    }
    // Hollowing a tumor out asks for some hundred thousand distances.
  }, 90_000);

  it('loses also what an earlier operation left inside the cavity', async () => {
    // Taken out with the brain hidden: it was not opened then.
    let parts = after(anatomy, await aspirate(anatomy, { ...strokes(ball([0, 0, 28], 5)), around: [] }));
    expect(lost(parts, 'brain')).toBe(0);
    parts = after(parts, await resect.run(step(parts), complete));
    for (const id of around) expect(lost(parts, id), id).toBeCloseTo(volume(anatomy.tumor.mesh), 0);
  });

  it('is opened by the aspirator whatever soft tissue it was held on', async () => {
    // A lesion with a name of its own, and the brain itself.
    const parts = { ...anatomy, lesion: { structure: 'cavernoma', mesh: anatomy.tumor.mesh } };
    const lesion = await aspirate(parts, { ...strokes(ball([0, 0, 28], 5)), targets: ['lesion'], around });
    expect(lesion.changes!.map((c) => c.meshId)).toEqual(['lesion', 'brain', 'edema']);
    expect(lost(after(parts, lesion), 'brain')).toBeCloseTo(value(lesion, 'removed')! * 1000, 0);
    const cortex = await aspirate(anatomy, { ...strokes(ball([0, 0, 34], 5)), targets: ['brain'] });
    expect(cortex.changes!.map((c) => c.meshId)).toEqual(['brain', 'edema']);
    // Bone is no part of the brain: the drill leaves it alone.
    const bone = { ...anatomy, skull: { structure: 'skull', mesh: shell(45, 38) } };
    const drilled = await aspirate(bone, { ...strokes(ball([0, 0, 45], 8)), targets: ['skull'] });
    expect(drilled.changes!.map((c) => c.meshId)).toEqual(['skull']);
  });

  it('counts what two shown parts of a tumor share once', async () => {
    const parts = { ...anatomy, core: { structure: 'tumor_core', mesh: icosphere(8, 10, at) } };
    const result = await aspirate(parts, { ...strokes(ball(at, 5)), targets: ['tumor', 'core'] });
    expect(result.changes!.map((c) => c.meshId)).toEqual(['tumor', 'core', 'brain', 'edema']);
    expect(result.created).toHaveLength(2);
    expect(value(result, 'removed')! * 1000 / ((4 / 3) * Math.PI * 125)).toBeCloseTo(1, 1);
    expect(lost(after(parts, result), 'brain')).toBeCloseTo(value(result, 'removed')! * 1000, 0);
  });

  it('is taken out as a whole where nothing of it is left', async () => {
    // A small edema at the border of the tumor, wholly inside of what is removed.
    const parts = { ...anatomy, edema: { structure: 'edema', mesh: icosphere(3, 6, at) } };
    const result = await resect.run(step(parts), complete);
    expect(result.removed).toEqual(['tumor', 'edema']);
    expect(result.changes!.map((c) => c.meshId)).toEqual(['brain']);
  });

  it('does not stand in the way: an open surface stays as it is, and one that is gone is passed over', async () => {
    const { positions, indices } = anatomy.brain.mesh;
    const parts = { ...anatomy, brain: { structure: 'brain', mesh: { positions, indices: indices.slice(3) }, name: 'Brain' } };
    const result = await resect.run(step(parts), { ...complete, around: [...around, 'cerebellum'] });
    expect(result.removed).toEqual(['tumor']);
    expect(result.changes!.map((c) => c.meshId)).toEqual(['edema']);
    expect(result.notes).toEqual(['What was removed is not cut out of Brain. Brain has 1 hole. Use Repair > Fill holes first.']);
  });

  it('is not removed for a tumor whose surface is open: its volume and its cavity are not known', async () => {
    const { positions, indices } = anatomy.tumor.mesh;
    const parts = { ...anatomy, tumor: { structure: 'tumor', mesh: { positions, indices: indices.slice(3) }, name: 'Tumor' } };
    for (const seen of [around, []]) await expect(resect.run(step(parts), { ...complete, around: seen })).rejects.toThrow('Tumor has 1 hole. Use Repair > Fill holes first.');
  });

  it('is the brain and the edema that are shown and not locked', () => {
    const { objects } = step({ ...anatomy, cerebellum: { structure: 'cerebellum', mesh: anatomy.brain.mesh }, lobe: { structure: 'frontal_lobe_left', mesh: anatomy.brain.mesh }, vein: { structure: 'veins', mesh: anatomy.edema.mesh } });
    const set = (id: string, change: Partial<StageObject>) => objects.map((o) => (o.mesh_id === id ? { ...o, ...change } : o));
    expect(tissueAround(set('lobe', { visible: false }), ['tumor'])).toEqual(['brain', 'edema', 'cerebellum']);
    expect(tissueAround(set('brain', { locked: true }), ['tumor'])).toEqual(['edema', 'cerebellum', 'lobe']);
    expect(tissueAround(objects, ['edema'])).toEqual(['brain', 'cerebellum', 'lobe']);
  });
});

describe('bone removed at the spine', () => {
  // The laminae were segmented on their own as well and lie wholly inside the vertebra.
  const parts = { vertebra_l4: { structure: 'vertebra_l4', mesh: box([40, 40, 20], 2) }, laminae: { structure: 'laminae', mesh: box([40, 10, 20], 2, [0, -15, 0]) } };
  const window = { center: [0, -15, 0] as Vec3, axes: [[1, 0, 0], [0, -1, 0], [0, 0, 1]] as [Vec3, Vec3, Vec3], size: [16, 12, 30] as [number, number, number] };
  const params: LaminectomyParams = { targets: ['vertebra_l4', 'laminae'], kind: 'laminectomy', box: window, openDeg: 30, side: 'right' };

  it('counts once what two structures share', async () => {
    const result = await laminectomy.run(step(parts), params);
    expect(result.changes!.map((c) => c.meshId)).toEqual(['vertebra_l4', 'laminae']);
    // 16 x 11 mm of the vertebra, whose back is 1 mm in front of that of the box; the laminae are 10 mm of it.
    expect(value(result, 'removed')! * 1000).toBeCloseTo(16 * 11 * 20, 0);
    expect(value(await laminectomy.run(step(parts), { ...params, targets: ['laminae'] }), 'removed')! * 1000).toBeCloseTo(16 * 10 * 20, 0);
    // The cut of a laminoplasty is 2 mm wide, on the side that opens.
    const hinged = await laminectomy.run(step(parts), { ...params, kind: 'laminoplasty' });
    expect(hinged.created).toHaveLength(2);
    expect(value(hinged, 'removed')! * 1000).toBeCloseTo(2 * 11 * 20, 0);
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

  it('says how much of a stroke each structure lost when it went through two', async () => {
    // The flap lies beside the skull, 1 mm apart. A third of the ball is on its side.
    const parts = { skull: { structure: 'skull', mesh: bone }, flap: { structure: 'bone_flap', mesh: box([40, 40, 20], 4, [41, 0, 0]) } };
    const result = await carveAgain.run(step(parts), { ...drill([], ball([19, 0, 0], 5)), targets: ['skull', 'flap'] });
    const cap = (h: number) => (Math.PI * h * h * (15 - h)) / 3;
    expect(value(result, 'removed:flap')! * 1000 / cap(3)).toBeCloseTo(1, 1);
    expect(value(result, 'removed:skull')! * 1000 / (cap(10) - cap(4))).toBeCloseTo(1, 1);
    expect(value(result, 'removed')).toBeCloseTo(value(result, 'removed:flap')! + value(result, 'removed:skull')!, 5);
    // One structure has the one figure.
    const one = await carveAgain.run(step({ skull: parts.skull }), drill([], ball([19, 0, 0], 5)));
    expect(one.metrics!.map((m) => m.key)).toEqual(['removed', 'removed_area']);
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
  const cut = (kerfMm: number, holes: number, maxDepthMm = 25, mesh = skull) => {
    const at = Array.from({ length: holes }, (_, i) => Math.round((i / holes) * outline.line.length) % outline.line.length);
    const burrHoles = at.map((k) => ({ center: outline.line[k], normal: outline.normals[k] }));
    return craniotomy.run(step({ skull: { structure: 'skull', mesh, name: 'Skull' } }), { meshId: 'skull', ...outline, kerfMm, burrHoles, burrDiameterMm: 12, maxDepthMm, flap: 'lift', liftMm: 45 });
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
    for (const made of [sawn, drilled, wide]) expect(made.notes).toEqual([]);
  });

  it('leaves the inner surface closed where the bone is thicker than the deepest cut, and says so', async () => {
    const through = await cut(2, 2, 25, shell(85, 75));
    const blind = await cut(2, 2, 5, shell(85, 75));
    expect(value(blind, 'opening_area')! / value(through, 'opening_area')!).toBeCloseTo(1, 3);
    expect(value(through, 'opening_inner_area')).toBeGreaterThan(20);
    expect(value(blind, 'opening_inner_area')).toBe(0);
    expect(blind.notes).toContain('Skull is thicker than the deepest cut of 5 mm. Its inner surface stays closed.');
    // The bone is as thick as before, however deep the cut.
    expect(value(through, 'bone_thickness')).toBeCloseTo(10, 0);
    expect(value(blind, 'bone_thickness')).toBeCloseTo(value(through, 'bone_thickness')!, 2);

    // 6 mm on one side of the opening and 14 mm on the other.
    const uneven = shell(85, 75, [12, 0, 0]);
    const partly = await cut(2, 2, 9, uneven);
    const share = value(partly, 'opening_inner_area')! / value(await cut(2, 2, 25, uneven), 'opening_inner_area')!;
    // The cut gets 9.6 mm deep, as far as the bone is thick 9.7 mm beside the middle: 0.29 of a disc of 58 mm lie beyond, and one of the burr holes.
    expect(share).toBeGreaterThan(0.29);
    expect(share).toBeLessThan(0.34);
    expect(partly.notes).toContain('Skull is thicker than the deepest cut of 9 mm in places. Its inner surface stays closed there.');
  });

  it('leaves bone that lies deeper below an earlier opening, and says so', async () => {
    const small = onSphere(openingOutline('circle', 40, 40), 85);
    const params: CraniotomyParams = { meshId: 'skull', ...small, kerfMm: 2, burrHoles: [], burrDiameterMm: 12, maxDepthMm: 25, flap: 'remove', liftMm: 45 };
    const opened = (await craniotomy.run(step({ skull: { structure: 'skull', mesh: skull, name: 'Skull' } }), params)).changes![0].mesh!;
    // A piece of bone 16 mm below the vault, like the sphenoid wing below the opening of a pterional craniotomy
    const wing = await booleanMeshes(shell(69, 66), box([34, 34, 60], 4, [0, 0, 85]), 'intersect');
    const [plain, deeper] = [await cut(2, 0, 25, opened), await cut(2, 0, 25, mergeMeshes([opened, wing]))];
    expect(plain.notes).toEqual([]);
    expect(deeper.notes).toEqual(['Inside the outline, Skull has other parts that lie deeper. They stay as they are.']);
    for (const key of ['opening_area', 'opening_inner_area', 'flap_volume']) expect(value(deeper, key)! / value(plain, key)!, key).toBeCloseTo(1, 2);
    expect(volume(deeper.changes![0].mesh!) - volume(plain.changes![0].mesh!)).toBeCloseTo(volume(wing), -1);
  });
});

describe('the dura opened where it was opened before', () => {
  it('gives no second flap: nothing is left inside the outline', async () => {
    const parts: Record<string, Part> = { dura: { structure: 'dura', mesh: shell(78.5, 77.5), name: 'Dura' } };
    const { line, normals } = onSphere(openingOutline('circle', 40, 40, 48), 78.5);
    for (const params of [{ kind: 'flap', line: line.slice(3, 46), normals: normals.slice(3, 46) }, { kind: 'remove', line, normals }] as const) {
      const dura = { meshId: 'dura', arms: [], angleDeg: 130, bendMm: 4, ...params, line: [...params.line], normals: [...params.normals] };
      const first = await openDura.run(step(parts), dura);
      expect(volume(first.created![0].mesh), params.kind).toBeGreaterThan(1000);
      await expect(openDura.run(step(after(parts, first)), dura), params.kind).rejects.toThrow('The outline does not reach Dura.');
    }
  });
});

describe('burr holes', () => {
  it('store how much of the bone they open, also without an outline', async () => {
    const skull = { skull: { structure: 'skull', mesh: shell(85, 79) } };
    const at = onSphere([[0, 0], [35, 0], [0, 45]], 85);
    const params: CraniotomyParams = { meshId: 'skull', line: [], normals: [], kerfMm: 2, burrHoles: at.line.map((center, i) => ({ center, normal: at.normals[i] })), burrDiameterMm: 14, maxDepthMm: 25, flap: 'lift', liftMm: 45 };
    const three = await craniotomy.run(step(skull), params);
    expect(three.label).toBe('Burr holes');
    expect(three.metrics!.map((m) => m.key)).toEqual(['opening_area', 'opening_inner_area', 'bone_lost']);
    for (const key of ['opening_area', 'opening_inner_area']) expect(value(three, key), key).toBeCloseTo(4.63, 1);
    const one = await craniotomy.run(step(skull), { ...params, burrHoles: params.burrHoles.slice(0, 1) });
    for (const key of ['opening_area', 'opening_inner_area']) expect(value(one, key), key).toBeCloseTo(1.54, 1);
    // A hole of 5 mm in bone of 10 mm does not open the inner table.
    const blind = await craniotomy.run(step({ skull: { structure: 'skull', mesh: shell(85, 75), name: 'Skull' } }), { ...params, burrHoles: params.burrHoles.slice(0, 1), maxDepthMm: 5 });
    expect(value(blind, 'opening_area')).toBeCloseTo(1.54, 1);
    expect(value(blind, 'opening_inner_area')).toBe(0);
    expect(blind.notes).toEqual(['Skull is thicker than the deepest cut of 5 mm. Its inner surface stays closed.']);
  });
});

describe('an incision that is held open', () => {
  const line = onSphere(Array.from({ length: 41 }, (_, i): [number, number] => [-40 + 2 * i, 0]), 92);
  const incision: IncisionParams = { ...line, layers: ['scalp', 'muscle'], closed: false, closing: null, widthMm: 1.5, flap: false, angleDeg: 120, bendMm: 14 };
  const parts = { scalp: { structure: 'scalp', mesh: shell(92, 86) }, muscle: { structure: 'temporal_muscle', mesh: shell(85, 82) } };
  const openAt = (mesh: MeshData, mm: number) => !solidIntervals(mesh, [0, 0, 0], [0, Math.sin(mm / 92), Math.cos(mm / 92)]).length;

  it('opens every layer that it cuts, and says what that is', async () => {
    const held = await incise.run(step(parts), { ...incision, spreadMm: 30 });
    expect(held.changes!.map((c) => c.meshId)).toEqual(['scalp', 'muscle']);
    for (const { mesh } of held.changes!) {
      expect(solidProblems(mesh)).toEqual([]);
      for (const mm of [-14, -7, 0, 7, 14]) expect(openAt(mesh, mm)).toBe(true);
      for (const mm of [-17, 17]) expect(openAt(mesh, mm)).toBe(false);
    }
    const note = 'Held open as geometry only: the tissue beside the wound is pushed together, and its volume falls.';
    expect(held.notes).toEqual([note]);
    expect(volume(held.changes![0].mesh)).toBeLessThan(volume(parts.scalp.mesh) - 4000);

    // No further than the blade has cut, as in plans from before there was this setting.
    for (const spreadMm of [undefined, 0, 1]) {
      const plain = await incise.run(step(parts), { ...incision, spreadMm });
      expect(plain.notes).toEqual([]);
      expect(openAt(plain.changes![0].mesh, 2)).toBe(false);
    }
    // A flap leaves its own opening.
    const flap = await incise.run(step(parts), { ...incision, ...onSphere(Array.from({ length: 31 }, (_, i): [number, number] => [Math.cos((i / 30) * Math.PI) * 30, Math.sin((i / 30) * Math.PI) * 30]), 92), layers: ['scalp'], flap: true, spreadMm: 30 });
    expect(flap.notes).toEqual([]);
    expect(openAt(flap.changes![0].mesh, 34)).toBe(false);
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
    const second = await incise.run(step(cut), reflection(stored(incision, first), 120, 14));
    expect(second.changes!.map((c) => c.meshId)).toEqual(['scalp']);
    expect(second.notes).toEqual([]);
    // Asked for all layers again, the muscle under the base is not split off without any cut along the line either.
    const all = await incise.run(step(cut), { ...reflection(stored(incision, first), 120, 14), layers: incision.layers });
    expect(all.changes!.map((c) => c.meshId)).toEqual(['scalp']);
    expect(all.notes).toEqual(['muscle is not reached and stays as it is.']);
  });

  it('cuts the line itself, in every layer, where no incision has opened it any more', async () => {
    // A muscle under the right side of the line: most of the line runs past it.
    const [out, across]: [Vec3, Vec3] = [[Math.sin(40 / 92), 0, Math.cos(40 / 92)], [0, 1, 0]];
    const strip = transformMesh(box([44, 30, 4], 4), frameMatrix([out[2], 0, -out[0]], across, out, scale(out, 80)));
    const head = { ...parts, muscle: { structure: 'temporal_muscle', mesh: strip } };
    const once = await incise.run(step(head), { ...incision, flap: true });
    expect(once.changes!.map((c) => c.meshId)).toEqual(['scalp', 'muscle']);
    const first = await incise.run(step(head), incision);
    const later = reflection(stored(incision, first), 120, 14);
    expect(later.layers).toEqual(['scalp', 'muscle']);

    const metrics = (result: OperationResult) => Object.fromEntries(result.metrics!.map((m) => [m.key, m.value]));
    const second = await incise.run(step(after(head, first)), later);
    expect(Object.keys(metrics(second))).toEqual(['layer_thickness', 'flap_area']);
    // The step of the incision is gone: the same operation on anatomy that is closed.
    const alone = await incise.run(step(head), later);
    expect(metrics(alone)).toEqual(metrics(once));
    for (const result of [second, alone]) {
      expect(result.notes).toEqual([]);
      expect(result.changes!.map((c) => c.meshId)).toEqual(['scalp', 'muscle']);
      result.changes!.forEach((change, i) => {
        expect(volume(change.mesh) / volume(once.changes![i].mesh), change.meshId).toBeCloseTo(1, 3);
        expect(volume(result.created![i].mesh) / volume(once.created![i].mesh), `${change.meshId} flap`).toBeCloseTo(1, 2);
      });
    }
  });

  it('gives no thickness where nothing shows the inner side of the layer', async () => {
    // A filled head without a skull: the cut ends 30 mm deep, which says nothing about the skin.
    const filled = { scalp: { structure: 'scalp', mesh: icosphere(92, 40), name: 'Scalp' } };
    const result = await incise.run(step(filled), { ...incision, layers: ['scalp'], flap: true });
    expect(value(result, 'layer_thickness')).toBeUndefined();
    expect(result.notes).toEqual(['The cut ends 30 mm deep: neither Scalp nor a skull below it shows where the layer ends. Its thickness is not given.']);
    // A skull that lies under a part of the flap only
    const half = (await surgeryOps.removeTools([shell(86, 80)], [{ kind: 'box', matrix: [200, 0, 0, 0, 0, 200, 0, 0, 0, 0, 200, 0, 100, 0, 0, 1] }])).parts[0];
    const partly = await incise.run(step({ ...filled, skull: { structure: 'skull', mesh: (half as { mesh: MeshData }).mesh } }), { ...incision, layers: ['scalp'], flap: true });
    expect(value(partly, 'layer_thickness')).toBeUndefined();
    expect(partly.notes![0]).toMatch(/^The cut ends 30 mm deep in places: /);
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
