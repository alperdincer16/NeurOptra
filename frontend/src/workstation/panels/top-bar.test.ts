import { createElement, type ReactElement } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Tooltip } from '@/components/ui';
import type { Case } from '@/lib/api/types';
import { useCase } from '../state/case';
import { useMaskEdit } from '../state/masks';
import { resetPlan, usePlan } from '../state/plan';
import { useUi } from '../state/ui';
import { resetView, setView, view } from '../state/view';
import { markupOf, wordsOf } from './panel.fixtures';
import { saveAll, SaveNote, ToolBar, TopBar } from './top-bar';

const { screen, made } = vi.hoisted(() => ({ screen: { small: false }, made: [] as unknown[] }));
// The elements are kept as they are made, to read their tooltips.
vi.mock('react/jsx-dev-runtime', async (original) => {
  const real = await original<{ jsxDEV: (...given: unknown[]) => unknown }>();
  return { ...real, jsxDEV: (...given: unknown[]) => {
    const element = real.jsxDEV(...given);
    made.push(element);
    return element;
  } };
});
vi.mock('../state/ui', async (original) => ({ ...(await original<typeof import('../state/ui')>()), useSmallWindow: () => screen.small }));
vi.mock('next/navigation', () => ({ useRouter: () => ({}) }));
vi.mock('next/link', () => ({ default: () => null }));

beforeEach(() => {
  screen.small = false;
  resetView();
  resetPlan();
  useMaskEdit.setState({ unsaved: {}, conflicts: {}, error: null });
  useCase.setState({ readOnly: false, ended: null, segmentations: [], case: { id: 'case', name: 'Right frontal meningioma', case_identifier: 'STUDY-1', region: 'cranial', contains_phi: true } as Case });
  useUi.setState({ panesOnly: false, panels: { left: true, right: false, bottom: true } });
});

describe('the line at the bottom', () => {
  const said = (): string => wordsOf(markupOf(createElement(SaveNote)));

  it('says that work is not stored while the bars are away, in the words and the color of the bar', () => {
    usePlan.setState({ status: 'failed', saveError: 'The server cannot be reached.', retrying: true });
    expect(said()).toBe('');
    useUi.setState({ panesOnly: true });
    expect(said()).toBe('Not saved');
    expect(markupOf(createElement(SaveNote))).toContain('text-danger');
    usePlan.setState({ status: 'conflict' });
    expect(said()).toBe('Conflict');
    // What is stored in a few seconds is no news.
    for (const status of ['dirty', 'saving', 'saved'] as const) {
      usePlan.setState({ status });
      expect(said()).toBe('');
    }
  });
});

it('Ctrl+S leads to a refused mask also while the bars are away', async () => {
  useMaskEdit.setState({ unsaved: { s1: true }, conflicts: { s1: {} } as never });
  setView({ mode: 'review' });
  useUi.setState({ panesOnly: true });
  await saveAll();
  expect(view()).toMatchObject({ mode: 'segment', selectedSegmentation: 's1' });
  expect(useUi.getState()).toMatchObject({ panesOnly: false, panels: { right: true } });
});

describe('the tool bar in a small window', () => {
  const said = (): string => wordsOf(markupOf(createElement(ToolBar)));

  it('has the way to the settings of the tool while their panel is closed', () => {
    setView({ mode: 'surgery', tool: 'incision' });
    expect(said()).not.toContain('settings');
    screen.small = true;
    expect(said()).toMatch(/ Skin incision: settings$/);
    useUi.setState({ panels: { left: false, right: true, bottom: false } });
    expect(said()).not.toContain('settings');
  });

  it('is only that of a tool that has settings', () => {
    screen.small = true;
    setView({ mode: 'review', tool: 'distance' });
    expect(said()).not.toContain('settings');
  });
});

it('the bar names the case, its identifier and that it has identifying data, each in a place of its own', () => {
  const markup = markupOf(createElement(TopBar));
  expect(wordsOf(markup)).toMatch(/^Right frontal meningioma STUDY-1 Identifying data Review /);
  // The block of the names gets narrow; the mark does not.
  expect(markup).toMatch(/<\/div><span tabindex="0" class="[^"]*shrink-0[^"]*"[^>]*><svg[^>]*aria-hidden/);
});

it('the way back does not promise that everything is saved', () => {
  made.length = 0;
  markupOf(createElement(TopBar));
  const tip = (made as ReactElement<Record<string, unknown>>[]).find(({ type, props }) => type === Tooltip && props.title === 'Back to the case');
  expect(tip!.props.description).toBe('Your changes are saved first. If something cannot be saved, you are asked.');
});
