'use client';
/** Dialogs of the workstation: export, help, notes, and what to do when two people changed one plan. */
import { useEffect, useState } from 'react';
import { Button, Dialog, Kbd, Segmented, TextArea, TextField, toast } from '@/components/ui';
import type { Vec3 } from '@/lib/api/types';
import { useCase } from '../state/case';
import { changeStage, usePlan } from '../state/plan';
import { newId, now } from '../state/plan-data';
import { freeName } from '../state/plans';
import { reloadPlan, saveAsBranch } from '../state/sync';
import { useUi } from '../state/ui';
import { useView, type Mode } from '../state/view';
import { SHORTCUTS } from '../shortcuts';
import { noteRequest } from '../tools/basic';
import { GROUP_ORDER, TOOLS, type ToolInfo } from '../tools/catalog';
import { MEASURE_COLOR } from '../views/marks';
import { ExportDialog } from './export-dialog';

export function Dialogs() {
  const dialog = useUi((s) => s.dialog);
  const close = () => useUi.setState({ dialog: null });
  return (
    <>
      {dialog === 'export' && <ExportDialog onClose={close} />}
      {dialog === 'help' && <HelpDialog onClose={close} />}
      {dialog === 'conflict' && <ConflictDialog onClose={close} />}
      <NoteDialog />
    </>
  );
}

// ------------------------------------------------------------------- help

const MODE_LABELS: { value: Mode | 'keys'; label: string }[] = [
  { value: 'review', label: 'Review' }, { value: 'segment', label: 'Segment' }, { value: 'edit', label: 'Edit model' }, { value: 'surgery', label: 'Surgery' }, { value: 'keys', label: 'All shortcuts' },
];
const MOUSE: [string, string][] = [
  ['Drag', 'Turn the model, or use the tool'],
  ['Right drag', 'With a tool: turn the model. On slices: contrast and brightness'],
  ['Shift + right drag, or middle button', 'Move the view'],
  ['Wheel', 'Zoom in 3D, scroll through slices'],
  ['Ctrl + wheel', 'Zoom a slice'],
  ['Alt + wheel', 'Size of the brush or burr'],
  ['Click on the model', 'Place the crosshair in all panes'],
];

function HelpDialog({ onClose }: { onClose: () => void }) {
  const mode = useView((s) => s.mode);
  const spinal = useCase((s) => s.case?.region?.startsWith('spine') ?? false);
  const [page, setPage] = useState<Mode | 'keys'>(mode);
  const tools = TOOLS.filter((t) => page !== 'keys' && t.modes.includes(page) && (!t.region || (t.region === 'spinal') === spinal));
  const groups = [...new Set(SHORTCUTS.map((s) => s.group))];
  return (
    <Dialog open size="lg" title="Help" onOpenChange={(open) => !open && onClose()} footer={<><Button onClick={() => window.open('/help/workstation', '_blank', 'noopener')}>Open the user guide</Button><Button variant="primary" onClick={onClose}>Close</Button></>}>
      <Segmented ariaLabel="Topic" size="sm" value={page} onChange={setPage} options={MODE_LABELS} />
      <div className="mt-4 min-h-80 text-[13px]">
        {page !== 'keys' ? (
          <>
            <ul className="flex flex-col gap-2.5">
              {GROUP_ORDER.flatMap((group) => tools.filter((t) => t.group === group)).map((t) => <ToolRow key={t.id} tool={t} />)}
            </ul>
            <h3 className="mb-1.5 mt-5 font-semibold">Mouse</h3>
            <dl className="grid grid-cols-[14rem_1fr] gap-x-4 gap-y-1 max-sm:grid-cols-1">
              {MOUSE.map(([action, effect]) => <div key={action} className="contents"><dt className="font-medium">{action}</dt><dd className="text-dim">{effect}</dd></div>)}
            </dl>
          </>
        ) : (
          <div className="columns-2 gap-8 max-sm:columns-1">
            {groups.map((group) => (
              <section key={group} className="mb-4 break-inside-avoid">
                <h3 className="mb-1 font-semibold">{group}</h3>
                {SHORTCUTS.filter((s) => s.group === group).map((s) => <p key={s.keys} className="flex items-baseline justify-between gap-3 py-0.5"><span className="text-dim">{s.label}</span><Kbd>{s.keys}</Kbd></p>)}
              </section>
            ))}
          </div>
        )}
      </div>
    </Dialog>
  );
}
const ToolRow = ({ tool }: { tool: ToolInfo }) => (
  <li className="grid grid-cols-[1rem_9rem_1fr_auto] items-start gap-3">
    <tool.icon size={15} className="mt-0.5 text-dim" aria-hidden />
    <span className="font-medium">{tool.label}</span>
    <span className="text-dim">{tool.description}</span>
    {tool.shortcut ? <Kbd>{tool.shortcut}</Kbd> : <span />}
  </li>
);

// --------------------------------------------------------------- conflict

function ConflictDialog({ onClose }: { onClose: () => void }) {
  const name = usePlan((s) => s.meta.name);
  const [own, setOwn] = useState(() => freeName(`${name}, my version`));
  const [busy, setBusy] = useState<'keep' | 'reload' | null>(null);
  const act = async (which: 'keep' | 'reload', task: () => Promise<void>, done: string) => {
    setBusy(which);
    try {
      await task();
      onClose();
      toast.success(done);
    } catch (error) {
      toast.error('That did not work. Your changes are still here', error);
    } finally {
      setBusy(null);
    }
  };
  return (
    <Dialog
      open
      size="md"
      title="Somebody else changed this plan"
      description="It was saved from another window or by another person after you opened it. Neither version is lost: choose how to go on."
      onOpenChange={(open) => !open && !busy && onClose()}
      footer={
        <>
          <Button loading={busy === 'reload'} disabled={!!busy} onClick={() => void act('reload', reloadPlan, 'The stored version is open')}>Discard mine, open theirs</Button>
          <Button variant="primary" loading={busy === 'keep'} disabled={!!busy || !own.trim()} onClick={() => void act('keep', () => saveAsBranch(own.trim()), `Saved as “${own.trim()}”`)}>Keep mine as a new plan</Button>
        </>
      }
    >
      <TextField label="Name of the new plan" value={own} maxLength={200} onChange={(e) => setOwn(e.target.value)} />
      <p className="mt-2 text-[13px] text-dim">Both plans can then be compared in the Plans tab below the views.</p>
    </Dialog>
  );
}

// ------------------------------------------------------------------- note

function NoteDialog() {
  const [request, setRequest] = useState<{ point: Vec3; meshId: string | null } | null>(null);
  const [text, setText] = useState('');
  const phi = useCase((s) => s.case?.contains_phi ?? false);
  useEffect(() => {
    noteRequest.ask = (point, meshId) => {
      setText('');
      setRequest({ point, meshId });
    };
    return () => {
      noteRequest.ask = () => undefined;
    };
  }, []);
  const add = () => {
    if (!request || !text.trim()) return;
    changeStage('Add note', (s) => ({ ...s, annotations: [...s.annotations, { id: newId(), text: text.trim(), point: request.point, mesh_id: request.meshId, color: MEASURE_COLOR, created_at: now() }] }));
    setRequest(null);
  };
  return (
    <Dialog open={request !== null} size="sm" title="Note" onOpenChange={(open) => !open && setRequest(null)} footer={<><Button onClick={() => setRequest(null)}>Cancel</Button><Button variant="primary" disabled={!text.trim()} onClick={add}>Add note</Button></>}>
      <TextArea aria-label="Text of the note" rows={3} maxLength={1000} value={text} onChange={(e) => setText(e.target.value)} hint={phi ? undefined : 'Do not write anything that identifies the patient.'} onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); add(); } }} />
    </Dialog>
  );
}
