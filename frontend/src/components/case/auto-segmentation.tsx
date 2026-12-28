'use client';
import clsx from 'clsx';
import { ChevronRight } from 'lucide-react';
import { useId, useState, type ReactNode } from 'react';
import { trackJob } from '@/components/cases/jobs';
import { Badge, Banner, Button, Checkbox, SelectField, toast } from '@/components/ui';
import { api } from '@/lib/api/client';
import type { Job, Region, Segmentation, SegmentationCapability, Series, StructureInfo } from '@/lib/api/types';
import { plural } from '@/lib/format';
import { regionLabel } from '@/lib/labels';
import { queries } from '@/lib/queries';
import { useResource } from '@/lib/resource';
import { useStructures } from '@/lib/structures';
import { useSubmit } from '@/lib/use-submit';
import { Block, Loaded, type CaseTabProps } from './parts';
import { describeSeries } from './upload-zone';

const HEAD: Region[] = ['cranial', 'skull_base', 'posterior_fossa', 'functional'];
/** The structures that a case is not about. Null if its region leaves that open. */
const foreignTo = (region: Region | null): StructureInfo['region'] | null => (region?.startsWith('spine') ? 'cranial' : region && HEAD.includes(region) ? 'spinal' : null);

/** What can be found in a series, what can only be estimated, and what a person has to draw. */
export function AutoSegmentation({ item, series, present, busy, onStarted }: CaseTabProps & { series: Series[]; /** What the case has already */ present: Segmentation[]; busy: boolean; onStarted: () => void }) {
  const [chosen, setChosen] = useState<string | null>(null);
  const seriesId = chosen ?? (series.find((entry) => entry.id === item.reference_series_id) ?? series[0]).id;
  const capabilities = useResource(queries.capabilities(seriesId));
  // Files often do not say which part of the body they show, but the case does.
  const { list: catalogue } = useStructures();
  const [everything, setEverything] = useState(false);
  const foreign = everything ? null : foreignTo(item.region);
  const hidden = new Set(catalogue.filter((entry) => entry.region === foreign).map((entry) => entry.key));
  return (
    <Block
      title="Automatic segmentation"
      description="Every result is a suggestion that has to be reviewed against the images. What the images cannot show is not made up; it is listed with the reason."
    >
      <SelectField className="mb-4 max-w-md" label="Images" value={seriesId} onChange={setChosen} options={series.map((entry) => ({ value: entry.id, label: `${describeSeries(entry)}${entry.id === item.reference_series_id ? ' (reference)' : ''}` }))} />
      <Loaded resource={capabilities} what="available structures">
        {(list) => (
          <Choice
            key={seriesId}
            caseId={item.id}
            seriesId={seriesId}
            capabilities={list.filter((entry) => !hidden.has(entry.structure))}
            present={new Set(present.filter((entry) => entry.series_id === seriesId).map((entry) => entry.structure))}
            busy={busy}
            onStarted={onStarted}
          />
        )}
      </Loaded>
      {item.region && hidden.size > 0 && (
        <p className="mt-4 text-[13px] text-dim">
          Structures of the {foreign === 'cranial' ? 'head' : 'spine'} are not listed, because the region of this case is {regionLabel[item.region]}.{' '}
          <button type="button" className="text-accent hover:underline" onClick={() => setEverything(true)}>List them too</button>
        </p>
      )}
    </Block>
  );
}

function Choice({ caseId, seriesId, capabilities, present, busy, onStarted }: { caseId: string; seriesId: string; capabilities: SegmentationCapability[]; present: ReadonlySet<string>; busy: boolean; onStarted: () => void }) {
  const automated = capabilities.filter((entry) => entry.supported && entry.yields !== 'estimated');
  const estimated = capabilities.filter((entry) => entry.supported && entry.yields === 'estimated');
  const manual = capabilities.filter((entry) => !entry.supported);
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  // Only what is listed: correcting the region or the sequence can take entries away.
  const wanted = [...automated, ...estimated].map((entry) => entry.structure).filter((key) => selected.has(key));
  const [models, setModels] = useState(true);
  const { pending, message, submit } = useSubmit();
  const toggle = (keys: string[], on: boolean) => setSelected((current) => {
    const next = new Set(current);
    keys.forEach((key) => (on ? next.add(key) : next.delete(key)));
    return next;
  });
  const start = () => submit(async () => {
    trackJob(await api.segmentations.auto(caseId, seriesId, wanted, models));
    setSelected(new Set());
    toast.info('Segmentation started', { description: 'You can leave this page; it goes on in the background.' });
    onStarted();
  });

  const possible = automated.length + estimated.length > 0;
  const group = { present, selected, onToggle: toggle };
  return (
    <div>
      {possible ? (
        <div className="grid grid-cols-1 gap-x-10 gap-y-6 lg:grid-cols-2">
          <Group title="Can be found in these images" badge={<Badge tone="auto">Automated</Badge>} entries={automated} empty="Nothing can be found automatically in this series." {...group} />
          <Group title="Can only be estimated" badge={<Badge tone="warn">Estimated</Badge>} entries={estimated} empty="Nothing can be estimated from this series." {...group} />
        </div>
      ) : <p className="text-dim">No structure can be segmented automatically in this series. Choose other images, or draw in the workstation.</p>}
      {possible && (
        <div className="mt-4 flex flex-wrap items-center gap-x-6 gap-y-3 border-t border-line pt-4">
          <Button variant="primary" disabled={!wanted.length || busy} loading={pending} onClick={() => void start()}>{wanted.length ? `Segment ${plural(wanted.length, 'structure')}` : 'Segment structures'}</Button>
          <Checkbox checked={models} onChange={setModels} label="Build 3D models from the result" />
          {busy && <p className="text-[13px] text-dim">A segmentation is already running for this case.</p>}
        </div>
      )}
      {message && <Banner tone="danger" className="mt-3">{message}</Banner>}
      {manual.length > 0 && <ByHand entries={manual} />}
    </div>
  );
}

/** Many structures share one reason, so the reason is said once. */
function byReason(entries: SegmentationCapability[]): [reason: string, group: SegmentationCapability[]][] {
  const groups = new Map<string, SegmentationCapability[]>();
  for (const entry of entries) groups.set(entry.reason, [...(groups.get(entry.reason) ?? []), entry]);
  return [...groups];
}

interface GroupProps {
  title: string;
  badge: ReactNode;
  entries: SegmentationCapability[];
  empty: string;
  present: ReadonlySet<string>;
  selected: ReadonlySet<string>;
  onToggle: (keys: string[], on: boolean) => void;
}

function Group({ title, badge, entries, empty, present, selected, onToggle }: GroupProps) {
  const id = useId();
  const keys = entries.map((entry) => entry.structure);
  const all = keys.length > 0 && keys.every((key) => selected.has(key));
  const choice = (entry: SegmentationCapability, description?: string) => (
    <Checkbox
      key={entry.structure}
      checked={selected.has(entry.structure)}
      onChange={(on) => onToggle([entry.structure], on)}
      label={<>{entry.label}{present.has(entry.structure) && <span className="text-[13px] text-faint"> (segmented)</span>}</>}
      description={description}
    />
  );
  return (
    <div>
      <div className="flex items-center justify-between gap-3 border-b border-line pb-1.5">
        <h3 className="flex items-center gap-2 text-sm font-medium">{title}{badge}</h3>
        {keys.length > 1 && <button type="button" className="text-[13px] text-accent hover:underline" onClick={() => onToggle(keys, !all)}>{all ? 'Select none' : 'Select all'}</button>}
      </div>
      {!entries.length && <p className="mt-2 text-[13px] text-dim">{empty}</p>}
      <div className="mt-2.5 space-y-3.5">
        {byReason(entries).map(([reason, group], index) => group.length < 3 ? group.map((entry) => choice(entry, reason)) : (
          <div key={reason} role="group" aria-labelledby={`${id}-${index}`}>
            <p id={`${id}-${index}`} className="text-[13px] text-dim">{reason}</p>
            <div className="mt-1.5 grid grid-cols-1 gap-x-6 gap-y-1.5 sm:grid-cols-2">{group.map((entry) => choice(entry))}</div>
          </div>
        ))}
      </div>
    </div>
  );
}

function ByHand({ entries }: { entries: SegmentationCapability[] }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="mt-6 border-t border-line pt-3">
      <button type="button" aria-expanded={open} className="flex items-center gap-1.5 text-left text-sm font-medium hover:underline" onClick={() => setOpen(!open)}>
        <ChevronRight size={14} aria-hidden className={clsx('shrink-0 text-faint transition-transform', open && 'rotate-90')} />
        {plural(entries.length, 'structure')} that must be drawn by hand here, and why
      </button>
      {open && (
        <dl className="mt-3 space-y-3 pl-5 text-[13px]">
          {byReason(entries).map(([reason, group]) => (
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
