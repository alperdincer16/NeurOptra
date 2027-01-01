'use client';
/** The steps of the plan in order, each a complete state of the anatomy, and what can be done with them. */
import clsx from 'clsx';
import { Camera, MoreHorizontal, NotebookPen, Plus, RefreshCw, TriangleAlert } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { Button, ContextMenu, Menu, Popover, SelectField, TextArea, toast, Tooltip, type MenuItem } from '@/components/ui';
import type { PlanData, PlanStage, StageKind } from '@/lib/api/types';
import { plural } from '@/lib/format';
import { EditableName } from '../panels/anatomy';
import { useCase } from '../state/case';
import { updateFollowing, useBusy } from '../state/operations';
import { changeData, changeStage, planData, usePlan, useStage } from '../state/plan';
import { CRANIAL_SEQUENCE, duplicateStage, insertStage, isOutdated, moveStage, removeStage, SPINAL_SEQUENCE, STAGE_KINDS, stageIndex } from '../state/plan-data';
import { branchFrom } from '../state/plans';
import { useUi } from '../state/ui';
import { useView } from '../state/view';
import { activeCamera, openingCamera, player } from './player';
import { Thumbnail } from './thumbnail';

export function Steps() {
  const data = usePlan((s) => s.document.data);
  const readOnly = useCase((s) => s.readOnly);
  const [drag, setDrag] = useState<{ id: string; to: number } | null>(null);
  const opening = openingCamera(data.stages);
  const stale = data.stages.some((s) => isOutdated(data, s));
  const drop = () => {
    if (drag) changeData('Move step', (d) => moveStage(d, drag.id, drag.to));
    setDrag(null);
  };
  const list = useRef<HTMLOListElement>(null);
  useEffect(() => {
    // The current step is always in view, also after it was added or chosen by key.
    const box = list.current;
    const card = box?.querySelector<HTMLElement>('[data-active]');
    if (!box || !card) return;
    const [from, to] = [card.offsetLeft - 10, card.offsetLeft + card.offsetWidth + 10];
    if (from < box.scrollLeft) box.scrollLeft = from;
    else if (to > box.scrollLeft + box.clientWidth) box.scrollLeft = to - box.clientWidth;
  }, [data.active_stage_id, data.stages.length]);
  return (
    <div className="@container flex h-full">
      <ol ref={list} className="scroll-slim relative flex min-w-0 flex-1 items-start gap-2 overflow-x-auto p-2.5" aria-label="Steps of the plan" onDragOver={(e) => drag && e.preventDefault()} onDrop={drop}>
        {data.stages.map((stage, index) => (
          <StepCard
            key={stage.id}
            stage={stage}
            index={index}
            data={data}
            readOnly={readOnly}
            camera={stage.camera ?? opening}
            marker={drag && drag.to === index && drag.id !== stage.id ? (stageIndex(data, drag.id) < index ? 'after' : 'before') : null}
            onDragStart={() => setDrag({ id: stage.id, to: index })}
            onDragOver={() => drag && index > 0 && drag.to !== index && setDrag({ ...drag, to: index })}
            onDragEnd={() => setDrag(null)}
          />
        ))}
        {!readOnly && <li className="shrink-0"><AddStep /></li>}
      </ol>
      <div className="hidden w-64 shrink-0 border-l border-line @3xl:block"><StepDetails key={data.active_stage_id} data={data} readOnly={readOnly} /></div>
      <div className="shrink-0 border-l border-line p-2 @3xl:hidden">
        <Popover
          side="top"
          align="end"
          className="h-44 w-72 p-0!"
          trigger={<Button size="sm" variant="ghost" aria-label={stale ? 'Notes and view of this step. Some steps are out of date.' : 'Notes and view of this step'} icon={stale ? <TriangleAlert size={14} className="text-warn" /> : <NotebookPen size={14} />}>Details</Button>}
        >
          <StepDetails key={data.active_stage_id} data={data} readOnly={readOnly} />
        </Popover>
      </div>
    </div>
  );
}

interface CardProps {
  stage: PlanStage;
  index: number;
  data: PlanData;
  readOnly: boolean;
  camera: PlanStage['camera'];
  marker: 'before' | 'after' | null;
  onDragStart: () => void;
  onDragOver: () => void;
  onDragEnd: () => void;
}
function StepCard({ stage, index, data, readOnly, camera, marker, onDragStart, onDragOver, onDragEnd }: CardProps) {
  const [editing, setEditing] = useState(false);
  const active = useStage().id === stage.id;
  const outdated = isOutdated(data, stage);
  const first = index === 0;
  const count = stage.operations.length;
  const items: MenuItem[] = [
    { label: 'Show', onSelect: () => player.show(stage.id) },
    { label: 'Compare side by side', disabled: active, onSelect: () => compareWithActive(stage.id) },
    ...(readOnly ? [] : [
      { kind: 'separator' } as const,
      { label: 'Rename', onSelect: () => setTimeout(() => setEditing(true)) },
      { label: 'Use current view', onSelect: () => keepView(stage.id) },
      { label: 'Duplicate', onSelect: () => changeData('Duplicate step', (d) => duplicateStage(d, stage.id)) },
      { label: 'Move earlier', disabled: index < 2, onSelect: () => changeData('Move step', (d) => moveStage(d, stage.id, index - 1)) },
      { label: 'Move later', disabled: first || index === data.stages.length - 1, onSelect: () => changeData('Move step', (d) => moveStage(d, stage.id, index + 1)) },
      { label: 'New alternative from here', onSelect: () => void branchFrom(stage.id) },
      { kind: 'separator' } as const,
      { label: 'Delete', danger: true, disabled: first, onSelect: () => changeData('Delete step', (d) => removeStage(d, stage.id)) },
    ]),
  ];
  return (
    <ContextMenu items={items}>
      <li
        data-active={active || undefined}
        draggable={!first && !readOnly && !editing}
        onDragStart={onDragStart}
        onDragOver={onDragOver}
        onDragEnd={onDragEnd}
        className={clsx(
          'group/row relative w-[148px] shrink-0 overflow-hidden rounded-lg border bg-raised',
          active ? 'border-accent shadow-[0_0_0_1px_var(--accent)]' : 'border-line hover:border-line-strong',
          marker === 'before' && 'shadow-[-5px_0_0_-2px_var(--accent)]',
          marker === 'after' && 'shadow-[5px_0_0_-2px_var(--accent)]',
        )}
      >
        <button type="button" onClick={() => player.show(stage.id)} aria-current={active ? 'step' : undefined} aria-label={[`Step ${index + 1}: ${stage.name}`, count && plural(count, 'operation')].filter(Boolean).join(', ')} title={stage.notes || undefined} className="relative block h-20 w-full">
          <Thumbnail stage={stage} camera={camera} />
          {count > 0 && <span className="num absolute bottom-1 right-1 rounded-sm bg-[#0a101bcc] px-1 text-[11px] text-[#c5d0e0]" title={plural(count, 'operation')}>{count}</span>}
        </button>
        {outdated && (
          <Tooltip title="Built on an earlier state" description="A step before this one was changed, moved or deleted, or a surface that this step was made from was replaced. Update this step to carry the change over.">
            <span className="absolute left-1 top-1 flex size-5 items-center justify-center rounded-sm bg-[#0a101bcc] text-[#e5ab4f]" tabIndex={0} aria-label="Built on an earlier state"><TriangleAlert size={13} /></span>
          </Tooltip>
        )}
        <div className="flex h-7 items-center gap-1.5 px-2 text-[13px]">
          <span className="num text-xs text-dim">{index + 1}</span>
          <EditableName value={stage.name} editing={editing} onEditing={(on) => !readOnly && setEditing(on)} onChange={(name) => changeStage('Rename step', (s) => ({ ...s, name }), { stageId: stage.id })} />
        </div>
        <div className="absolute right-1 top-1"><CardMenu label={`Actions for step ${index + 1}`} items={items} /></div>
      </li>
    </ContextMenu>
  );
}

/** Over the picture, so that the name has the whole width of the card. */
export const CardMenu = ({ label, items }: { label: string; items: MenuItem[] }) => (
  <Menu
    align="end"
    side="top"
    trigger={<button type="button" aria-label={label} className="flex size-6 items-center justify-center rounded-md bg-[#0a101bcc] text-[#c5d0e0] opacity-0 hover:text-white focus-visible:opacity-100 group-hover/row:opacity-100 data-[state=open]:opacity-100 pointer-coarse:opacity-100"><MoreHorizontal size={14} /></button>}
    items={items}
  />
);

const compareWithActive = (stageId: string) => useView.setState({ layout: 'stages', compareStage: { planId: null, stageId } });
function keepView(stageId: string): void {
  const camera = activeCamera();
  if (camera) changeStage('Use current view', (s) => ({ ...s, camera }), { stageId });
}

/** The next usual kind of step first; nothing is added without the user. */
function AddStep() {
  const stage = useStage();
  const spinal = useCase((s) => s.case?.region?.startsWith('spine') ?? false);
  const { autoSteps, setAutoSteps } = useUi();
  const sequence = spinal ? SPINAL_SEQUENCE : CRANIAL_SEQUENCE;
  const others = (Object.keys(STAGE_KINDS) as StageKind[]).filter((kind) => kind !== 'initial' && !sequence.includes(kind));
  const add = (kind: StageKind) => {
    const camera = activeCamera();
    changeData(`Add “${STAGE_KINDS[kind].label}”`, (d) => {
      const next = insertStage(d, stage.id, STAGE_KINDS[kind].label, kind);
      return { ...next, stages: next.stages.map((s) => (s.id === next.active_stage_id ? { ...s, camera: camera ?? s.camera } : s)) };
    });
  };
  const item = (kind: StageKind): MenuItem => ({ label: STAGE_KINDS[kind].label, onSelect: () => add(kind) });
  return (
    <Menu
      side="top"
      trigger={<button type="button" className="flex h-[108px] w-24 flex-col items-center justify-center gap-1.5 rounded-lg border border-dashed border-line-strong text-[13px] text-dim hover:border-accent hover:text-accent"><Plus size={16} />Add step</button>}
      items={[
        { kind: 'label', label: `After “${stage.name}”` },
        ...sequence.map(item),
        { kind: 'separator' },
        ...others.map(item),
        { kind: 'separator' },
        { label: 'New step for each kind of surgery', checked: autoSteps, onSelect: () => setAutoSteps(!autoSteps) },
      ]}
    />
  );
}

/** What belongs to the step besides its anatomy. */
function StepDetails({ data, readOnly }: { data: PlanData; readOnly: boolean }) {
  const stage = useStage();
  const camera = useView((s) => s.camera);
  const working = useBusy((s) => !!s.label);
  const index = stageIndex(data, stage.id);
  const stale = data.stages.filter((s) => isOutdated(data, s));
  // Later steps build on the first one that is out of date, so all of them are computed again.
  const due = stale.length ? data.stages.length - stageIndex(data, stale[0].id) : 0;
  const update = async () => {
    // From the first outdated step on: later ones build on it.
    const from = data.stages[stageIndex(planData(), stale[0].id) - 1];
    const result = from && (await updateFollowing(from.id));
    if (!result) return;
    if (result.updated.length) toast.success(`${plural(result.updated.length, 'step')} updated`, { description: result.updated.join(', ') });
    if (result.changed.length) toast.warn(`${result.changed.length === 1 ? 'One step was' : `${result.changed.length} steps were`} changed meanwhile`, { description: `${result.changed.join(', ')}: kept as you changed ${result.changed.length === 1 ? 'it' : 'them'}. Update again.` });
    if (result.kept.length) toast.warn(`${result.kept.length === 1 ? 'One step was' : `${result.kept.length} steps were`} not updated`, { description: `${result.kept.join(', ')}: made with free-hand tools that cannot be repeated on other anatomy. Redo the work there if the change matters.`, durationMs: 12_000 });
  };
  return (
    <div className="scroll-slim flex h-full flex-col gap-2 overflow-y-auto p-2.5">
      {stale.length > 0 && !readOnly && (
        <div className="flex items-center gap-2 rounded-md bg-warn-soft px-2 py-1.5 text-[13px]">
          <TriangleAlert size={14} className="shrink-0 text-warn" />
          <span className="flex-1" title="The first step that is out of date and every step after it">{due === 1 ? '1 step is' : `${due} steps are`} out of date</span>
          <Button size="sm" icon={<RefreshCw size={13} />} disabled={working} onClick={() => void update()}>Update</Button>
        </div>
      )}
      <div className="flex items-center gap-1.5">
        <SelectField
          small
          className="min-w-0 flex-1"
          ariaLabel="Kind of step"
          value={stage.kind}
          disabled={readOnly || index === 0}
          onChange={(kind) => changeStage('Change kind of step', (s) => ({ ...s, kind: kind as StageKind }))}
          options={(Object.keys(STAGE_KINDS) as StageKind[]).filter((kind) => (kind === 'initial') === (index === 0)).map((kind) => ({ value: kind, label: STAGE_KINDS[kind].label }))}
        />
        {!readOnly && (
          <Tooltip title="Use current view" description="The step opens from here, in playback and in reports.">
            <Button size="sm" icon={<Camera size={13} />} disabled={!camera || stage.camera === camera} onClick={() => keepView(stage.id)}>Set view</Button>
          </Tooltip>
        )}
      </div>
      <TextArea aria-label="Notes on this step" className="flex min-h-14 flex-1 flex-col [&_textarea]:h-full [&_textarea]:resize-none [&_textarea]:text-[13px]" value={stage.notes} disabled={readOnly} maxLength={5000} placeholder="Notes on this step, shown in reports" onChange={(e) => changeStage('Edit notes', (s) => ({ ...s, notes: e.target.value }), { merge: `notes:${stage.id}` })} />
    </div>
  );
}
