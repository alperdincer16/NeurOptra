'use client';
import clsx from 'clsx';
import { ChevronRight, Download, LocateFixed, MoreVertical, Spline, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { Badge, Button, confirm, IconButton, Menu, SelectField, Spinner, TextField, toast, type MenuItem } from '@/components/ui';
import { api, ApiError } from '@/lib/api/client';
import type { Case, Segmentation, Sequence, Series } from '@/lib/api/types';
import { formatBytes, formatDateTime, plural } from '@/lib/format';
import { modalityLabel, planeLabel, sequenceOptions, sourceFormatLabel } from '@/lib/labels';
import { describeMetadata } from '@/lib/metadata';
import { queries } from '@/lib/queries';
import { peekResource, refreshResources, setResource } from '@/lib/resource';
import { describeFrames, describeRange, describeSeries, isMoved, seriesKind, seriesOrigin } from '@/lib/series';
import { useDownload } from '@/lib/use-download';
import { downloads, Fact, WarningList, type CaseTabProps } from './parts';

const replaceSeries = (saved: Series) => setResource<Series[]>(queries.series(saved.case_id).key, (list) => list.map((entry) => (entry.id === saved.id ? saved : entry)));

const warningOf = (series: Series, code: string) => series.warnings.find((warning) => warning.code === code);

/** What the server says about a series whose position relative to the reference series is not known. */
export const alignmentWarning = (series: Series) => warningOf(series, 'unregistered');

/** Whether a registration would tell where a series lies. A deformed copy comes from one, which has to be accepted instead. */
export const needsRegistration = (series: Series) => !!alignmentWarning(series) && !series.derived_from;

/** What the closed row says in words, because it decides how a series may be used. */
function remarksOn(series: Series): { text: string; urgent: boolean }[] {
  const remarks = [];
  if (series.sequence_source === 'inferred' && !warningOf(series, 'contrast_taken_over')) {
    remarks.push({ text: warningOf(series, 'contrast_unknown') ? 'It is not known whether contrast agent was given. Check it.' : 'The sequence is a guess. Check it.', urgent: true });
  }
  const unaligned = alignmentWarning(series);
  if (unaligned && series.derived_from) remarks.push({ text: 'Deformed by a registration that nobody has accepted.', urgent: false });
  else if (unaligned?.severity === 'info') remarks.push({ text: 'Check whether it is aligned with the reference series.', urgent: false });
  else if (unaligned) remarks.push({ text: 'Not aligned with the reference series.', urgent: true });
  return remarks;
}

/** Warnings the row only counts. They are explained when it is opened. */
const furtherWarnings = (series: Series): number =>
  series.warnings.filter(({ code, severity }) => severity !== 'info' && code !== 'unregistered' && code !== 'contrast_unknown').length;

export const seriesGeometry = (series: Series): string => `${series.dims.join(' × ')}, ${series.spacing.map((mm) => mm.toFixed(2)).join(' × ')} mm`;

export function SeriesList({ item, mayEdit, series, onRegister }: CaseTabProps & { series: Series[]; onRegister: (moving: Series) => void }) {
  return (
    <ul className="border-t border-line">
      {series.map((entry) => <SeriesRow key={entry.id} item={item} series={entry} all={series} mayEdit={mayEdit} onRegister={() => onRegister(entry)} />)}
    </ul>
  );
}

function SeriesRow({ item, series, all, mayEdit, onRegister }: { item: Case; series: Series; all: Series[]; mayEdit: boolean; onRegister: () => void }) {
  const [open, setOpen] = useState(false);
  const { busy, run } = useDownload();
  const isReference = item.reference_series_id === series.id;
  const several = all.length > 1;
  const warnings = furtherWarnings(series);
  const name = describeSeries(series);
  const origin = seriesOrigin(series, all);

  const makeReference = async () => {
    try {
      const saved = await api.cases.update(item.id, { reference_series_id: series.id });
      setResource<Case>(queries.case(item.id).key, () => saved);
      toast.success('Reference series changed', { description: name });
      void refreshResources(`/cases/${item.id}/`);
    } catch (cause) {
      toast.error('The reference series was not changed', cause);
    }
  };

  const moved = isMoved(series);
  const volume = (name: string, format: 'nifti' | 'nrrd') => ({
    label: moved ? `${name} (ZIP)` : name,
    description: moved ? 'As scanned, with its position in the case in a second file' : undefined,
    icon: <Download size={15} aria-hidden />,
    onSelect: () => void run(format, () => api.series.download(series.id, format)),
  });
  const items: MenuItem[] = [
    { label: 'Use as reference', icon: <LocateFixed size={15} aria-hidden />, disabled: !mayEdit || isReference, onSelect: () => void makeReference() },
    { label: isReference ? 'Register another series to this one' : 'Register to another series', icon: <Spline size={15} aria-hidden />, disabled: !mayEdit || !several, onSelect: onRegister },
    { kind: 'separator' },
    ...downloads(item, [
      volume('NIfTI volume', 'nifti'),
      volume('NRRD volume', 'nrrd'),
      { label: 'Original files (ZIP)', icon: <Download size={15} aria-hidden />, disabled: series.source_format === 'derived', onSelect: () => void run('original', () => api.series.download(series.id, 'original')) },
    ]),
    { kind: 'separator' },
    { label: 'Delete series', icon: <Trash2 size={15} aria-hidden />, danger: true, disabled: !mayEdit, onSelect: () => void deleteSeries(series) },
  ];

  return (
    <li className="border-b border-line py-3">
      <div className="flex items-start gap-4">
        <button type="button" onClick={() => setOpen(!open)} aria-expanded={open} aria-label={`Details of ${name}`} className="shrink-0 overflow-hidden rounded-md bg-black">
          <img src={api.series.thumbnailUrl(series.id)} alt="" loading="lazy" className="size-[4.5rem] object-contain" />
        </button>
        <div className="min-w-0 flex-1 md:grid md:grid-cols-[minmax(0,1.2fr)_minmax(0,1fr)] md:gap-6">
          <div className="min-w-0">
            <h3 className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <button type="button" className="inline-flex min-w-0 items-center gap-1 text-left font-medium hover:underline" onClick={() => setOpen(!open)} aria-expanded={open}>
                <ChevronRight size={14} aria-hidden className={clsx('shrink-0 text-faint transition-transform', open && 'rotate-90')} />
                {seriesKind(series)}
              </button>
              {isReference && <Badge tone="accent">Reference</Badge>}
              {warnings > 0 && <Badge tone="warn">{plural(warnings, 'warning')}</Badge>}
            </h3>
            <p className="truncate pl-[18px] text-[13px] text-dim" title={series.description}>{series.description || 'No description'}</p>
            {origin && <p className="truncate pl-[18px] text-[13px] text-dim" title={origin}>{origin}</p>}
            {!open && remarksOn(series).map(({ text, urgent }) => (
              <button key={text} type="button" className={clsx('block pl-[18px] text-left text-[13px] hover:underline', urgent ? 'text-warn' : 'text-dim')} onClick={() => setOpen(true)}>{text}</button>
            ))}
          </div>
          <div className="text-[13px] text-dim max-md:mt-1 max-md:pl-[18px]">
            <p>{[modalityLabel[series.modality], sourceFormatLabel[series.source_format], planeLabel[series.acquisition_plane], describeFrames(series)].filter(Boolean).join(', ')}</p>
            <p className="num text-xs leading-5">{seriesGeometry(series)}</p>
            <p>{series.num_files > 0 && `${plural(series.num_files, 'file')}, `}{formatBytes(series.stored_bytes)} stored</p>
          </div>
        </div>
        {busy ? <span className="flex size-8 items-center justify-center text-dim"><Spinner label="Preparing the download" /></span> : <Menu align="end" trigger={<IconButton label={`Actions for ${name}`}><MoreVertical size={16} aria-hidden /></IconButton>} items={items} />}
      </div>
      {open && <SeriesDetails key={series.id} series={series} mayEdit={mayEdit} onRegister={needsRegistration(series) && mayEdit && several ? onRegister : undefined} />}
    </li>
  );
}

function explainSequence(series: Series): string {
  if (series.sequence_source === 'user') return 'Set by hand.';
  if (series.sequence_source === 'header') return 'Taken from the file header.';
  return warningOf(series, 'contrast_taken_over')
    ? 'Taken from the file header. Contrast agent is stated by another series of the same acquisition.'
    : 'A guess, because the file does not say it clearly. Correct it if it is wrong: automatic segmentation chooses its method by the sequence.';
}

function SeriesDetails({ series, mayEdit, onRegister }: { series: Series; mayEdit: boolean; onRegister?: () => void }) {
  const [description, setDescription] = useState(series.description);
  const [saving, setSaving] = useState(false);
  const save = async (change: { sequence?: Sequence; description?: string }) => {
    setSaving(true);
    try {
      replaceSeries(await api.series.update(series.id, change));
      toast.success(change.sequence ? 'Sequence corrected' : 'Description saved');
      if (change.sequence) void refreshResources(queries.capabilities(series.id).key);
    } catch (cause) {
      toast.error('The change was not saved', cause);
    } finally {
      setSaving(false);
    }
  };
  return (
    <div className="mt-3 grid grid-cols-1 gap-x-6 gap-y-5 md:pl-[5.5rem] md:pr-12 xl:grid-cols-[minmax(0,1.2fr)_minmax(0,1fr)]">
      <div className="space-y-4">
        {series.warnings.length > 0 && <WarningList warnings={series.warnings} />}
        {onRegister && <Button size="sm" onClick={onRegister}>Register this series</Button>}
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <SelectField label="Sequence" value={series.sequence} disabled={!mayEdit || saving} onChange={(value) => void save({ sequence: value as Sequence })} options={sequenceOptions} hint={explainSequence(series)} />
          <form onSubmit={(event) => { event.preventDefault(); void save({ description: description.trim() }); }}>
            <TextField label="Description" value={description} disabled={!mayEdit} maxLength={200} onChange={(event) => setDescription(event.target.value)} />
            {description.trim() !== series.description && <Button type="submit" size="sm" className="mt-2" loading={saving}>Save description</Button>}
          </form>
        </div>
      </div>
      <dl className="grid grid-cols-2 content-start gap-x-6 gap-y-2.5 sm:grid-cols-3">
        <Fact label="Intensity"><span className="num text-xs">{describeRange(series)}</span></Fact>
        <Fact label="Stored as"><span className="num text-xs">{series.dtype}</span></Fact>
        <Fact label="Identifying fields">{series.deidentified ? 'Removed' : 'Not removed'}</Fact>
        <Fact label="Imported">{formatDateTime(series.created_at)}</Fact>
        {describeMetadata(series.metadata).map(({ key, label, text }) => <Fact key={key} label={label}><span className="line-clamp-3" title={text}>{text}</span></Fact>)}
      </dl>
    </div>
  );
}

async function deleteSeries(series: Series): Promise<void> {
  const name = describeSeries(series);
  const drawn = peekResource<Segmentation[]>(queries.segmentations(series.case_id).key)?.filter((entry) => entry.series_id === series.id).length ?? 0;
  const ok = await confirm({
    title: 'Delete this series?',
    danger: true,
    confirmLabel: drawn ? 'Delete with segmentations' : 'Delete series',
    body: <>{name} and its original files are removed from the case{drawn > 0 && <>, together with <span className="font-medium text-text">{plural(drawn, 'segmentation')}</span> and the models made from {drawn === 1 ? 'it' : 'them'}</>}. This cannot be undone.</>,
  });
  if (!ok) return;
  const remove = async (cascade: boolean) => {
    await api.series.remove(series.id, cascade);
    setResource<Series[]>(queries.series(series.case_id).key, (list) => list.filter((entry) => entry.id !== series.id));
    void refreshResources(`/cases/${series.case_id}`, '/cases?', '/cases/facets', '/account/storage');
    toast.success('Series deleted', { description: name });
  };
  try {
    await remove(drawn > 0);
  } catch (cause) {
    // Somebody may have segmented it in the meantime, so the first question was incomplete.
    if (cause instanceof ApiError && cause.code === 'in_use') {
      const again = await confirm({ title: 'Delete its segmentations as well?', body: cause.message, confirmLabel: 'Delete everything', danger: true });
      if (!again) return;
      try {
        await remove(true);
        return;
      } catch (second) {
        toast.error('The series was not deleted', second);
        return;
      }
    }
    toast.error('The series was not deleted', cause);
  }
}
