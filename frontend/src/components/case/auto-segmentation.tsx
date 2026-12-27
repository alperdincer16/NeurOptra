'use client';
import clsx from 'clsx';
import { ChevronRight } from 'lucide-react';
import { useState } from 'react';
import { trackJob } from '@/components/cases/jobs';
import { Badge, Banner, Button, Checkbox, SelectField, toast } from '@/components/ui';
import { api } from '@/lib/api/client';
import type { Job, SegmentationCapability, Series } from '@/lib/api/types';
import { plural } from '@/lib/format';
import { queries } from '@/lib/queries';
import { useResource } from '@/lib/resource';
import { useStructures } from '@/lib/structures';
import { useSubmit } from '@/lib/use-submit';
import { Block, Loaded, type CaseTabProps } from './parts';
import { describeSeries } from './upload-zone';

/** What can be found in a series, what can only be estimated, and what a person has to draw. */
export function AutoSegmentation({ item, series, busy }: CaseTabProps & { series: Series[]; busy: boolean }) {
  const [chosen, setChosen] = useState<string | null>(null);
  const seriesId = chosen ?? (series.find((entry) => entry.id === item.reference_series_id) ?? series[0]).id;
  const capabilities = useResource(queries.capabilities(seriesId));
  return (
    <Block
      title="Automatic segmentation"
      description="Every result is a suggestion that has to be reviewed against the images. What the images cannot show is not made up; it is listed with the reason."
    >
      <SelectField className="mb-4 max-w-md" label="Images" value={seriesId} onChange={setChosen} options={series.map((entry) => ({ value: entry.id, label: `${describeSeries(entry)}${entry.id === item.reference_series_id ? ' (reference)' : ''}` }))} />
      <Loaded resource={capabilities} what="available structures">
        {(list) => <Choice key={seriesId} caseId={item.id} seriesId={seriesId} capabilities={list} busy={busy} />}
      </Loaded>
    </Block>
  );
}

function Choice({ caseId, seriesId, capabilities, busy }: { caseId: string; seriesId: string; capabilities: SegmentationCapability[]; busy: boolean }) {
  const automated = capabilities.filter((entry) => entry.supported && entry.yields !== 'estimated');
  const estimated = capabilities.filter((entry) => entry.supported && entry.yields === 'estimated');
  const manual = capabilities.filter((entry) => !entry.supported);
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [models, setModels] = useState(true);
  const { pending, message, submit } = useSubmit();
  const toggle = (keys: string[], on: boolean) => setSelected((current) => {
    const next = new Set(current);
    keys.forEach((key) => (on ? next.add(key) : next.delete(key)));
    return next;
  });
  const start = () => submit(async () => {
    trackJob(await api.segmentations.auto(caseId, seriesId, [...selected], models));
    setSelected(new Set());
    toast.info('Segmentation started', { description: 'You can leave this page; it goes on in the background.' });
  });

  const possible = automated.length + estimated.length > 0;
  return (
    <div>
      {possible ? (
        <div className="grid grid-cols-1 gap-x-10 gap-y-6 lg:grid-cols-2">
          <Group title="Can be found in these images" badge={<Badge tone="auto">Automated</Badge>} entries={automated} empty="Nothing can be found automatically in this series." selected={selected} onToggle={toggle} />
          <Group title="Can only be estimated" badge={<Badge tone="warn">Estimated</Badge>} entries={estimated} empty="Nothing can be estimated from this series." selected={selected} onToggle={toggle} />
        </div>
      ) : <p className="text-dim">No structure can be segmented automatically in this series. Choose other images, or draw in the workstation.</p>}
      {possible && (
        <div className="mt-4 flex flex-wrap items-center gap-x-6 gap-y-3 border-t border-line pt-4">
          <Button variant="primary" disabled={!selected.size || busy} loading={pending} onClick={() => void start()}>{selected.size ? `Segment ${plural(selected.size, 'structure')}` : 'Segment structures'}</Button>
          <Checkbox checked={models} onChange={setModels} label="Build 3D models from the result" />
          {busy && <p className="text-[13px] text-dim">A segmentation is already running for this case.</p>}
        </div>
      )}
      {message && <Banner tone="danger" className="mt-3">{message}</Banner>}
      {manual.length > 0 && <ByHand entries={manual} />}
    </div>
  );
}

function Group({ title, badge, entries, empty, selected, onToggle }: { title: string; badge: React.ReactNode; entries: SegmentationCapability[]; empty: string; selected: Set<string>; onToggle: (keys: string[], on: boolean) => void }) {
  const keys = entries.map((entry) => entry.structure);
  const all = keys.length > 0 && keys.every((key) => selected.has(key));
  return (
    <div>
      <div className="flex items-center justify-between gap-3 border-b border-line pb-1.5">
        <h3 className="flex items-center gap-2 text-sm font-medium">{title}{badge}</h3>
        {keys.length > 1 && <button type="button" className="text-[13px] text-accent hover:underline" onClick={() => onToggle(keys, !all)}>{all ? 'Select none' : 'Select all'}</button>}
      </div>
      {entries.length ? (
        <ul className="mt-2 space-y-2">
          {entries.map((entry) => (
            <li key={entry.structure}>
              <Checkbox checked={selected.has(entry.structure)} onChange={(on) => onToggle([entry.structure], on)} label={entry.label} description={entry.reason} />
            </li>
          ))}
        </ul>
      ) : <p className="mt-2 text-[13px] text-dim">{empty}</p>}
    </div>
  );
}

/** Many structures share one reason, so the reason is said once. */
function ByHand({ entries }: { entries: SegmentationCapability[] }) {
  const [open, setOpen] = useState(false);
  const byReason = new Map<string, SegmentationCapability[]>();
  for (const entry of entries) byReason.set(entry.reason, [...(byReason.get(entry.reason) ?? []), entry]);
  return (
    <div className="mt-6 border-t border-line pt-3">
      <button type="button" aria-expanded={open} className="flex items-center gap-1.5 text-left text-sm font-medium hover:underline" onClick={() => setOpen(!open)}>
        <ChevronRight size={14} aria-hidden className={clsx('shrink-0 text-faint transition-transform', open && 'rotate-90')} />
        {plural(entries.length, 'structure')} that must be drawn by hand here, and why
      </button>
      {open && (
        <dl className="mt-3 space-y-3 pl-5 text-[13px]">
          {[...byReason].map(([reason, group]) => (
            <div key={reason} className="grid grid-cols-1 gap-x-10 gap-y-0.5 lg:grid-cols-2">
              <dt className="text-dim">{reason}{group[0].requires.length > 0 && ` Needs: ${group[0].requires.join(', ')}.`}</dt>
              <dd>{group.map((entry) => entry.label).join(', ')}</dd>
            </div>
          ))}
        </dl>
      )}
    </div>
  );
}

/** Result of a finished segmentation, above all what was left out. */
export function SegmentationReport({ job, onDismiss }: { job: Job; onDismiss: () => void }) {
  const { label } = useStructures();
  const dismiss = <Button size="sm" onClick={onDismiss}>Dismiss</Button>;
  if (job.status === 'failed') return <Banner tone="danger" title="The segmentation failed" action={dismiss}>{job.error ?? 'The server gave no reason.'}</Banner>;
  if (job.status === 'cancelled') return <Banner title="The segmentation was canceled" action={dismiss}>Nothing was added to the case.</Banner>;
  const made = Array.isArray(job.result?.segmentation_ids) ? job.result.segmentation_ids.length : 0;
  const skipped = (Array.isArray(job.result?.skipped) ? job.result.skipped : []) as { structure: string; reason: string }[];
  return (
    <Banner tone={skipped.length || !made ? 'warn' : 'ok'} title={made ? `${plural(made, 'structure')} segmented` : 'Nothing was segmented'} action={dismiss}>
      {skipped.length > 0 ? (
        <>
          <p>{plural(skipped.length, 'structure was', 'structures were')} left out:</p>
          <ul className="mt-1 space-y-0.5">{skipped.map((entry) => <li key={entry.structure}><span className="font-medium text-text">{label(entry.structure)}.</span> {entry.reason}</li>)}</ul>
        </>
      ) : 'Compare each one with the images, then approve or reject it.'}
    </Banner>
  );
}
