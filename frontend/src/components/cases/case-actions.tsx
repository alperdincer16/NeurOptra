'use client';
import { Archive, ArchiveRestore, Copy, Pencil, Trash2 } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { PhiReminder } from '@/components/case/parts';
import { DialogActions } from '@/components/shell/dialog-actions';
import { Banner, Button, Checkbox, confirm, Dialog, TextField, toast, type MenuItem } from '@/components/ui';
import { api } from '@/lib/api/client';
import type { Case } from '@/lib/api/types';
import { useAuth } from '@/lib/auth';
import { formatBytes, plural } from '@/lib/format';
import { leaveFor } from '@/lib/leaving';
import { queries } from '@/lib/queries';
import { dropResources, refreshResources, setResource } from '@/lib/resource';
import { useSubmit } from '@/lib/use-submit';
import { CaseFormDialog } from './case-form';
import { archivedReason, casePath, refreshCaseLists } from './case-parts';

export async function setArchived(item: Case, archived: boolean): Promise<void> {
  try {
    const saved = await api.cases.update(item.id, { status: archived ? 'archived' : 'active' });
    setResource<Case>(queries.case(item.id).key, () => saved);
    refreshCaseLists();
    toast.success(archived ? 'Case archived' : 'Case is active again', {
      description: archived ? `${item.name} is now listed under Archived.` : undefined,
      action: { label: 'Undo', run: () => void setArchived(saved, !archived) },
    });
  } catch (cause) {
    toast.error(archived ? 'The case was not archived' : 'The case was not reactivated', cause);
  }
}

/** Asks for the identifier, then destroys the case. Resolves to true when it is gone. */
export async function deleteCase(item: Case): Promise<boolean> {
  const ok = await confirm({
    title: 'Delete this case permanently?',
    danger: true,
    confirmLabel: 'Delete permanently',
    typeToConfirm: item.case_identifier,
    body: (
      <>
        <p>
          <span className="font-medium text-text">{item.name}</span> with {plural(item.counts.series, 'series', 'series')}, {plural(item.counts.segmentations, 'segmentation')}, {plural(item.counts.meshes, 'model')} and {plural(item.counts.plans, 'plan')} ({formatBytes(item.storage_bytes)}) will be destroyed for everyone who can open it.
        </p>
        <p className="mt-2">This cannot be undone. The encryption key of the case is destroyed together with its files.</p>
      </>
    ),
  });
  if (!ok) return false;
  try {
    await api.cases.remove(item.id, item.case_identifier);
    dropResources(`/cases/${item.id}`);
    refreshCaseLists();
    toast.success('Case deleted', { description: item.name });
    return true;
  } catch (cause) {
    toast.error('The case was not deleted', cause);
    return false;
  }
}

/** What can be done with a case besides opening it. `dialogs` must be rendered next to the menu. */
export function useCaseActions(item: Case, { onDeleted }: { onDeleted?: () => void } = {}) {
  const role = useAuth((s) => s.auth?.user?.role);
  const [editing, setEditing] = useState(false);
  const [duplicating, setDuplicating] = useState(false);
  const mayChange = role !== 'viewer';
  const isOwner = item.permission === 'owner' && mayChange;
  const isEditor = item.permission !== 'view' && mayChange;
  const reason = isEditor ? archivedReason(item) : undefined;
  const mayEdit = isEditor && !reason;

  const items: MenuItem[] = [
    { label: 'Edit details', description: reason, icon: <Pencil size={15} aria-hidden />, disabled: !mayEdit, onSelect: () => setEditing(true) },
    { label: 'Duplicate', icon: <Copy size={15} aria-hidden />, disabled: !mayChange, onSelect: () => setDuplicating(true) },
    item.status === 'archived'
      ? { label: 'Move back to active', icon: <ArchiveRestore size={15} aria-hidden />, disabled: !isOwner, onSelect: () => void setArchived(item, false) }
      : { label: 'Archive', icon: <Archive size={15} aria-hidden />, disabled: !isOwner, onSelect: () => void setArchived(item, true) },
    { kind: 'separator' },
    { label: 'Delete permanently', icon: <Trash2 size={15} aria-hidden />, danger: true, disabled: !isOwner, onSelect: () => void deleteCase(item).then((gone) => gone && onDeleted?.()) },
  ];
  const dialogs = (
    <>
      <CaseFormDialog open={editing} onOpenChange={setEditing} existing={item} />
      <DuplicateDialog open={duplicating} onOpenChange={setDuplicating} item={item} />
    </>
  );
  return { items, dialogs, isOwner, mayEdit, edit: () => setEditing(true) };
}

function DuplicateDialog({ open, onOpenChange, item }: { open: boolean; onOpenChange: (open: boolean) => void; item: Case }) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange} title="Duplicate case" description="Imaging, segmentations and models are copied. Shares and comments are not.">
      <DuplicateForm item={item} onDone={() => onOpenChange(false)} />
    </Dialog>
  );
}

function DuplicateForm({ item, onDone }: { item: Case; onDone: () => void }) {
  const router = useRouter();
  const [name, setName] = useState(`${item.name} (copy)`.slice(0, 200));
  const [identifier, setIdentifier] = useState(`${item.case_identifier}-2`.slice(0, 100));
  const [plans, setPlans] = useState(item.counts.plans > 0);
  const { pending, message, fieldError, submit } = useSubmit();
  return (
    <form
      noValidate
      className="space-y-4"
      onSubmit={(event) => {
        event.preventDefault();
        void submit(
          async () => {
            const copy = await api.cases.duplicate(item.id, { name: name.trim(), case_identifier: identifier.trim(), include_plans: plans });
            void refreshResources('/cases?', '/cases/facets', '/account/storage');
            onDone();
            toast.success('Case duplicated', { description: copy.name, action: { label: 'Open the copy', run: () => void leaveFor(() => router.push(casePath(copy.id))) } });
          },
          { name: !name.trim() && 'Give the copy a name.', case_identifier: !identifier.trim() && 'Enter an identifier.' },
        );
      }}
    >
      {message && <Banner tone="danger">{message}</Banner>}
      <PhiReminder item={item} action="copy it" />
      <TextField label="Name of the copy" autoFocus maxLength={200} value={name} onChange={(event) => setName(event.target.value)} error={fieldError('name')} />
      <TextField label="Case identifier" className="[&_input]:num" maxLength={100} value={identifier} onChange={(event) => setIdentifier(event.target.value)} error={fieldError('case_identifier')} />
      <Checkbox
        checked={plans}
        onChange={setPlans}
        disabled={!item.counts.plans}
        label={item.counts.plans ? `Include ${plural(item.counts.plans, 'surgical plan')}` : 'No surgical plans to include'}
        description={item.counts.plans ? 'Without them the copy starts with the anatomy only.' : undefined}
      />
      <DialogActions>
        <Button onClick={onDone}>Cancel</Button>
        <Button type="submit" variant="primary" loading={pending}>Duplicate case</Button>
      </DialogActions>
    </form>
  );
}
