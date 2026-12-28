import { describe, expect, it } from 'vitest';
import type { CameraState, PlanStage, StageObject } from '@/lib/api/types';
import { dist, IDENTITY } from '@/lib/vec';
import { HOLD_SECONDS, MOVE_SECONDS } from './player';
import { ease, frameAt, turntable, videoSeconds, type VideoSpec } from './recorder';

const camera = (x: number): CameraState => ({ position: [x, -300, 40], target: [0, 0, 20], up: [0, 0, 1], fov: 30, orthographic: false, orthoHeight: 200 });
const object = (mesh_id: string, version_id: string, opacity = 1): StageObject => ({ mesh_id, version_id, visible: true, opacity, color: '#ffffff', wireframe: false, locked: false, transform: IDENTITY, flap: null }) as unknown as StageObject;
const stage = (name: string, objects: StageObject[], view: CameraState | null): PlanStage => ({ id: name, name, objects, camera: view, trajectories: [], measurements: [], annotations: [], clips: [], operations: [] }) as unknown as PlanStage;
const STAGES = [stage('Anatomy', [object('skull', 'a')], camera(0)), stage('Craniotomy', [object('skull', 'b')], null), stage('Resection', [object('skull', 'b')], camera(100))];
const spec = (more: Partial<VideoSpec>): VideoSpec => ({ kind: 'plan', stages: STAGES, camera: camera(0), width: 1280, height: 720, seconds: 8, speed: 1, marks: true, background: '#000000', ...more });

describe('videos', () => {
  it('turns the camera around the patient at the same distance and height, once', () => {
    const start = camera(50);
    for (const angle of [0.7, 2, Math.PI]) {
      const turned = turntable(start, angle);
      expect(dist(turned.position, turned.target)).toBeCloseTo(dist(start.position, start.target), 6);
      expect(turned.position[2]).toBeCloseTo(40, 6);
      expect(turned.up).toEqual([0, 0, 1]);
    }
    const last = frameAt(spec({ kind: 'turn', stages: [STAGES[0]], camera: start }), 8).camera!;
    last.position.forEach((v, i) => expect(v).toBeCloseTo(start.position[i], 6));
  });

  it('holds on every step and moves in between', () => {
    const plan = spec({});
    const cycle = HOLD_SECONDS + MOVE_SECONDS;
    expect(videoSeconds(plan)).toBeCloseTo(2 * cycle + 2, 6);
    expect(videoSeconds(spec({ speed: 2 }))).toBeCloseTo(cycle + 1, 6);
    // Resting on a step: its own objects, with labels
    const rest = frameAt(plan, HOLD_SECONDS / 2);
    expect(rest).toMatchObject({ stage: STAGES[0], title: '1  Anatomy', marks: true });
    expect(rest.objects).toBeUndefined();
    // On the way both shapes are there and labels are not
    const between = frameAt(plan, HOLD_SECONDS + MOVE_SECONDS * 0.4);
    expect(between.objects!.map((o) => o.version_id)).toEqual(['a', 'b']);
    expect(between.marks).toBe(false);
    expect(between.title).toBe('1  Anatomy');
    expect(frameAt(plan, HOLD_SECONDS + MOVE_SECONDS * 0.9).title).toBe('2  Craniotomy');
    // The last frame rests on the last step, also a little past the end
    for (const at of [videoSeconds(plan) - 0.01, videoSeconds(plan) + 1]) expect(frameAt(plan, at)).toMatchObject({ stage: STAGES[2], title: '3  Resection' });
  });

  it('keeps the first view for steps without one and has no jumps', () => {
    const plan = spec({});
    expect(frameAt(plan, HOLD_SECONDS + MOVE_SECONDS + 0.1).camera).toEqual(STAGES[0].camera);
    let before = frameAt(plan, 0).camera!;
    let longest = 0;
    for (let i = 1; i <= videoSeconds(plan) * 30; i++) {
      const now = frameAt(plan, i / 30).camera!;
      longest = Math.max(longest, dist(now.position, before.position));
      before = now;
    }
    // 100 mm in 1.6 s with easing: at most one and a half times the mean speed
    expect(longest).toBeLessThan((100 / (MOVE_SECONDS * 30)) * 1.6);
    expect(ease(0)).toBe(0);
    expect(ease(1)).toBe(1);
  });
});
