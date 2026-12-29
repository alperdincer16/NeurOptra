import { createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Case } from '@/lib/api/types';
import { caseOf, textOf } from '../page.fixtures';
import { CaseGrid, CaseTable } from './case-list';

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }), usePathname: () => '/cases' }));
vi.mock('./case-actions', () => ({ useCaseActions: () => ({ items: [], dialogs: null }) }));

const item = (more: Partial<Case> = {}) => caseOf({ created_at: '2026-01-05T08:00:00Z', updated_at: '2026-03-01T11:54:00Z', ...more });
const card = (more?: Partial<Case>, sort = 'updated') => textOf(createElement(CaseGrid, { items: [item(more)], sort }));

beforeEach(() => void vi.useFakeTimers({ now: new Date('2026-03-01T12:00:00Z') }));
afterEach(() => void vi.useRealTimers());

describe('a case in the list', () => {
  it('shows when it was created and when it was changed, however the list is sorted', () => {
    for (const sort of ['updated', 'created', 'name']) expect(card({}, sort)).toMatch(/Created .*2026 Updated 6 min/);
    // In a narrow window the first of the two stands below the second one, so that the name of the case keeps its room.
    expect(textOf(createElement(CaseTable, { items: [item()] }))).toMatch(/Created Updated.*2026 6 min ago Created .*2026/);
  });

  it('shows when it was last opened if the list is sorted by that', () => {
    const last_opened_at = '2026-03-01T10:00:00Z';
    expect(card({ last_opened_at }, 'opened')).toContain('Opened 2 h');
    expect(card({ last_opened_at })).not.toContain('Opened');
  });

  it('is marked everywhere if it contains identifying data', () => {
    expect(card({ contains_phi: true })).toContain('Identifying data');
    expect(textOf(createElement(CaseTable, { items: [item({ contains_phi: true })] }))).toContain('Identifying data');
    expect(card()).not.toContain('Identifying data');
  });
});
