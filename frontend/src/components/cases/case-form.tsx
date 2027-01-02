'use client';
import { useId, useState } from 'react';
import { DialogActions } from '@/components/shell/dialog-actions';
import { Banner, Button, Dialog, SelectField, Switch, TextArea, TextField, toast } from '@/components/ui';
import { api } from '@/lib/api/client';
import type { Case, CaseInput, Region } from '@/lib/api/types';
import { regionOptions } from '@/lib/labels';
import { queries } from '@/lib/queries';
import { refreshResources, setResource, useResource } from '@/lib/resource';
import { useSubmit } from '@/lib/use-submit';
import { TagInput } from './tag-input';

/** A random study code, so that nobody needs to fall back on a name or a hospital number. */
function suggestIdentifier(): string {
  const letters = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
  return `C-${[...crypto.getRandomValues(new Uint8Array(6))].map((byte) => letters[byte % letters.length]).join('')}`;
}

/** Creates a case, or changes the details of an existing one. */
export function CaseFormDialog({ open, onOpenChange, existing, onSaved }: { open: boolean; onOpenChange: (open: boolean) => void; existing?: Case; onSaved?: (saved: Case) => void }) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange} size="lg" title={existing ? 'Edit case details' : 'New case'} description={existing ? undefined : 'You add the imaging in the next step.'}>
      <CaseForm existing={existing} onCancel={() => onOpenChange(false)} onSaved={(saved) => { onOpenChange(false); onSaved?.(saved); }} />
    </Dialog>
  );
}

function CaseForm({ existing, onCancel, onSaved }: { existing?: Case; onCancel: () => void; onSaved: (saved: Case) => void }) {
  const lists = useId();
  const { data: facets } = useResource(queries.facets('all'));
  const [name, setName] = useState(existing?.name ?? '');
  const [identifier, setIdentifier] = useState(existing?.case_identifier ?? suggestIdentifier);
  const [region, setRegion] = useState<Region | null>(existing?.region ?? null);
  const [pathology, setPathology] = useState(existing?.pathology ?? '');
  const [procedure, setProcedure] = useState(existing?.procedure ?? '');
  const [tags, setTags] = useState(existing?.tags ?? []);
  const [notes, setNotes] = useState(existing?.notes ?? '');
  const [phi, setPhi] = useState(existing?.contains_phi ?? false);
  const { pending, message, fieldError, submit } = useSubmit();

  const save = () => submit(
    async () => {
      const body: CaseInput = {
        name: name.trim(),
        case_identifier: identifier.trim(),
        region,
        pathology: pathology.trim() || null,
        procedure: procedure.trim() || null,
        notes: notes.trim() || null,
        tags,
        contains_phi: phi,
      };
      const saved = existing ? await api.cases.update(existing.id, body) : await api.cases.create(body);
      if (existing) {
        setResource<Case>(queries.case(saved.id).key, () => saved);
        toast.success('Case details saved');
      }
      void refreshResources('/cases?', '/cases/facets');
      onSaved(saved);
    },
    { name: !name.trim() && 'Give the case a name.', case_identifier: !identifier.trim() && 'Enter an identifier.' },
  );

  return (
    <form noValidate onSubmit={(event) => { event.preventDefault(); void save(); }}>
      {message && <Banner tone="danger" className="mb-4">{message}</Banner>}
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
        <TextField className="sm:col-span-2" label="Case name" autoFocus maxLength={200} placeholder="Left frontal convexity lesion" value={name} onChange={(event) => setName(event.target.value)} error={fieldError('name')} />
        <TextField
          label="Case identifier"
          className="[&_input]:num"
          maxLength={100}
          autoComplete="off"
          spellCheck={false}
          hint="A study code. Not the patient’s name or hospital number."
          value={identifier}
          onChange={(event) => setIdentifier(event.target.value)}
          error={fieldError('case_identifier')}
        />
        <SelectField
          label="Region"
          required={false}
          value={region ?? 'none'}
          onChange={(value) => setRegion(value === 'none' ? null : (value as Region))}
          options={[{ value: 'none', label: 'Not set' }, ...regionOptions]}
        />
        <TextField label="Pathology" required={false} maxLength={200} list={`${lists}-pathology`} value={pathology} onChange={(event) => setPathology(event.target.value)} error={fieldError('pathology')} />
        <TextField label="Procedure" required={false} maxLength={200} list={`${lists}-procedure`} value={procedure} onChange={(event) => setProcedure(event.target.value)} error={fieldError('procedure')} />
        <div className="sm:col-span-2"><TagInput label="Tags" value={tags} onChange={setTags} hint="Press Enter after each tag." /></div>
        <TextArea className="sm:col-span-2" label="Notes" required={false} rows={3} value={notes} onChange={(event) => setNotes(event.target.value)} error={fieldError('notes')} />
        <div className="border-t border-line pt-4 sm:col-span-2">
          <Switch
            checked={phi}
            onChange={setPhi}
            label="Contains identifying patient data"
            description="Turn this on if the name, the notes or the files could identify a patient. The case then carries a badge, and you are reminded before you share or export it."
          />
        </div>
      </div>
      <datalist id={`${lists}-pathology`}>{facets?.pathologies.map((item) => <option key={item.value} value={item.value} />)}</datalist>
      <datalist id={`${lists}-procedure`}>{facets?.procedures.map((item) => <option key={item.value} value={item.value} />)}</datalist>
      <DialogActions>
        <Button onClick={onCancel}>Cancel</Button>
        <Button type="submit" variant="primary" loading={pending}>{existing ? 'Save details' : 'Create case'}</Button>
      </DialogActions>
    </form>
  );
}
