'use client';
import { ArrowRight, Copy, FileSpreadsheet, FileText, GitBranch, History, MoreVertical, Pencil, Presentation, Route, Star, Trash2 } from 'lucide-react';
import Link from 'next/link';
import { useState, type CSSProperties } from 'react';
import { hasContent, workstationPath } from '@/components/cases/case-parts';
import { DialogActions } from '@/components/shell/dialog-actions';
import { Badge, Banner, Button, buttonClass, confirm, Dialog, EmptyState, IconButton, Menu, Spinner, TextArea, TextField, toast, type MenuItem } from '@/components/ui';
import { api, ApiError } from '@/lib/api/client';
import type { Plan, PlanVersion } from '@/lib/api/types';
import { formatDateTime, formatRelative, plural } from '@/lib/format';
import { queries } from '@/lib/queries';
import { refreshResources, setResource, useResource, type Query } from '@/lib/resource';
import { useDownload } from '@/lib/use-download';
import { useSubmit } from '@/lib/use-submit';
import { NameDialog } from './name-dialog';
import { Block, downloads, Loaded, type CaseTabProps } from './parts';
import { removePlan, Unknown } from './remove-plan';

interface Node { plan: Plan; depth: number }

/** Branches follow the plan they came from. A plan whose parent was deleted becomes a root. */
function toTree(plans: Plan[]): Node[] {
  const children = new Map<string | null, Plan[]>();
  const known = new Set(plans.map((plan) => plan.id));
  for (const plan of [...plans].sort((a, b) => a.created_at.localeCompare(b.created_at))) {
    const parent = plan.parent_plan_id && known.has(plan.parent_plan_id) ? plan.parent_plan_id : null;
    children.set(parent, [...(children.get(parent) ?? []), plan]);
  }
  const nodes: Node[] = [];
  const visit = (parent: string | null, depth: number) => {
    for (const plan of children.get(parent) ?? []) {
      nodes.push({ plan, depth });
      visit(plan.id, depth + 1);
    }
  };
  visit(null, 0);
  return nodes;
}

export function PlansTab(props: CaseTabProps) {
  const { item, mayEdit } = props;
  const plans = useResource(queries.plans(item.id));
  return (
    <Block
      title="Surgical plans"
      description="A plan is a sequence of simulated steps. Branch it to compare approaches from a common starting point, and mark the one you prefer."
      actions={hasContent(item) && mayEdit && !!plans.data?.length && <Link href={workstationPath(item.id)} className={buttonClass('secondary', 'sm')}>Plan in the workstation</Link>}
    >
      <Loaded resource={plans} what="plans">
        {(list) => list.length ? (
          <ul className="border-t border-line">
            {toTree(list).map(({ plan, depth }) => <Row key={plan.id} {...props} plan={plan} depth={depth} />)}
          </ul>
        ) : (
          <EmptyState
            icon={<Route size={22} aria-hidden />}
            title="No plans yet"
            action={hasContent(item) && mayEdit && <Link href={workstationPath(item.id)} className={buttonClass('primary')}>Open workstation</Link>}
          >
            {!hasContent(item) ? 'Add imaging first. Plans are built on the anatomy of the case.' : mayEdit ? 'Plans are made in the workstation: mark an entry and a target, open the skull, simulate an approach. Every saved plan is listed here.' : 'Nobody has saved a plan in this case.'}
          </EmptyState>
        )}
      </Loaded>
    </Block>
  );
}

function Row({ item, mayEdit, plan, depth }: CaseTabProps & { plan: Plan; depth: number }) {
  const [dialog, setDialog] = useState<'edit' | 'branch' | 'duplicate' | 'versions' | null>(null);
  const { busy, run } = useDownload();
  const key = queries.plans(item.id).key;
  const refresh = () => refreshResources(`/cases/${item.id}`, '/cases?');
  const close = (open: boolean) => !open && setDialog(null);
  const indent = Math.min(depth, 6) * 26;

  const prefer = async () => {
    await markPreferred(plan);
    void refresh();
  };
  const remove = async () => {
    const ok = await confirm({
      title: 'Delete this plan?',
      danger: true,
      confirmLabel: 'Delete plan',
      body: `${plan.name} with ${plural(plan.stage_count, 'step')}, its measurements and its simulated models are deleted. The anatomy of the case and other plans stay as they are. This cannot be undone.`,
    });
    if (!ok) return;
    try {
      if (!(await removePlan(plan, (list) => setResource<Plan[]>(key, () => list)))) return;
      setResource<Plan[]>(key, (list) => list.filter((entry) => entry.id !== plan.id));
      toast.success('Plan deleted', { description: plan.name });
      void refresh();
    } catch (cause) {
      if (cause instanceof Unknown) toast.warn('The server did not answer', { description: cause.message });
      else toast.error('The plan was not deleted', cause);
    }
  };

  const items: MenuItem[] = [
    { label: 'Edit name and description', icon: <Pencil size={15} aria-hidden />, disabled: !mayEdit, onSelect: () => setDialog('edit') },
    { label: plan.is_preferred ? 'No longer preferred' : 'Mark as preferred', icon: <Star size={15} aria-hidden />, disabled: !mayEdit, onSelect: () => void prefer() },
    { label: 'Branch', icon: <GitBranch size={15} aria-hidden />, disabled: !mayEdit, onSelect: () => setDialog('branch') },
    { label: 'Duplicate', icon: <Copy size={15} aria-hidden />, disabled: !mayEdit, onSelect: () => setDialog('duplicate') },
    { label: 'Earlier versions', icon: <History size={15} aria-hidden />, onSelect: () => setDialog('versions') },
    { kind: 'separator' },
    ...downloads(item, [
      { label: 'Report (PDF)', icon: <FileText size={15} aria-hidden />, onSelect: () => void run('report', () => api.plans.report(plan.id, { images: [], sections: [] })) },
      { label: 'Presentation (PPTX)', icon: <Presentation size={15} aria-hidden />, onSelect: () => void run('presentation', () => api.plans.presentation(plan.id, { images: [], sections: [] })) },
      { label: 'Measurements (CSV)', icon: <FileSpreadsheet size={15} aria-hidden />, onSelect: () => void run('csv', () => api.plans.measurementsCsv(plan.id)) },
    ]),
    { kind: 'separator' },
    { label: 'Delete plan', icon: <Trash2 size={15} aria-hidden />, danger: true, disabled: !mayEdit, onSelect: () => void remove() },
  ];

  return (
    <li className="flex items-start gap-3 border-b border-line py-3" aria-level={depth + 1}>
      <div className="grid grid-cols-1 min-w-0 flex-1 gap-x-6 gap-y-1 md:grid-cols-[minmax(0,1fr)_15rem]">
        <div className="relative min-w-0" style={{ paddingLeft: indent }}>
          {depth > 0 && <svg aria-hidden width="18" height="22" viewBox="0 0 18 22" fill="none" stroke="currentColor" className="absolute top-0 text-line-strong" style={{ left: indent - 26 }}><path d="M5 0v9a4 4 0 0 0 4 4h8" /></svg>}
          <p className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <Link href={workstationPath(item.id, plan.id)} className="min-w-0 truncate font-medium hover:underline">{plan.name}</Link>
            {plan.is_preferred && <Badge tone="accent" icon={<Star size={11} aria-hidden />}>Preferred</Badge>}
            {depth > 0 && <span className="text-xs text-faint">branch</span>}
          </p>
          {plan.approach && <p className="text-[13px]">{plan.approach}</p>}
          {plan.description && <p className="line-clamp-2 text-[13px] text-dim">{plan.description}</p>}
        </div>
        <p className="text-[13px] text-dim max-md:pl-[var(--indent)]" style={{ '--indent': `${indent}px` } as CSSProperties}>
          {plural(plan.stage_count, 'step')}, saved {formatRelative(plan.updated_at)}
          <span className="block">by {plan.created_by.full_name}</span>
        </p>
      </div>
      <div className="flex items-center gap-1">
        <Link href={workstationPath(item.id, plan.id)} className={buttonClass('ghost', 'sm', 'max-sm:hidden')}>Open<ArrowRight size={14} aria-hidden /></Link>
        {busy ? <span className="flex size-8 items-center justify-center text-dim"><Spinner label="Preparing the download" /></span> : <Menu align="end" trigger={<IconButton label={`Actions for ${plan.name}`}><MoreVertical size={16} aria-hidden /></IconButton>} items={items} />}
      </div>

      <Dialog open={dialog === 'edit'} onOpenChange={close} title="Edit plan"><EditForm plan={plan} onDone={() => { setDialog(null); void refresh(); }} onCancel={() => setDialog(null)} /></Dialog>
      <NameDialog open={dialog === 'branch'} onOpenChange={close} title="Branch this plan" description="The branch starts with all steps of this plan. To branch from an earlier step, choose New alternative from here in the timeline of the workstation." action="Create branch" name={`${plan.name}, variant`} onSave={async (name) => { await api.plans.branch(plan.id, name); toast.success('Branch created', { description: name }); void refresh(); }} />
      <NameDialog open={dialog === 'duplicate'} onOpenChange={close} title="Duplicate this plan" action="Duplicate plan" name={`${plan.name} (copy)`} onSave={async (name) => { await api.plans.duplicate(plan.id, name); toast.success('Plan duplicated', { description: name }); void refresh(); }} />
      <Dialog open={dialog === 'versions'} onOpenChange={close} title="Earlier versions" description={`${plan.name}. Every save of the last 24 hours is listed, then the last one of each hour, and after 30 days the last one of each day.`}><Versions plan={plan} mayEdit={mayEdit} onRestored={() => { setDialog(null); void refresh(); }} /></Dialog>
    </li>
  );
}

function EditForm({ plan, onDone, onCancel }: { plan: Plan; onDone: () => void; onCancel: () => void }) {
  const [name, setName] = useState(plan.name);
  const [approach, setApproach] = useState(plan.approach ?? '');
  const [description, setDescription] = useState(plan.description ?? '');
  const { pending, error, message, fieldError, submit } = useSubmit();
  return (
    <form
      noValidate
      className="space-y-4"
      onSubmit={(event) => {
        event.preventDefault();
        void submit(async () => {
          const body = { name: name.trim(), approach: approach.trim(), description: description.trim() };
          try {
            await api.plans.save(plan.id, { revision: plan.revision, ...body });
          } catch (cause) {
            // Somebody saved the plan in the workstation meanwhile. These three texts do not depend on that.
            if (!(cause instanceof ApiError) || cause.code !== 'revision_conflict') throw cause;
            const latest = await api.plans.get(plan.id);
            await api.plans.save(plan.id, { revision: latest.revision, ...body });
          }
          toast.success('Plan saved');
          onDone();
        }, { name: !name.trim() && 'Give the plan a name.' });
      }}
    >
      {message && error?.code !== 'revision_conflict' && <Banner tone="danger">{message}</Banner>}
      <TextField label="Name" autoFocus maxLength={200} value={name} onChange={(event) => setName(event.target.value)} error={fieldError('name')} />
      <TextField label="Approach" required={false} maxLength={200} placeholder="Left pterional" value={approach} onChange={(event) => setApproach(event.target.value)} error={fieldError('approach')} />
      <TextArea label="Description" required={false} rows={4} value={description} onChange={(event) => setDescription(event.target.value)} error={fieldError('description')} />
      <DialogActions>
        <Button onClick={onCancel}>Cancel</Button>
        <Button type="submit" variant="primary" loading={pending}>Save plan</Button>
      </DialogActions>
    </form>
  );
}

/** Marks a plan as the preferred one, or takes the mark away. */
export async function markPreferred(plan: Plan): Promise<void> {
  try {
    await api.plans.save(plan.id, { revision: plan.revision, is_preferred: !plan.is_preferred });
    toast.success(plan.is_preferred ? 'No longer the preferred plan' : 'Preferred plan set', { description: plan.name });
  } catch (cause) {
    // What the server says to this is meant for somebody who has the plan open, with changes of their own.
    const isOlder = cause instanceof ApiError && cause.code === 'revision_conflict';
    toast.error('The change was not saved', isOlder ? new Error('This plan was changed elsewhere in the meantime. The list shows it as it is now. Try again.') : cause);
  }
}

/** Takes an earlier version as the newest one. False when it was refused, or when nobody knows what became of it. */
export async function restoreVersion(plan: Plan, revision: number): Promise<boolean> {
  try {
    await api.plans.restore(plan.id, revision);
    toast.success(`Version ${revision} restored`, { description: 'It was saved as a new version. Nothing was deleted.' });
    return true;
  } catch (cause) {
    if (cause instanceof ApiError && (cause.status === 0 || cause.status >= 500)) toast.warn('The server did not answer', { description: new Unknown('the version was restored').message });
    else toast.error('The version was not restored', cause);
    return false;
  }
}

export function Versions({ plan, mayEdit, onRestored }: { plan: Plan; mayEdit: boolean; onRestored: () => void }) {
  const query: Query<PlanVersion[]> = { key: `/plans/${plan.id}/versions?${plan.revision}`, load: () => api.plans.versions(plan.id) };
  const versions = useResource(query);
  const [restoring, setRestoring] = useState<number | null>(null);
  const restore = async (revision: number) => {
    setRestoring(revision);
    if (await restoreVersion(plan, revision)) onRestored();
    else setRestoring(null);
  };
  return (
    <Loaded resource={versions} what="versions">
      {(list) => (
        <ul className="text-[13px]">
          {/* One without steps only made room for the surfaces of the plan. Restoring it would empty the plan. */}
          {list.filter((version) => version.stage_count || version.revision === plan.revision).map((version) => (
            <li key={version.revision} className="flex items-center gap-3 border-t border-line py-2 first:border-t-0">
              <span className="num w-7 shrink-0 text-xs text-faint">{version.revision}</span>
              <span className="min-w-0 flex-1">{formatDateTime(version.created_at)}<span className="text-dim">, {version.created_by?.full_name ?? 'unknown'}, {plural(version.stage_count, 'step')}</span></span>
              {version.revision === plan.revision ? <Badge>Current</Badge> : mayEdit && <Button size="sm" loading={restoring === version.revision} disabled={restoring !== null} onClick={() => void restore(version.revision)}>Restore</Button>}
            </li>
          ))}
        </ul>
      )}
    </Loaded>
  );
}
