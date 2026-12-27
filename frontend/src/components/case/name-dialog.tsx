'use client';
import { useState } from 'react';
import { DialogActions } from '@/components/shell/dialog-actions';
import { Button, Dialog, TextField } from '@/components/ui';
import { useSubmit } from '@/lib/use-submit';

/** Asks for one name: to rename something, or to name a copy or a branch. */
export function NameDialog({ open, onOpenChange, title, description, name, action = 'Rename', onSave }: { open: boolean; onOpenChange: (open: boolean) => void; title: string; description?: string; name: string; action?: string; onSave: (name: string) => Promise<void> }) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange} title={title} description={description} size="sm">
      <NameForm name={name} action={action} onCancel={() => onOpenChange(false)} onSave={async (next) => { await onSave(next); onOpenChange(false); }} />
    </Dialog>
  );
}

function NameForm({ name, action, onSave, onCancel }: { name: string; action: string; onSave: (name: string) => Promise<void>; onCancel: () => void }) {
  const [draft, setDraft] = useState(name);
  const { pending, message, fieldError, submit } = useSubmit();
  return (
    <form noValidate onSubmit={(event) => { event.preventDefault(); void submit(() => onSave(draft.trim()), { name: !draft.trim() && 'Enter a name.' }); }}>
      <TextField label="Name" autoFocus maxLength={200} value={draft} onFocus={(event) => event.currentTarget.select()} onChange={(event) => setDraft(event.target.value)} error={fieldError('name') ?? message ?? undefined} />
      <DialogActions>
        <Button onClick={onCancel}>Cancel</Button>
        <Button type="submit" variant="primary" loading={pending}>{action}</Button>
      </DialogActions>
    </form>
  );
}
