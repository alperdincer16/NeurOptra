'use client';
import clsx from 'clsx';
import { FileUp, FolderUp, Upload as UploadIcon } from 'lucide-react';
import { useEffect, useEffectEvent, useRef, useState } from 'react';
import { Button, SelectField, Switch, toast } from '@/components/ui';
import type { Case, Sequence, Series, UploadOptions } from '@/lib/api/types';
import { formatBytes, formatDateTime, plural } from '@/lib/format';
import { fromDrop, fromInput, looksLikeMesh, looksLikeTract, type Selection } from '@/lib/files';
import { sequenceOptions } from '@/lib/labels';
import { describeSeries, isMoved } from '@/lib/series';
import { startUpload } from '@/lib/uploads';
import { alignmentWarning } from './series-list';

/** Calls back with files dropped anywhere on the page, and says whether files are being dragged over it. */
export function useFileDrop(onFiles: (selection: Selection) => void): boolean {
  const [over, setOver] = useState(false);
  const deliver = useEffectEvent(onFiles);
  useEffect(() => {
    let depth = 0;
    const hasFiles = (event: DragEvent) => !!event.dataTransfer?.types.includes('Files');
    const enter = (event: DragEvent) => {
      if (!hasFiles(event)) return;
      depth += 1;
      setOver(true);
    };
    const leave = (event: DragEvent) => {
      if (!hasFiles(event)) return;
      depth = Math.max(0, depth - 1);
      if (!depth) setOver(false);
    };
    // Without this the browser would leave the page and open the file.
    const hover = (event: DragEvent) => hasFiles(event) && event.preventDefault();
    const drop = (event: DragEvent) => {
      if (!event.dataTransfer || !hasFiles(event)) return;
      event.preventDefault();
      depth = 0;
      setOver(false);
      fromDrop(event.dataTransfer).then(deliver, () => toast.error('The dropped files could not be read', 'Use the buttons to choose them instead.'));
    };
    window.addEventListener('dragenter', enter);
    window.addEventListener('dragleave', leave);
    window.addEventListener('dragover', hover);
    window.addEventListener('drop', drop);
    return () => {
      window.removeEventListener('dragenter', enter);
      window.removeEventListener('dragleave', leave);
      window.removeEventListener('dragover', hover);
      window.removeEventListener('drop', drop);
    };
  }, []);
  return over;
}

/** Two buttons, because browsers offer either files or one folder in a dialog. */
export function ChooseFiles({ onFiles, primary }: { onFiles: (selection: Selection) => void; primary?: boolean }) {
  const files = useRef<HTMLInputElement>(null);
  const folder = useRef<HTMLInputElement>(null);
  const take = (input: HTMLInputElement) => {
    if (input.files?.length) onFiles(fromInput(input.files));
    input.value = ''; // the same choice must be possible again
  };
  return (
    <>
      <Button variant={primary ? 'primary' : 'secondary'} icon={<FileUp size={16} aria-hidden />} onClick={() => files.current?.click()}>Choose files</Button>
      <Button icon={<FolderUp size={16} aria-hidden />} onClick={() => folder.current?.click()}>Choose folder</Button>
      <input ref={files} type="file" multiple hidden aria-hidden tabIndex={-1} onChange={(event) => take(event.currentTarget)} data-testid="upload-files" />
      <input ref={(input) => { folder.current = input; input?.setAttribute('webkitdirectory', ''); }} type="file" multiple hidden aria-hidden tabIndex={-1} onChange={(event) => take(event.currentTarget)} data-testid="upload-folder" />
    </>
  );
}

/** Takes files, shows what was found and how it will be read, then starts the upload. */
export function UploadZone({ item, series, busy }: { item: Case; series: Series[]; /** Files are on their way already */ busy: boolean }) {
  const [selection, setSelection] = useState<Selection | null>(null);
  const add = (found: Selection) => {
    if (!found.files.length) {
      toast.warn('Nothing to upload in this selection', { description: found.skipped ? 'It only contains empty or system files.' : undefined });
      return;
    }
    setSelection((current) => {
      if (!current) return found;
      const known = new Set(current.files.map(({ path, file }) => `${path}\n${file.size}`));
      return { files: [...current.files, ...found.files.filter(({ path, file }) => !known.has(`${path}\n${file.size}`))], skipped: current.skipped + found.skipped };
    });
  };
  const over = useFileDrop(add);

  if (selection) return <Review item={item} series={series} selection={selection} onAdd={add} onDone={() => setSelection(null)} over={over} />;
  const first = series.length === 0 && !busy;
  return (
    <div className={clsx('rounded-lg border border-dashed px-5 transition-colors', first ? 'py-10' : 'py-4', over ? 'border-accent bg-accent-soft' : 'border-line-strong')}>
      <div className={clsx('flex flex-wrap items-center gap-x-6 gap-y-4', first && 'flex-col text-center')}>
        <UploadIcon size={first ? 26 : 20} aria-hidden className={over ? 'text-accent' : 'text-faint'} />
        <div className={clsx('min-w-0', first ? 'max-w-xl' : 'flex-1')}>
          <p className="font-medium">{over ? 'Drop to add the files' : first ? 'Drop imaging here' : 'Drop more files here'}</p>
          <p className="mt-0.5 text-[13px] text-dim">
            {first
              ? 'DICOM files or folders, ZIP archives, NIfTI and NRRD volumes. Also surfaces (STL, OBJ, PLY, GLB), tracts (TRK, TCK) and diffusion tables (bval, bvec). Files are recognized by their content, not by their name.'
              : 'DICOM, ZIP, NIfTI, NRRD, surfaces, tracts or diffusion tables.'}
          </p>
        </div>
        <div className="flex flex-wrap justify-center gap-2"><ChooseFiles onFiles={add} primary={first} /></div>
      </div>
    </div>
  );
}

/** Chooses the images that files without an image of their own belong to. What was made in the space of a series lies where that series lies. */
function BelongsTo({ kind, series, apart, referenceId, value, onChange }: { kind: UploadOptions['kind']; series: Series[]; apart: boolean; referenceId: string | null; value: string; onChange: (id: string) => void }) {
  const names = series.map(describeSeries);
  const options = series.map((entry, i) => ({
    value: entry.id,
    label: names[i],
    // Scans of two days often have the same name
    ...(names.indexOf(names[i]) !== names.lastIndexOf(names[i]) && {
      description: `${entry.id === referenceId ? 'Reference series' : `Number ${i + 1} in the list`}, imported ${formatDateTime(entry.created_at)}`,
    }),
  }));
  if (kind === 'mask') {
    const found = { value: '', label: 'Found by its grid', description: 'The series that the file names, or one with the same voxel grid' };
    return <SelectField label="Drawn on series" value={value} onChange={onChange} placeholder={found.label} options={options.length > 1 ? [found, ...options] : options} />;
  }
  if (kind === 'activation') return <SelectField label="Belongs to series" hint="The series it was calculated from. The map lies where that series lies and moves with it. A map in DICOM format lies where its header says instead. Leave this open if the series is not in the case." value={value} onChange={onChange} options={options} />;
  return <SelectField label="Belongs to series" hint={`The series in whose space it was made. If that series was aligned with the reference series, this file is moved with it. If the series is aligned later, the file stays where it is. Upload it again then.${apart ? ' Leave this open if the series is not in the case. Nothing tells then whether the file lies in the right place.' : ''}`} value={value} onChange={onChange} options={options} />;
}

export function Review({ item, series, selection, onAdd, onDone, over }: { item: Case; series: Series[]; selection: Selection; onAdd: (selection: Selection) => void; onDone: () => void; over: boolean }) {
  const [deidentify, setDeidentify] = useState(true);
  const [kind, setKind] = useState<NonNullable<UploadOptions['kind']>>('auto');
  const [sequence, setSequence] = useState<Sequence | 'auto'>('auto');
  const [chosen, setChosen] = useState<string | null>(null);
  const [space, setSpace] = useState<NonNullable<UploadOptions['mesh_space']>>('auto');
  const [unit, setUnit] = useState<NonNullable<UploadOptions['mesh_unit']>>('mm');
  const { files, skipped } = selection;
  const bytes = files.reduce((sum, { file }) => sum + file.size, 0);
  const meshes = files.some(({ path }) => looksLikeMesh(path));
  const needsReference = kind !== 'auto';
  // Nothing is suggested for a map or a mask: with the wrong series it would lie in the wrong place without a word. So would a surface or a tract, unless all series lie in one place
  const apart = series.some((entry) => isMoved(entry) || alignmentWarning(entry));
  const open = kind === 'activation' || (kind === 'mask' && series.length > 1) || (kind === 'auto' && apart);
  const reference = chosen || (open ? '' : item.reference_series_id ?? series[0]?.id ?? '');
  // Surfaces and tracts are recognized without a word, but nothing in them says to which images they belong
  const belongsToSeries = needsReference || (series.length > 0 && files.some(({ path }) => looksLikeMesh(path) || looksLikeTract(path)));

  const start = () => {
    startUpload(item.id, files, {
      deidentify,
      kind,
      ...(sequence === 'auto' || kind !== 'auto' ? {} : { sequence }),
      ...(belongsToSeries && reference ? { reference_series_id: reference } : {}),
      ...(meshes ? { mesh_space: space, mesh_unit: unit } : {}),
    });
    onDone();
  };

  return (
    <div className={clsx('rounded-lg border bg-surface px-5 py-4', over ? 'border-accent' : 'border-line-strong')}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h3 className="font-medium">{plural(files.length, 'file')}, {formatBytes(bytes)}</h3>
          <p className="mt-0.5 truncate text-[13px] text-dim" dir="auto">{files.slice(0, 3).map(({ path }) => path).join(', ')}{files.length > 3 && ' and more'}</p>
          {skipped > 0 && <p className="text-[13px] text-faint">{plural(skipped, 'empty or system file')} left out</p>}
        </div>
        <div className="flex gap-2"><ChooseFiles onFiles={onAdd} /></div>
      </div>

      <div className="mt-4 grid grid-cols-1 gap-x-10 gap-y-5 border-t border-line pt-4 lg:grid-cols-2">
        <Switch
          checked={deidentify}
          onChange={setDeidentify}
          label="Remove identifying header fields"
          description={deidentify
            ? 'Only technical fields are kept. Names, dates, hospital numbers and free text are removed from the headers during the import, and only known technical words and a side such as L or R stay in the names of series and structures. Text burned into the images stays, and so does a face that can be reconstructed from the scan.'
            : 'The files are stored as they are, with everything their headers say about the patient.'}
        />
        <div className="grid grid-cols-1 content-start gap-4 sm:grid-cols-2">
          <SelectField
            label="Read as"
            value={kind}
            onChange={(value) => setKind(value as typeof kind)}
            options={[
              { value: 'auto', label: 'Recognize automatically' },
              { value: 'mask', label: 'Segmentation mask', description: 'A volume that marks one or more structures' },
              { value: 'activation', label: 'Activation map', description: 'Statistical map of a functional study' },
            ]}
          />
          {needsReference && !series.length && <p className="self-end text-[13px] text-warn">Upload the images this file belongs to first.</p>}
          {!needsReference && (
            <SelectField label="Sequence" hint="Only if the files do not say it, e.g. NIfTI" value={sequence} onChange={(value) => setSequence(value as Sequence | 'auto')} options={[{ value: 'auto', label: 'Recognize automatically' }, ...sequenceOptions]} />
          )}
          {belongsToSeries && series.length > 0 && <BelongsTo kind={kind} series={series} apart={apart} referenceId={item.reference_series_id} value={reference} onChange={setChosen} />}
          {meshes && (
            <>
              <SelectField label="Surface coordinates" value={space} onChange={(value) => setSpace(value as typeof space)} options={[{ value: 'auto', label: 'As stated in the file' }, { value: 'RAS', label: 'RAS', description: 'x to the right, y to the front' }, { value: 'LPS', label: 'LPS', description: 'x to the left, y to the back, as in DICOM' }]} />
              <SelectField label="Surface unit" value={unit} onChange={(value) => setUnit(value as typeof unit)} options={[{ value: 'mm', label: 'Millimeters' }, { value: 'cm', label: 'Centimeters' }, { value: 'm', label: 'Meters' }]} />
            </>
          )}
        </div>
      </div>

      <div className="mt-5 flex justify-end gap-2">
        <Button onClick={onDone}>Cancel</Button>
        <Button variant="primary" onClick={start} disabled={needsReference && !series.length}>Start upload</Button>
      </div>
    </div>
  );
}
