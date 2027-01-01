'use client';
/** What was done since the plan was opened, and the versions of the plan on the server. */
import clsx from 'clsx';
import { useShallow } from 'zustand/react/shallow';
import { Button, Spinner } from '@/components/ui';
import { api } from '@/lib/api/client';
import type { PlanVersion } from '@/lib/api/types';
import { formatDateTime, plural } from '@/lib/format';
import { useResource } from '@/lib/resource';
import { useCase } from '../state/case';
import { redo, undo, usePlan } from '../state/plan';
import { restoreRevision } from '../state/plans';
import { useView } from '../state/view';

const time = (iso: string) => new Date(iso).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });

export function History() {
  return (
    <div className="grid h-full grid-cols-2 divide-x divide-line">
      <Session />
      <Versions />
    </div>
  );
}

/** Choosing a line goes to the state right after it, in either direction. */
function Session() {
  const { past, future } = usePlan(useShallow((s) => ({ past: s.past, future: s.future })));
  const masks = useView((s) => s.mode === 'segment');
  const states = [{ id: 'start', label: 'Plan as opened', at: null as string | null }, ...past, ...future];
  const go = (index: number) => {
    for (let i = past.length; i > index; i--) undo();
    for (let i = past.length; i < index; i++) redo();
  };
  return (
    <section className="flex min-h-0 flex-col" aria-label="Changes since the plan was opened">
      <h2 className="px-3 pb-1 pt-2 text-[13px] font-medium">Since you opened the plan</h2>
      <ol className="scroll-slim min-h-0 flex-1 overflow-y-auto px-1.5 pb-2">
        {states.map((state, i) => ({ state, i })).reverse().map(({ state, i }) => (
          <li key={state.id}>
            <button
              type="button"
              onClick={() => go(i)}
              aria-current={i === past.length ? 'true' : undefined}
              title={i === past.length ? 'Current state' : i < past.length ? 'Go back to this state' : 'Redo up to here'}
              className={clsx('flex h-7 w-full items-center gap-3 rounded-md px-2 text-left text-[13px]', i === past.length ? 'bg-accent-soft font-medium' : 'hover:bg-raised', i > past.length && 'text-faint')}
            >
              <span className="num w-10 shrink-0 text-xs text-dim">{state.at ? time(state.at) : ''}</span>
              <span className="truncate">{state.label || 'Change'}</span>
            </button>
          </li>
        ))}
      </ol>
      {masks && <p className="border-t border-line px-3 py-1.5 text-xs text-dim">Changes of masks have their own undo history while you segment.</p>}
    </section>
  );
}

function Versions() {
  const { id, revision } = usePlan(useShallow((s) => ({ id: s.meta.id, revision: s.meta.revision })));
  const readOnly = useCase((s) => s.readOnly);
  // The key changes with every save, so the list is never behind.
  const versions = useResource<PlanVersion[]>(id ? { key: `/plans/${id}/versions@${revision}`, load: () => api.plans.versions(id) } : null);
  return (
    <section className="flex min-h-0 flex-col" aria-label="Saved versions of the plan">
      <h2 className="flex items-center gap-2 px-3 pb-1 pt-2 text-[13px] font-medium">Saved versions {versions.loading && <Spinner size={12} label="Loading" />}</h2>
      {!id && <p className="px-3 text-[13px] text-dim">The plan is saved for the first time when you change something.</p>}
      {versions.error && <p className="px-3 text-[13px] text-danger">The versions could not be loaded. {versions.error.message}</p>}
      <ol className="scroll-slim min-h-0 flex-1 overflow-y-auto px-1.5 pb-2">
        {/* One without steps only made room for the surfaces of the plan. Restoring it would empty the plan. */}
        {versions.data?.filter((v) => v.stage_count || v.revision === revision).sort((a, b) => b.revision - a.revision).map((v) => (
          <li key={v.revision} className={clsx('group/version flex h-7 items-center gap-3 rounded-md px-2 text-[13px]', v.revision === revision ? 'bg-accent-soft' : 'hover:bg-raised')}>
            <span className="num w-8 shrink-0 text-xs text-dim">{v.revision}</span>
            <span className="min-w-0 flex-1 truncate">{formatDateTime(v.created_at)}{v.created_by ? `, ${v.created_by.full_name}` : ''}</span>
            <span className="shrink-0 text-xs text-dim">{plural(v.stage_count, 'step')}</span>
            {v.revision === revision ? <span className="shrink-0 text-xs text-accent">Current</span> : !readOnly && (
              <Button size="sm" variant="ghost" className="h-6 opacity-0 focus-visible:opacity-100 group-hover/version:opacity-100 pointer-coarse:opacity-100" onClick={() => void restoreRevision(v.revision)}>Restore</Button>
            )}
          </li>
        ))}
      </ol>
    </section>
  );
}
