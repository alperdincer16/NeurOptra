'use client';
import clsx from 'clsx';
import { ChevronRight, Download, LocateFixed, MoreVertical, Spline, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { Badge, Button, confirm, IconButton, Menu, SelectField, Spinner, TextField, toast, type MenuItem } from '@/components/ui';
import { api, ApiError } from '@/lib/api/client';
import type { Case, Segmentation, Sequence, Series } from '@/lib/api/types';
import { formatBytes, formatCount, formatDateTime, plural } from '@/lib/format';
import { modalityLabel, planeLabel, sequenceLabel, sequenceOptions, sourceFormatLabel } from '@/lib/labels';
import { describeMetadata } from '@/lib/metadata';
import { queries } from '@/lib/queries';
import { peekResource, refreshResources, setResource } from '@/lib/resource';
import { useDownload } from '@/lib/use-download';
import { Fact, WarningList, type CaseTabProps } from './parts';
import { describeSeries } from './upload-zone';

const replaceSeries = (saved: Series) => setResource<Series[]>(queries.series(saved.case_id).key, (list) => list.map((entry) => (entry.id === saved.id ? saved : entry)));

/** What the server says about a series whose position relative to the reference series is not known. */
export const alignmentWarning = (series: Series) => series.warnings.find((warning) => warning.code === 'unregistered');

export const seriesGeometry = (series: Series): string => `${series.dims.join(' × ')}, ${series.spacing.map((mm) => mm.toFixed(2)).join(' × ')} mm`;

export function SeriesList({ item, mayEdit, series, onRegister }: CaseTabProps & { series: Series[]; onRegister: (moving: Series) => void }) {
  return (
    <ul className="border-t border-line">
      {series.map((entry) => <SeriesRow key={entry.id} item={item} series={entry} mayEdit={mayEdit} several={series.length > 1} onRegister={() => onRegister(entry)} />)}
    </ul>
  );
}

function SeriesRow({ item, series, mayEdit, several, onRegister }: { item: Case; series: Series; mayEdit: boolean; several: boolean; onRegister: () => void }) {
  const [open, setOpen] = useState(false);
  const { busy, run } = useDownload();
  const isReference = item.reference_series_id === series.id;
  const unaligned = alignmentWarning(series);
  const notes = series.warnings.filter((warning) => warning.severity !== 'info' && warning !== unaligned).length;
  const name = describeSeries(series);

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

  const items: MenuItem[] = [
    { label: 'Use as reference', icon: <LocateFixed size={15} aria-hidden />, disabled: !mayEdit || isReference, onSelect: () => void makeReference() },
    { label: isReference ? 'Register another series to this one' : 'Register to another series', icon: <Spline size={15} aria-hidden />, disabled: !mayEdit || !several, onSelect: onRegister },
    { kind: 'separator' },
    { kind: 'label', label: 'Download' },
    { label: 'NIfTI volume', icon: <Download size={15} aria-hidden />, onSelect: () => void run('nifti', () => api.series.download(series.id, 'nifti')) },
    { label: 'NRRD volume', icon: <Download size={15} aria-hidden />, onSelect: () => void run('nrrd', () => api.series.download(series.id, 'nrrd')) },
    { label: 'Original files (ZIP)', icon: <Download size={15} aria-hidden />, disabled: series.source_format === 'derived', onSelect: () => void run('original', () => api.series.download(series.id, 'original')) },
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
                {sequenceLabel[series.sequence]}
              </button>
              {isReference && <Badge tone="accent">Reference</Badge>}
              {series.derived_from && <Badge tone="neutral">Derived</Badge>}
              {notes > 0 && <Badge tone="warn">{plural(notes, 'warning')}</Badge>}
            </h3>
            <p className="truncate pl-[18px] text-[13px] text-dim" title={series.description}>{series.description || 'No description'}</p>
            {series.sequence_source === 'inferred' && !open && (
              <button type="button" className="block pl-[18px] text-left text-[13px] text-warn hover:underline" onClick={() => setOpen(true)}>Sequence was guessed from the image. Check it.</button>
            )}
            {unaligned && !open && (
              <button type="button" className="block pl-[18px] text-left text-[13px] text-warn hover:underline" onClick={() => setOpen(true)}>
                {unaligned.severity === 'info' ? 'Alignment with the reference series is unknown.' : 'Not aligned with the reference series.'}
              </button>
            )}
          </div>
          <div className="text-[13px] text-dim max-md:mt-1 max-md:pl-[18px]">
            <p>{modalityLabel[series.modality]}, {sourceFormatLabel[series.source_format]}, {planeLabel[series.acquisition_plane]}{series.frames > 1 && `, ${series.frames} time points`}</p>
            <p className="num text-xs leading-5">{seriesGeometry(series)}</p>
            <p>{series.num_files > 0 && `${plural(series.num_files, 'file')}, `}{formatBytes(series.size_bytes)}</p>
          </div>
        </div>
        {busy ? <span className="flex size-8 items-center justify-center text-dim"><Spinner label="Preparing the download" /></span> : <Menu align="end" trigger={<IconButton label={`Actions for ${name}`}><MoreVertical size={16} aria-hidden /></IconButton>} items={items} />}
      </div>
      {open && <SeriesDetails key={series.id} series={series} mayEdit={mayEdit} onRegister={unaligned && mayEdit && several ? onRegister : undefined} />}
    </li>
  );
}

const sourceText: Record<Series['sequence_source'], string> = {
  header: 'Taken from the file header.',
  inferred: 'Guessed from the image. Correct it if it is wrong: automatic segmentation chooses its method by the sequence.',
  user: 'Set by hand.',
};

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
          <SelectField label="Sequence" value={series.sequence} disabled={!mayEdit || saving} onChange={(value) => void save({ sequence: value as Sequence })} options={sequenceOptions} hint={sourceText[series.sequence_source]} />
          <form onSubmit={(event) => { event.preventDefault(); void save({ description: description.trim() }); }}>
            <TextField label="Description" value={description} disabled={!mayEdit} maxLength={200} onChange={(event) => setDescription(event.target.value)} />
            {description.trim() !== series.description && <Button type="submit" size="sm" className="mt-2" loading={saving}>Save description</Button>}
          </form>
        </div>
      </div>
      <dl className="grid grid-cols-2 content-start gap-x-6 gap-y-2.5 sm:grid-cols-3">
        <Fact label="Intensity"><span className="num text-xs">{formatCount(Math.round(series.intensity.min))} to {formatCount(Math.round(series.intensity.max))}{series.unit && ` ${series.unit}`}</span></Fact>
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
