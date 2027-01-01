import { describe, expect, it } from 'vitest';
import { initialPlanData } from './plan-data';
import { isReadable } from './plan-check';

const IDENTITY = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
const camera = () => ({ position: [0, 300, null], target: [0, 0, 0], up: [0, 0, 1] });
/** A plan with one of everything that the workstation relies on, and nothing else */
const full = () => ({
  schema: 1, critical_mesh_ids: ['artery'], acpc: { ac: [0, 0, 0], pc: [0, -25, 0], midline: [0, 0, 40] }, viewpoints: [{ camera: camera() }],
  stages: [{
    id: 'first', camera: camera(),
    objects: [{ mesh_id: 'skull', version_id: 'v1', visible: true, opacity: 1, color: '#ffffff', transform: [...IDENTITY] }],
    operations: [{ params: {}, metrics: [{ label: 'Opening' }], changes: [{ before_version_id: null, after_version_id: 'v2' }] }],
    measurements: [{ points: [[0, 0, 0]], value: 4, mesh_version_ids: ['v1'], created_at: '2026-01-01T00:00:00Z' }],
    annotations: [{ text: 'Here', point: [0, 0, 0] }],
    trajectories: [{ name: 'Path', color: '#ffffff', points: [[0, 0, 0], [0, 0, 9]], corridor: {}, implant: { kind: 'screw', diameter_mm: 4, length_mm: 30 } }],
    clips: [{ normal: [0, 0, 1], scope: ['skull'] }],
  }],
});
type Node = Record<string, unknown>;
/** Every part of a document, with how to take it out of a fresh one */
function parts(node: unknown, path: string[] = []): string[][] {
  if (typeof node !== 'object' || node === null) return [];
  return Object.keys(node).flatMap((key) => [[...path, key], ...parts((node as Node)[key], [...path, key])]);
}
function without(path: string[]): unknown {
  const data = full();
  let node = data as unknown as Node;
  for (const key of path.slice(0, -1)) node = node[key] as Node;
  if (Array.isArray(node)) node.splice(Number(path.at(-1)), 1);
  else delete node[path.at(-1)!];
  return data;
}

describe('a stored plan', () => {
  it('is readable with what the workstation relies on, whatever else it has', () => {
    expect(isReadable(full())).toBe(true);
    expect(isReadable({ ...full(), later: { something: 'new' } })).toBe(true);
    expect(isReadable(initialPlanData([]))).toBe(true);
    expect(isReadable({ ...full(), stages: [] })).toBe(true); // it starts with the anatomy of the case
  });

  it('is not when one of these parts is missing', () => {
    // Entries of lists, and what an entry need not have
    const optional = ['acpc', 'camera', 'implant', 'scope', 'label', 'before_version_id', 'after_version_id'];
    const needed = parts(full()).filter((path) => !optional.includes(path.at(-1)!) && (!/^\d+$/.test(path.at(-1)!) || ['ac', 'position', 'transform', 'normal'].includes(path.at(-2)!))).map((path) => path.join('.'));
    expect(needed).toContain('stages.0.trajectories');
    expect(needed.filter((path) => isReadable(without(path.split('.'))))).toEqual([]);
  });

  it('is not when what was set by hand before an operation is anything else than a list of structures', () => {
    const set = (hand: unknown) => {
      const data = full();
      Object.assign(data.stages[0].operations[0], { hand });
      return data;
    };
    expect([undefined, null, [], [{ mesh_id: 'tumor', version_id: 't2' }, { mesh_id: 'skull', visible: false }]].map((hand) => isReadable(set(hand)))).toEqual([true, true, true, true]);
    expect([{}, 'tumor', [null], ['tumor'], [{ version_id: 't2' }]].map((hand) => isReadable(set(hand)))).toEqual([false, false, false, false, false]);
  });

  it('is not when it was made with another version, has two steps with one id, or is no plan at all', () => {
    expect([{ ...full(), schema: 2 }, { ...full(), stages: [...full().stages, ...full().stages] }, null, 'plan', []].filter(isReadable)).toEqual([]);
  });
});
