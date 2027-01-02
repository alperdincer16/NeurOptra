'use client';
/** Dialogs of the workstation: export, help, notes, and what to do when two people changed the same thing. */
import { useEffect, useState } from 'react';
import { Button, Dialog, Kbd, Segmented, TextArea, TextField, toast } from '@/components/ui';
import type { Vec3 } from '@/lib/api/types';
import { formatRelative } from '@/lib/format';
import { isReserved, OWNER_ONLY, useCase } from '../state/case';
import { changeStage, freeName, usePlan } from '../state/plan';
import { newId, now } from '../state/plan-data';
import { leaveDeleted } from '../state/plans';
import { chooseCorrection, hasUnsaved, reloadPlan, saveAsBranch } from '../state/sync';
import { useUi } from '../state/ui';
import { useView, type Mode } from '../state/view';
import { SHORTCUTS } from '../shortcuts';
import { noteRequest } from '../tools/basic';
import { GROUP_ORDER, useTools, type ToolInfo } from '../tools/catalog';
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
  const [page, setPage] = useState<Mode | 'keys'>(mode);
  const tools = useTools(page === 'keys' ? mode : page);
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

/** What to do when somebody else changed or deleted the open plan, or changed a structure that was corrected here. */
function ConflictDialog({ onClose }: { onClose: () => void }) {
  const conflict = usePlan((s) => s.conflict);
  // The conflict is over before what was chosen is stored. Until then it is the same question, and not a new one that could be answered again.
  const [asked, setAsked] = useState(conflict);
  if (conflict && conflict !== asked) setAsked(conflict);
  return asked?.kind === 'correction' ? <CorrectionConflict key={asked.meshId} meshId={asked.meshId} onClose={onClose} /> : <PlanConflict key={asked?.kind} deleted={asked?.kind === 'deleted'} onClose={onClose} />;
}
/** Runs what was chosen. One question can follow another: the dialog stays open for it. */
function useChoice<Which extends string>(failed: string, onClose: () => void) {
  const [busy, setBusy] = useState<Which | null>(null);
  const choose = async (which: Which, task: () => Promise<unknown>, done: string) => {
    setBusy(which);
    try {
      await task();
      if (usePlan.getState().status === 'conflict') return;
      onClose();
      // Whatever could not be stored is said at the save button.
      if (!hasUnsaved()) toast.success(done);
    } catch (error) {
      toast.error(failed, error);
    } finally {
      setBusy(null);
    }
  };
  return { busy, choose };
}

function PlanConflict({ deleted, onClose }: { deleted: boolean; onClose: () => void }) {
  const name = usePlan((s) => s.meta.name);
  // A plan that was deleted leaves its name free.
  const [own, setOwn] = useState(() => (deleted && !useCase.getState().plans.some((p) => p.name === name) ? name : freeName(name, ', my version')));
  const { busy, choose } = useChoice<'keep' | 'drop'>('That did not work. Your changes are still here', onClose);
  const drop = () => (deleted ? choose('drop', leaveDeleted, 'Your changes were discarded') : choose('drop', reloadPlan, 'The stored version is open'));
  return (
    <Dialog
      open
      size="md"
      title={deleted ? 'This plan was deleted' : 'This plan was changed elsewhere'}
      description={deleted ? 'It was deleted from another window or by another person while you had it open. Your version is still here: keep it as a new plan, or discard it.' : 'It was saved from another window or by another person after you opened it. Neither version is lost: choose how to go on.'}
      onOpenChange={(open) => !open && !busy && onClose()}
      footer={
        <>
          <Button loading={busy === 'drop'} disabled={!!busy} onClick={() => void drop()}>{deleted ? 'Discard mine' : 'Discard mine, open theirs'}</Button>
          <Button variant="primary" loading={busy === 'keep'} disabled={!!busy || !own.trim()} onClick={() => void choose('keep', () => saveAsBranch(own.trim()), `Saved as “${own.trim()}”`)}>Keep mine as a new plan</Button>
        </>
      }
    >
      <TextField label="Name of the new plan" value={own} maxLength={200} onChange={(e) => setOwn(e.target.value)} />
      {!deleted && <p className="mt-2 text-[13px] text-dim">Both plans can then be compared in the Plans tab below the views.</p>}
    </Dialog>
  );
}

function CorrectionConflict({ meshId, onClose }: { meshId: string; onClose: () => void }) {
  const mesh = useCase((s) => s.meshes.find((m) => m.id === meshId));
  const { busy, choose } = useChoice<'mine' | 'theirs'>('That did not work. Your correction is still here', onClose);
  if (!mesh) return null;
  const { number, label, created_by: by, created_at: at } = mesh.current_version;
  const reserved = isReserved(mesh);
  return (
    <Dialog
      open
      size="md"
      title={reserved ? `Your correction of “${mesh.name}” cannot be stored in the case` : `“${mesh.name}” was also changed elsewhere`}
      description={reserved ? `${OWNER_ONLY} That was decided after you had opened the case. Everything else in your plan is stored as soon as you have chosen.` : 'You corrected this structure here, and the case has got another surface of it in the meantime. All plans of the case share one reconstruction: choose which of the two it is.'}
      onOpenChange={(open) => !open && !busy && onClose()}
      footer={
        <>
          <Button loading={busy === 'theirs'} disabled={!!busy} onClick={() => void choose('theirs', () => chooseCorrection(false), `The plan shows the ${reserved ? 'surface of the case for' : 'other version of'} “${mesh.name}”`)}>{reserved ? 'Discard my correction' : 'Discard mine, use the other'}</Button>
          <Button variant="primary" loading={busy === 'mine'} disabled={!!busy} onClick={() => void choose('mine', () => chooseCorrection(reserved ? 'here' : true), reserved ? `“${mesh.name}” has your shape in this plan only` : `Your correction of “${mesh.name}” is stored`)}>{reserved ? 'Keep it in this plan only' : 'Replace it with mine'}</Button>
        </>
      }
    >
      <p className="text-[13px]">The case has version {number} now{label && `, “${label}”`}{by && ` by ${by.full_name}`}, stored {formatRelative(at)}.</p>
      <p className="mt-2 text-[13px] text-dim">{reserved ? 'In this plan, your shape does not count as the reconstruction. Other plans do not get it.' : 'When you replace it, it stays in the list of versions of the structure.'}</p>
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
