'use client';
/** All plans of the case in one table: what each opens, removes and leaves, and which one is preferred. */
import clsx from 'clsx';
import { Columns2, MoreHorizontal, Plus, Star, TriangleAlert } from 'lucide-react';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { Button, IconButton, Menu, Tooltip, type MenuItem } from '@/components/ui';
import type { Plan } from '@/lib/api/types';
import { formatRelative } from '@/lib/format';
import { EditableName } from '../panels/anatomy';
import { refreshPlans, useCase } from '../state/case';
import { isInexact, measureObject, OVERLAP_NOTICE, REPLACED_NOTICE, RESIZED_NOTICE, sizeOf, useMeasures } from '../state/measures';
import { usePlan, useStage } from '../state/plan';
import { branchFrom, deletePlan, describePlan, duplicatePlan, figureCell, FIGURES, goToPlan, newPlan, openFigures, storedFigures, tumorVersions, type Figures } from '../state/plans';
import { readTissue, tumorsLeft, useTissue } from '../state/tissue';
import { useView } from '../state/view';

export function Plans() {
  const plans = useCase((s) => s.plans);
  const readOnly = useCase((s) => s.readOnly);
  const meta = usePlan((s) => s.meta);
  const stage = useStage();
  const live = useLiveFigures();
  const tumors = useCase((s) => tumorVersions(s.meshes));
  // A plan that has never been stored is not in the list of the server yet.
  const rows: { plan: Plan | null; id: string }[] = [...plans.map((plan) => ({ plan, id: plan.id })), ...(meta.id ? [] : [{ plan: null, id: 'new' }])];
  const [figures, setFigures] = useState<Record<string, Figures | 'failed'>>({});
  // Others may have changed or deleted plans since the list was read.
  useEffect(() => {
    const look = () => void refreshPlans().catch(() => undefined);
    look();
    window.addEventListener('focus', look);
    return () => window.removeEventListener('focus', look);
  }, []);
  useEffect(() => {
    let open = true;
    for (const plan of plans) {
      if (plan.id === meta.id) continue;
      storedFigures(plan, tumors).then((f) => f, () => 'failed' as const).then((f) => open && setFigures((all) => ({ ...all, [plan.id]: f })));
    }
    return () => {
      open = false;
    };
  }, [plans, meta.id, tumors]);
  const valuesOf = (id: string) => (id === (meta.id ?? 'new') ? live : figures[id]);
  // Columns that no plan has anything for would only be noise. What is left of a tumor is not: where that is not known, the cell says why.
  const columns = FIGURES.filter((f) => rows.some(({ id }) => {
    const values = valuesOf(id);
    return values && values !== 'failed' && (values[f.key] !== undefined || ((f.key === 'extent' || f.key === 'residual') && figureCell(f.key, values)));
  }));

  return (
    <div className="scroll-slim h-full overflow-auto">
      <table className="w-full min-w-max text-[13px]">
        <thead className="sticky top-0 z-[1] bg-surface text-xs text-dim">
          <tr className="[&>th]:px-3 [&>th]:py-1.5 [&>th]:font-normal">
            <th scope="col" className="text-left">Plan</th>
            <th scope="col" className="text-right">Steps</th>
            {columns.map((c) => <th key={c.key} scope="col" className="text-right"><Tooltip title={c.label} description={c.description}><span tabIndex={0} className="underline decoration-line-strong decoration-dotted underline-offset-2">{c.label}</span></Tooltip></th>)}
            <th scope="col" className="text-left">Changed</th>
            <th scope="col"><span className="sr-only">Actions</span></th>
          </tr>
        </thead>
        <tbody>{rows.map(({ plan, id }) => <Row key={id} plan={plan} current={id === (meta.id ?? 'new')} readOnly={readOnly} figures={valuesOf(id)} columns={columns} />)}</tbody>
      </table>
      <div className="flex flex-wrap items-center gap-2 px-3 py-2">
        {!readOnly && <Button size="sm" icon={<Plus size={13} />} onClick={() => void newPlan()}>New plan</Button>}
        {!readOnly && (
          <Tooltip title="Alternative from here" description="A new plan with the same steps up to the active one. The two can then be compared side by side.">
            <Button size="sm" onClick={() => void branchFrom(stage.id)}>Alternative from “{stage.name}”</Button>
          </Tooltip>
        )}
        <span className="text-xs text-faint">Simulated results. They describe the geometry of a plan, not its expected outcome.</span>
      </div>
    </div>
  );
}

/** A value with the warning sign. What has to be said about it opens on the sign. */
const Marked = ({ title, notice, label, children }: { title: string | undefined; notice: string; label: string; children: ReactNode }) => (
  <Tooltip title={title} description={notice}><span tabIndex={0} className="inline-flex items-center gap-1 text-warn"><TriangleAlert size={12} role="img" aria-label={label} />{children}</span></Tooltip>
);

export function Row({ plan, current, readOnly, figures, columns }: { plan: Plan | null; current: boolean; readOnly: boolean; figures: Figures | 'failed' | undefined; columns: typeof FIGURES }) {
  const meta = usePlan((s) => s.meta);
  const steps = usePlan((s) => s.document.data.stages.length);
  const [editing, setEditing] = useState(false);
  const name = current ? meta.name : plan!.name;
  const preferred = current ? meta.preferred : plan!.is_preferred;
  const count = current ? steps : plan!.stage_count;
  const known = figures && figures !== 'failed' ? figures : null;
  const open = () => void goToPlan(plan!.id);
  const items: MenuItem[] = [
    ...(current ? [] : [{ label: 'Open', onSelect: open }]),
    ...(readOnly ? [] : [
      { label: 'Rename', onSelect: () => setTimeout(() => setEditing(true)) },
      ...(plan ? [{ label: 'Duplicate', onSelect: () => void duplicatePlan(plan) }, { kind: 'separator' } as const, { label: 'Delete', danger: true, onSelect: () => void deletePlan(plan) }] : []),
    ]),
  ];
  return (
    <tr className={clsx('border-t border-line [&>td]:h-9 [&>td]:px-3', current ? 'bg-accent-soft' : 'hover:bg-raised')}>
      <td>
        <div className="flex items-center gap-1.5">
          <IconButton size="sm" label={preferred ? 'Preferred plan' : 'Mark as preferred'} description="The plan the team intends to follow. Reports say so." active={preferred} disabled={readOnly} onClick={() => void describePlan(plan, { preferred: !preferred })}><Star size={14} className={clsx(preferred && 'fill-current')} /></IconButton>
          {editing ? <EditableName value={name} editing onEditing={setEditing} onChange={(next) => void describePlan(plan, { name: next })} /> : (
            <button type="button" className={clsx('max-w-64 truncate text-left', current ? 'font-medium' : 'hover:text-accent')} onClick={() => !current && open()} onDoubleClick={() => current && !readOnly && setEditing(true)} title={current ? 'Open now. Double-click to rename' : 'Open this plan'}>{name}</button>
          )}
          {current && <span className="text-xs text-accent">Open</span>}
        </div>
      </td>
      <td className="num text-right text-xs">{known?.outdated ? <Marked title="Out of date" notice={known.outdated} label={known.outdated}>{count}</Marked> : count}</td>
      {columns.map((c) => {
        const cell = known && figureCell(c.key, known);
        const replaced = cell?.notice === REPLACED_NOTICE;
        const doubt = cell?.notice === RESIZED_NOTICE ? 'Tumor resized by hand' : cell?.notice && cell.notice === known?.leftOut ? 'Model not counted' : cell?.text === '–' ? 'Not known' : 'Not exact';
        return (
          <td key={c.key} className="num text-right text-xs">
            {!cell ? <span className="text-faint">{known ? '–' : figures ? 'not loaded' : '…'}</span> : cell.notice ? (
              <Marked title={replaced ? known.replacedTumors?.join(', ') : doubt} notice={cell.notice} label={replaced ? 'Refers to an earlier tumor surface' : doubt}>{cell.text}</Marked>
            ) : cell.text}
          </td>
        );
      })}
      <td className="whitespace-nowrap text-xs text-dim">{plan ? `${formatRelative(plan.updated_at)}, ${plan.created_by.full_name}` : 'not saved yet'}</td>
      <td>
        <div className="flex justify-end gap-0.5">
          {!current && <IconButton size="sm" label="Compare in 3D" description="Shows this plan beside the open one, with one camera for both." onClick={() => useView.setState({ layout: 'stages', compareStage: { planId: plan!.id, stageId: '' } })}><Columns2 size={14} /></IconButton>}
          {items.length > 0 && <Menu align="end" side="top" trigger={<button type="button" aria-label={`Actions for ${name}`} className="flex size-6 items-center justify-center rounded-md text-dim hover:bg-raised hover:text-text"><MoreHorizontal size={14} /></button>} items={items} />}
        </div>
      </td>
    </tr>
  );
}

/** Figures of the open plan as it is now, saved or not. */
function useLiveFigures(): Figures {
  const document = usePlan((s) => s.document);
  const meshes = useCase((s) => s.meshes);
  const sizes = useMeasures((s) => s.sizes);
  const known = useTissue((s) => s.known);
  const { figures, unknown, unread } = useMemo(() => {
    void known; // what surfaces are made of comes from the server
    const missing: Parameters<typeof measureObject>[0][] = [];
    const result = openFigures(document, meshes, (object) => {
      const size = sizeOf(object, sizes);
      if (!size) missing.push(object);
      // Of a stored plan the server has no such volume to compare it with.
      return size?.volumeMm3 != null && !size.onlyHere ? size.volumeMm3 / 1000 : null;
    }, (object) => {
      const size = sizeOf(object, sizes);
      if (size?.volumeMm3 != null && size.overlapMm3 === undefined) missing.push(object);
      return size && isInexact(size) ? OVERLAP_NOTICE : null;
    });
    const { stages } = document.data;
    return { figures: result, unknown: missing, unread: tumorsLeft(document.data, stages[stages.length - 1], meshes).unread };
  }, [document, meshes, sizes, known]);
  useEffect(() => {
    for (const object of unknown) void measureObject(object);
    readTissue(unread);
  }, [unknown, unread]);
  return figures;
}
