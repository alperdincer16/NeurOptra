import { describe, expect, it } from 'vitest';
import type { AuditEntry } from './api/types';
import { describeAction, describeDetail, type Names } from './audit';

const PLAN = '3f9a1c2b7d5e4f60a1b2c3d4e5f60718';
const OTHER = '8c1d0e9fa2b34c5d8e7f60718293a4b5';
const STEP = 'b7e21f04c9d84a3fb6157e0c2d9f8a61';
const names: Names = new Map([[PLAN, 'Plan 1'], [OTHER, 'Endoscopic approach']]);

const entry = (action: string, detail: AuditEntry['detail']): AuditEntry =>
  ({ id: 'e1', created_at: '2026-01-05T08:00:00Z', user: null, action, resource_type: 'case', resource_id: 'c1', case_id: 'c1', ip: null, detail, people: {} });
const picture = (detail: AuditEntry['detail'], known: Names = names) => describeDetail(entry('export.screenshot', { width: 1920, height: 1080, ...detail }), known).details;
const video = (detail: AuditEntry['detail'], known: Names = names) => describeDetail(entry('export.video', { width: 1280, height: 720, ...detail }), known).details;

describe('what the audit log says about a picture or a video', () => {
  it('names what is on it, the step by its number and the size', () => {
    expect(describeAction('export.screenshot')).toBe('Picture exported');
    expect(picture({ content: '3d', plan_id: PLAN, stage_id: STEP, step: 3 })).toBe('3D view, step 3 of Plan 1, 1920 × 1080 pixels');
    expect(picture({ content: 'panes', plan_id: PLAN, stage_id: STEP, step: 1 })).toBe('all panes, step 1 of Plan 1, 1920 × 1080 pixels');
    expect(video({ content: 'turn', plan_id: PLAN, stage_id: STEP, step: 2 })).toBe('turn, step 2 of Plan 1, 1280 × 720 pixels');
    expect(video({ content: 'plan', plan_id: PLAN, steps: 6 })).toBe('whole plan, 6 steps of Plan 1, 1280 × 720 pixels');
  });

  it('says with what a step was compared', () => {
    const compared = (detail: AuditEntry['detail']) => picture({ content: 'panes', plan_id: PLAN, stage_id: STEP, step: 3, compared_stage_id: STEP, ...detail });
    expect(compared({ compared_plan_id: PLAN, compared_step: 2 })).toBe('all panes, step 3 of Plan 1, compared with step 2, 1920 × 1080 pixels');
    expect(compared({ compared_step: 2 })).toBe('all panes, step 3 of Plan 1, compared with step 2, 1920 × 1080 pixels');
    expect(compared({ compared_plan_id: OTHER, compared_step: 2 })).toBe('all panes, step 3 of Plan 1, compared with step 2 of Endoscopic approach, 1920 × 1080 pixels');
    expect(compared({ compared_plan_id: OTHER })).toBe('all panes, step 3 of Plan 1, compared with Endoscopic approach, 1920 × 1080 pixels');
  });

  it('never shows the identifier of a step, which stands nowhere else', () => {
    const details = [
      picture({ content: '3d', plan_id: PLAN, stage_id: STEP }), // recorded before the number of the step was
      picture({ content: '3d', stage_id: STEP }), // of a plan that was never saved
      picture({ content: 'panes', plan_id: PLAN, stage_id: STEP, step: 3, compared_plan_id: OTHER, compared_stage_id: STEP, compared_step: 1 }),
      video({ content: 'turn', stage_id: STEP }),
    ];
    for (const text of details) {
      expect(text).not.toContain(STEP.slice(0, 8));
      expect(text).not.toMatch(/stage/i);
    }
    expect(details.slice(0, 2)).toEqual(['3D view, from Plan 1, 1920 × 1080 pixels', '3D view, 1920 × 1080 pixels']);
  });

  it('tells a plan that has no name in the list from one that has', () => {
    // The log of an institution shows no names from its cases
    expect(picture({ content: 'panes', plan_id: PLAN, stage_id: STEP, step: 3, compared_plan_id: OTHER, compared_step: 2 }, new Map())).toBe('all panes, step 3 of plan 3f9a1c2b, compared with step 2 of plan 8c1d0e9f, 1920 × 1080 pixels');
    expect(video({ content: 'plan', plan_id: PLAN, steps: 1 }, new Map())).toBe('whole plan, 1 step of plan 3f9a1c2b, 1280 × 720 pixels');
    expect(picture({ content: '3d', plan_id: PLAN, stage_id: STEP }, new Map())).toBe('3D view, from plan 3f9a1c2b, 1920 × 1080 pixels');
  });

  it('shows what it does not know as it was recorded', () => {
    expect(describeDetail(entry('export.screenshot', { content: 'hologram', step: 'x', width: 800 })).details).toBe('Content: hologram, Step: x, Width: 800');
    expect(describeDetail(entry('export.series', { format: 'nifti' })).details).toBe('NIfTI');
  });
});

describe('details that belong to another entry', () => {
  it('are read as before', () => {
    const { details } = describeDetail(entry('plan.branched', { from_plan: PLAN, from_stage: STEP }), names);
    expect(details).toBe('from Plan 1');
    expect(describeDetail(entry('institution.settings_changed', { idle_minutes: 30 })).details).toBe('Idle minutes: 30');
    expect(describeAction('share.refused')).toBe('Sharing refused');
    const made = { limitations: ['Only the bright part.'], edited_fraction: 0.2 };
    expect(describeDetail(entry('segmentation.deleted', { structure: 'tumor', versions: 2, method: 'estimated', made })).details).not.toMatch(/made|bright|object/i);
    expect(describeDetail(entry('share.refused', { reason: 'no_such_user' })).details).toBe('Reason: no such user');
  });
});

describe('people whom the audit log mentions', () => {
  const [FORMER, NOW] = ['36bd88db7d5e4f60a1b2c3d4e5f60718', '498f2ba5a2b34c5d8e7f60718293a4b5'];

  it('have their names also when they no longer own the case or have access to it', () => {
    const moved = { ...entry('case.transferred', { from_user_id: FORMER, to_user_id: NOW }), people: { [FORMER]: 'Quinn Adler', [NOW]: 'Petra Lang' } };
    expect(describeDetail(moved, new Map([[NOW, 'Petra Lang']])).details).toBe('from Quinn Adler, to Petra Lang');
    const shared = { ...entry('share.created', { user_id: FORMER, permission: 'view' }), people: { [FORMER]: 'Quinn Adler' } };
    expect(describeDetail(shared).details).toBe('Quinn Adler, can view');
  });

  it('are shown by a part of their identifier when nobody knows them', () => {
    expect(describeDetail(entry('case.transferred', { from_user_id: FORMER, to_user_id: NOW })).details).toBe('from 36bd88db, to 498f2ba5');
  });
});
