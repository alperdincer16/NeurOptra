import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Mesh } from '@/lib/api/types';
import { IDENTITY } from '@/lib/vec';
import { sphereMesh } from '../engine/shapes';
import { remapIds } from './ids';
import { addVersion, applyIds, changeStage, currentStage, localVersions, openPlan, stageObjectOf, usePlan } from './plan';

vi.mock('../session', () => ({ session: () => ({ meshes: { rename: () => undefined, put: async () => undefined } }) }));

const version = { id: 'v1' } as Mesh['current_version'];
const skull = { id: 'skull', name: 'Skull', structure: 'skull', color: '#ffffff', opacity: 1, origin: 'imaging', current_version: version, original_version: version } as Mesh;

describe('ids in a stored plan', () => {
  it('are replaced everywhere, also in the key of a figure', () => {
    const map = new Map([['local-part', 'P'], ['v-local', 'V']]);
    const operation = { metrics: [{ key: 'removed:local-part', value: 2 }, { key: 'removed:brain', value: 3 }, { key: 'length', value: 40 }], changes: [{ mesh_id: 'local-part', after_version_id: 'v-local' }], note: 'local-part: kept' };
    expect(remapIds(operation, map)).toEqual({ metrics: [{ key: 'removed:P', value: 2 }, { key: 'removed:brain', value: 3 }, { key: 'length', value: 40 }], changes: [{ mesh_id: 'P', after_version_id: 'V' }], note: 'local-part: kept' });
    // What holds none of them stays the same object.
    expect(remapIds(operation.metrics[1], map)).toBe(operation.metrics[1]);
  });
});

describe('ids of new geometry', () => {
  beforeEach(() => {
    localVersions.clear();
    openPlan(null, [skull]);
  });

  it('keeps work that began before the plan was stored and ends after it', async () => {
    const cut = await addVersion('skull', sphereMesh([0, 0, 0], 1), { kind: 'simulated', label: 'Cut', parent: 'v1' });
    const created = { ...currentStage().objects[0], mesh_id: 'local-flap', version_id: 'local-flap-v', transform: IDENTITY };
    changeStage('Cut', (stage) => ({ ...stage, objects: [{ ...stage.objects[0], version_id: cut }, created] }));
    // An operation reads the step, the plan is stored, and only then the operation is done.
    const before = currentStage();
    applyIds(new Map([[cut, 'V2'], ['local-flap', 'F'], ['local-flap-v', 'F1']]));
    const next = await addVersion('local-flap', sphereMesh([0, 0, 0], 1), { kind: 'simulated', label: 'Turned', parent: 'local-flap-v' });
    expect(localVersions.get(next)).toMatchObject({ mesh_id: 'F', parent: 'F1' });
    changeStage('Turn', (stage) => ({ ...stage, objects: before.objects.map((o) => (o.mesh_id === 'local-flap' ? { ...o, version_id: next } : o)) }));
    expect(currentStage().objects.map((o) => [o.mesh_id, o.version_id])).toEqual([['skull', 'V2'], ['F', next]]);
    expect(stageObjectOf('local-flap')?.mesh_id).toBe('F');
    // Undo leads back to stored surfaces, too.
    expect(JSON.stringify(usePlan.getState().past)).not.toContain(cut);
  });
});
