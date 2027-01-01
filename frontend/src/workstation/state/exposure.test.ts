import { beforeEach, describe, expect, it, vi } from 'vitest';
import { toast } from '@/components/ui';
import type { CameraState } from '@/lib/api/types';
import { box, icosphere } from '@/lib/geometry/testing/shapes';
import { IDENTITY, translation } from '@/lib/vec';
import { orbit, pan, setProjection, zoom } from '../engine/camera';
import { scenePanes } from '../views/panes';
import { ScenePane } from '../views/scene-pane';
import { openBench, resetBench, showAs } from './analysis.fixtures';
import { useCase } from './case';
import { exposureKey, keepExposure, measureExposure, resetExposure, useExposure } from './exposure';
import { setVisible } from './objects';
import { measuredOn } from '../tools/measured';
import { session } from '../session';
import { applyIds, currentStage } from './plan';
import { resetView, setView, view } from './view';

vi.mock('../session', async (original) => {
  const bench = { current: null as unknown };
  return { ...(await original<typeof import('../session')>()), bench, hasSession: () => bench.current !== null, session: () => bench.current };
});

/** A tumor, and in front of it (anterior) a plate of bone. Nothing is behind it. */
const tumor = icosphere(15, 3, [30, 0, 20]);
const plate = box([80, 4, 80], 4, [30, 30, 20]);
/** Looks at the tumor from anterior where `y` is positive, and from posterior where it is not. */
const from = (y: number): CameraState => ({ position: [30, y, 20], target: [30, 0, 20], up: [0, 0, 1], fov: 28, orthographic: false, orthoHeight: 120 });

/** What the panel compares to dim a result, and to offer "Keep in this step" */
const holds = (): boolean => {
  const { result } = useExposure.getState();
  return !!result && result.key === exposureKey(result.targetId);
};
const result = () => useExposure.getState().result!;

beforeEach(() => {
  resetBench();
  resetView();
  resetExposure();
  scenePanes.clear();
  scenePanes.add(Object.assign(Object.create(ScenePane.prototype) as object, { width: 900, height: 600, source: null, invalidate: () => undefined }) as unknown as ScenePane);
});

describe('exposure from the current view', () => {
  it.each(['result', 'error'])('keeps its %s out of another case that was opened meanwhile', async (end) => {
    const said = vi.spyOn(toast, 'error').mockImplementation(() => undefined);
    await openBench({ tumor, skull: plate });
    setView({ camera: from(400) });
    const closing = new AbortController();
    const area = Promise.withResolvers<{ visibleMm2: number; facingMm2: number; totalMm2: number }>();
    const begun = new Promise<void>((resolve) => Object.assign(session(), { signal: closing.signal, background: { ...session().background, visibleArea: () => (resolve(), area.promise) } }));
    const measuring = measureExposure('tumor');
    await begun;
    closing.abort();
    resetExposure();
    await openBench({ tumor });
    useExposure.setState({ running: true }); // for the exposure that is measured there
    if (end === 'result') area.resolve({ visibleMm2: 0, facingMm2: 1, totalMm2: 2 });
    else area.reject(new Error('The geometry engine was closed.'));
    await measuring;
    expect(useExposure.getState()).toEqual({ result: null, running: true, current: false });
    expect(said).not.toHaveBeenCalled();
  });

  it('holds only for the view it was measured from', async () => {
    await openBench({ tumor, skull: plate });
    setView({ camera: from(400) });
    await measureExposure('tumor');
    expect(result().visibleMm2).toBe(0);
    expect(result().inTheWay.map((b) => b.name)).toEqual(['Skull']);
    expect(holds()).toBe(true);

    const measured = view().camera!;
    const others: [string, CameraState][] = [
      ['from posterior', from(-400)], ['turned by three degrees', orbit(measured, 0.05, 0)], ['closer', zoom(measured, 1.3)], ['moved to the side', pan(measured, 0.2, 0)], ['parallel', setProjection(measured, true)],
    ];
    for (const [name, camera] of others) {
      setView({ camera });
      expect(holds(), name).toBe(false);
      // Not even when the button is still there
      keepExposure();
      expect(currentStage().measurements, name).toEqual([]);
      // Back again: rounding errors on the way do not count.
      setView({ camera: name === 'parallel' ? setProjection(camera, false) : { ...measured } });
      expect(holds(), `back from ${name}`).toBe(true);
    }
    setVisible(['skull'], false);
    expect(holds()).toBe(false);

    await measureExposure('tumor');
    expect(result().visibleMm2).toBeGreaterThan(1000);
    keepExposure();
    expect(currentStage().measurements.map((m) => m.label)).toEqual(['Exposed surface of Tumor', 'Narrowest working angle at Tumor']);
  });

  it('is kept with what can be in the way, and is out of date once that is moved, changed, hidden or shown', async () => {
    await openBench({ tumor, skull: plate, skin: box([90, 2, 90], 4, [30, 60, 20]), brain: icosphere(5, 1, [30, -60, 20]) });
    setVisible(['skin'], false);
    setView({ camera: from(-400) });
    await measureExposure('tumor');
    keepExposure();
    const { measurements } = currentStage();
    expect(measurements.map((m) => [m.mesh_version_ids, m.in_the_way!.mesh_version_ids])).toEqual([[['tumor-v1'], ['skull-v1', 'brain-v1']], [['tumor-v1'], ['skull-v1', 'brain-v1']]]);
    const said = () => measurements.map((m) => measuredOn(m, currentStage(), useCase.getState().meshes));
    expect(said()).toEqual([{ names: ['Tumor'], doubt: null }, { names: ['Tumor'], doubt: null }]);
    // The plate is put between the tumor and the eye.
    showAs('skull', { transform: translation([0, -60, 0]) });
    expect(said()[0]).toEqual({ names: ['Tumor'], doubt: 'Out of date: a structure that can be in the way (Skull) has been moved since.' });
    showAs('skull', { transform: IDENTITY });
    expect(said()[0].doubt).toBeNull();
    // One that was hidden counted as removed.
    showAs('skin', { transform: translation([0, -60, 0]) });
    expect(said()[0].doubt).toBeNull();
    setVisible(['skin'], true);
    expect(said()[0].doubt).toBe('Out of date: a structure that can be in the way (Skin) was shown since.');
    setVisible(['skin', 'skull'], false);
    expect(said()[0].doubt).toBe('Out of date: a structure that can be in the way (Skull) was hidden since.');
    // The target itself is in the way of nothing.
    setVisible(['skull'], true);
    setVisible(['tumor'], false);
    expect(said()[0].doubt).toBeNull();
  });

  it('no longer holds when a hidden target is moved, and holds on when the plan is saved', async () => {
    await openBench({ tumor, skull: plate });
    setVisible(['tumor'], false);
    setView({ camera: from(-400) });
    await measureExposure('tumor');
    expect(result().visibleMm2).toBeGreaterThan(1000);
    expect(useExposure.getState().current).toBe(true);
    showAs('tumor', { transform: translation([0, 0, 60]) });
    expect(useExposure.getState().current).toBe(false);
    keepExposure();
    expect(currentStage().measurements).toEqual([]);
    showAs('tumor', { transform: IDENTITY });
    expect(useExposure.getState().current).toBe(true);
    // Saving: the surface that a step made gets the id that the server gives it.
    showAs('skull', { version_id: 'local-opened' });
    await session().meshes.put('local-opened', plate);
    setView({ camera: from(400) });
    await measureExposure('tumor');
    expect(result().inTheWay.map((b) => b.meshId)).toEqual(['skull']);
    applyIds(new Map([['local-opened', 'stored-1']]));
    expect(useExposure.getState().current).toBe(true);
    keepExposure();
    expect(currentStage().measurements[0].in_the_way!.mesh_version_ids).toEqual(['stored-1']);
  });

  it('tells the panel once when the view leaves the one that was measured, and once when it returns', async () => {
    await openBench({ tumor, skull: plate });
    setView({ camera: from(400) });
    let told = 0;
    const stop = useExposure.subscribe(() => { told += 1; });
    setView({ camera: from(380) });
    setView({ camera: from(400) });
    expect(told).toBe(0); // nothing measured yet
    await measureExposure('tumor');
    told = 0;
    expect(useExposure.getState().current).toBe(true);
    setView({ hoveredMesh: 'tumor' });
    expect(told).toBe(0);
    // A drag of the mouse: many movements, one message
    for (let i = 1; i <= 20; i++) setView({ camera: orbit(from(400), i * 0.02, 0) });
    expect(told).toBe(1);
    expect(useExposure.getState().current).toBe(false);
    setView({ camera: from(400) });
    expect(told).toBe(2);
    expect(useExposure.getState().current).toBe(true);
    setVisible(['skull'], false);
    expect(told).toBe(3);
    expect(useExposure.getState().current).toBe(false);
    stop();
    // The case is closed while a result is there: nothing holds any more, and nothing is asked of what is gone.
    setVisible(['skull'], true);
    expect(useExposure.getState().current).toBe(true);
    resetBench();
    resetView();
    expect(useExposure.getState().current).toBe(false);
  });

  it('is measured from the view at the click, also when it is turned while the surfaces load', async () => {
    const meshes = await openBench({ tumor, skull: plate }, { notLoaded: ['skull'] });
    void meshes.load({ id: 'skull-v1', triangle_count: 12 }); // the 3D view asks for all that it shows
    setView({ camera: from(400) });
    const running = measureExposure('tumor');
    setView({ camera: from(-400) });
    await running;
    // From anterior the plate hides the tumor. The view shows it from posterior by now.
    expect(result().visibleMm2).toBe(0);
    expect(holds()).toBe(false);
    setView({ camera: from(400) });
    expect(holds()).toBe(true);
  });

  it('follows the lines of sight in a parallel view, wherever the picture was moved to', async () => {
    // Two plates with a gap of 20 mm between them, through which the tumor is seen
    await openBench({ tumor, skull: box([80, 4, 80], 4, [80, 30, 20]), bone: box([80, 4, 80], 4, [-20, 30, 20]) });
    const straight = setProjection(from(400), true);
    setView({ camera: straight });
    await measureExposure('tumor');
    const first = result();
    expect(first.visibleMm2).toBeGreaterThan(300);
    // Across the gap: 10 mm to either side, 30 mm in front of the center of the tumor
    expect(first.angles!.narrowestDeg).toBeGreaterThan(30);
    expect(first.angles!.narrowestDeg).toBeLessThanOrEqual((2 * Math.atan(10 / 28) * 180) / Math.PI);

    // The same view, moved: the tumor lies at the edge of the picture. Nothing in front of it has changed.
    setView({ camera: { ...straight, position: [230, 400, 20], target: [230, 0, 20] } });
    expect(holds()).toBe(true);
    await measureExposure('tumor');
    expect(result()).toEqual(first);
    // Turned, it is another view.
    setView({ camera: orbit(straight, 0.1, 0) });
    expect(holds()).toBe(false);
  });
});
