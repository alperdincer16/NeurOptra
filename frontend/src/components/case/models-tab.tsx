'use client';
import clsx from 'clsx';
import { Box, ChevronRight, Download, Lock, MoreVertical, Pencil, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { archivedReason } from '@/components/cases/case-parts';
import { Badge, Button, Checkbox, confirm, Dialog, EmptyState, IconButton, KindBadge, Menu, MethodBadge, ReviewBadge, Segmented, SelectField, Switch, toast, Tooltip, type MenuItem } from '@/components/ui';
import { api, ApiError } from '@/lib/api/client';
import type { Mesh, MeshVersion, Tractogram } from '@/lib/api/types';
import { formatCount, formatMeasure, formatMm, formatPercent, formatRelative, plural } from '@/lib/format';
import { originLabel, OWNER_DELETES, OWNER_ONLY, sourceLabel } from '@/lib/labels';
import { queries } from '@/lib/queries';
import { loadResource, refreshResources, setResource, useResource, type Query } from '@/lib/resource';
import { describeSeries } from '@/lib/series';
import { useStructures } from '@/lib/structures';
import { useDownload } from '@/lib/use-download';
import { unalignedNote, whyUnaligned } from '@/workstation/state/alignment';
import { NameDialog } from './name-dialog';
import { Block, GroupedList, Loaded, PhiReminder, Swatch, type CaseTabProps } from './parts';

const replace = (saved: Mesh) => setResource<Mesh[]>(queries.meshes(saved.case_id).key, (list) => list.map((entry) => (entry.id === saved.id ? saved : entry)));

export function ModelsTab(props: CaseTabProps) {
  const { item } = props;
  const meshes = useResource(queries.meshes(item.id));
  const tractograms = useResource(queries.tractograms(item.id));
  const { data: segmentations } = useResource(queries.segmentations(item.id));
  const { data: series } = useResource(queries.series(item.id));
  // The same structure can be segmented on several series, so its name alone does not tell two models apart.
  const sourceOf = (mesh: Mesh): string => {
    if (!segmentations || !series) return '';
    const segmentation = segmentations.find((entry) => entry.id === mesh.segmentation_id);
    const images = series.find((entry) => entry.id === segmentation?.series_id);
    return images ? `From ${describeSeries(images)}` : mesh.origin === 'imported' ? 'Imported surfaces' : 'From segmentations that were deleted';
  };
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [exporting, setExporting] = useState<Mesh[] | null>(null);
  const list = meshes.data ?? [];
  const chosen = list.filter((entry) => selected.has(entry.id));
  return (
    <div>
      <Block
        title="3D models"
        description="The original reconstruction is never changed. Edits are kept as versions, and simulated surgery lives in the plans."
        actions={list.length > 0 && (
          <>
            {list.length > 1 && <Button size="sm" variant="ghost" onClick={() => setSelected(chosen.length === list.length ? new Set() : new Set(list.map((entry) => entry.id)))}>{chosen.length === list.length ? 'Select none' : 'Select all'}</Button>}
            <Button size="sm" icon={<Download size={14} aria-hidden />} onClick={() => setExporting(chosen.length ? chosen : list)}>{chosen.length ? `Export ${chosen.length} selected` : 'Export all'}</Button>
          </>
        )}
      >
        <Loaded resource={meshes} what="models">
          {(entries) => entries.length ? (
            <GroupedList entries={entries} titleOf={sourceOf}>
              {(entry) => (
                <Row
                  key={entry.id}
                  {...props}
                  mesh={entry}
                  apart={segmentations && series ? unalignedNote(entry, segmentations, series)?.description : undefined}
                  selected={selected.has(entry.id)}
                  onSelect={(on) => setSelected((current) => { const next = new Set(current); if (on) next.add(entry.id); else next.delete(entry.id); return next; })}
                  onExport={() => setExporting([entry])}
                />
              )}
            </GroupedList>
          ) : (
            <EmptyState icon={<Box size={22} aria-hidden />} title="No models yet">
              Models are built from segmentations, or imported as STL, OBJ, PLY or GLB on the Imaging tab.
            </EmptyState>
          )}
        </Loaded>
      </Block>
      {!!tractograms.data?.length && <Tractograms {...props} list={tractograms.data} />}
      <ExportDialog {...props} items={exporting} onClose={() => setExporting(null)} />
    </div>
  );
}

/** The server gives no volume for a closed surface either when more than two triangles meet at its edges. */
const volumeOf = ({ volume_ml, quality }: MeshVersion) => (volume_ml === null ? (quality.boundary_edges === 0 ? 'no volume' : 'open surface') : formatMeasure(volume_ml, 'mL'));

function Row({ item, mesh, apart, mayEdit, isOwner, selected, onSelect, onExport }: CaseTabProps & { mesh: Mesh; /** Why nothing confirms its place */ apart?: string; selected: boolean; onSelect: (on: boolean) => void; onExport: () => void }) {
  const { label } = useStructures();
  const [open, setOpen] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const current = mesh.current_version;
  // In an active case. What was reconstructed from the images can be deleted by the owner alone.
  const reserved = mesh.owner_only && !isOwner;
  const couldDelete = isOwner || (item.permission !== 'view' && mesh.origin !== 'imaging' && !reserved);
  const structure = label(mesh.structure);

  const remove = async () => {
    const ok = await confirm({
      title: 'Delete this model?',
      danger: true,
      confirmLabel: 'Delete model',
      body: `${mesh.name} is deleted for everyone, with its original${mesh.version_count > 1 ? ` and ${plural(mesh.version_count - 1, 'later version')}` : ''}. Plans that show it lose it the next time they are opened. Its files are removed after a day at the earliest, once no plan and no earlier version of a plan refers to them.${mesh.segmentation_id ? ' The segmentation it was made from stays.' : ''}`,
    });
    if (!ok) return;
    try {
      await api.meshes.remove(mesh.id);
      setResource<Mesh[]>(queries.meshes(mesh.case_id).key, (list) => list.filter((entry) => entry.id !== mesh.id));
      void refreshResources(`/cases/${mesh.case_id}`);
      toast.success('Model deleted', { description: mesh.name });
    } catch (cause) {
      toast.error('The model was not deleted', cause);
    }
  };
  const items: MenuItem[] = [
    { label: 'Export', icon: <Download size={15} aria-hidden />, onSelect: onExport },
    { label: 'Rename', icon: <Pencil size={15} aria-hidden />, disabled: !mayEdit || reserved, description: mayEdit && reserved ? OWNER_ONLY : undefined, onSelect: () => setRenaming(true) },
    { kind: 'separator' },
    { label: 'Delete model', icon: <Trash2 size={15} aria-hidden />, danger: true, disabled: !mayEdit || !couldDelete, description: couldDelete ? archivedReason(item) : !mayEdit ? undefined : reserved ? OWNER_ONLY : OWNER_DELETES, onSelect: () => void remove() },
  ];

  return (
    <li className="border-b border-line py-2.5">
      <div className="flex items-center gap-3">
        <Checkbox checked={selected} onChange={onSelect} label={<span className="sr-only">Select {mesh.name}</span>} />
        <Swatch color={mesh.color} />
        <div className="grid grid-cols-1 min-w-0 flex-1 items-center gap-x-6 gap-y-1 md:grid-cols-[minmax(0,1.2fr)_minmax(0,1fr)_minmax(0,1fr)]">
          <div className="min-w-0">
            <button type="button" aria-expanded={open} className="flex max-w-full items-center gap-1 text-left font-medium hover:underline" onClick={() => setOpen(!open)}>
              <ChevronRight size={14} aria-hidden className={clsx('shrink-0 text-faint transition-transform', open && 'rotate-90')} />
              <span className="truncate">{mesh.name}</span>
              {mesh.owner_only && <Tooltip title="Kept by the owner" description={OWNER_ONLY}><Lock size={12} className="shrink-0 text-faint" aria-label={OWNER_ONLY} /></Tooltip>}
            </button>
            <p className="truncate pl-[18px] text-[13px] text-dim">{structure !== mesh.name && structure !== mesh.group && `${structure}, `}{mesh.group}</p>
          </div>
          <div className="flex flex-wrap gap-1.5 max-md:pl-[18px]">
            <KindBadge kind={current.kind} origin={mesh.origin} />
            {mesh.origin !== 'simulation' && mesh.source_method && <MethodBadge method={mesh.source_method} onSurface />}
            {mesh.review_status && <ReviewBadge status={mesh.review_status} />}
            {apart && <Tooltip title="Not aligned" description={apart}><Badge tone="warn">Not aligned</Badge></Tooltip>}
            {mesh.outdated && <Badge tone="warn">Outdated</Badge>}
          </div>
          <p className="num text-xs text-dim max-md:pl-[18px]">
            {volumeOf(current)}, {formatMeasure(current.area_cm2, 'cm²')}, {formatCount(current.triangle_count)} triangles
          </p>
        </div>
        <Menu align="end" trigger={<IconButton label={`Actions for ${mesh.name}`}><MoreVertical size={16} aria-hidden /></IconButton>} items={items} />
      </div>
      {open && <Details mesh={mesh} mayEdit={mayEdit && !reserved} />}
      <NameDialog open={renaming} onOpenChange={setRenaming} title="Rename model" name={mesh.name} onSave={async (name) => replace(await api.meshes.update(mesh.id, { name }))} />
    </li>
  );
}

export function Details({ mesh, mayEdit }: { mesh: Mesh; mayEdit: boolean }) {
  const { original_version: original, current_version: current } = mesh;
  const changed = original.id !== current.id;
  const all: { label: string; read: (version: MeshVersion) => string }[] = [
    { label: 'Volume', read: volumeOf },
    { label: 'Surface area', read: (version) => formatMeasure(version.area_cm2, 'cm²') },
    { label: 'Triangles', read: (version) => formatCount(version.triangle_count) },
    { label: 'Closed surface', read: (version) => (version.watertight ? 'yes' : 'no') },
    { label: 'Free of defects', read: (version) => (version.manifold ? 'yes' : 'no') },
    { label: 'Size', read: (version) => version.bounds[1].map((high, axis) => (high - version.bounds[0][axis]).toFixed(0)).join(' × ') + ' mm' },
    { label: 'Largest deviation', read: (version) => (version.deviation ? formatMm(version.deviation.max_mm) : '–') },
    { label: 'Mean deviation', read: (version) => (version.deviation ? formatMm(version.deviation.mean_mm) : '–') },
    { label: 'Separate parts', read: (version) => numberIn(version, 'components', formatCount) },
    { label: 'Volume against the voxels', read: (version) => numberIn(version, 'volume_difference_percent', (percent) => (Math.abs(percent) < 0.05 ? 'equal' : `${percent > 0 ? '+' : '−'}${Math.abs(percent).toFixed(1)}%`)) },
  ];
  const rows = all.filter((row) => row.read(original) !== '–' || row.read(current) !== '–');
  return (
    <div className="mt-3 grid grid-cols-1 gap-x-10 gap-y-5 pb-2 md:pl-[3.7rem] xl:grid-cols-2">
      <div>
        <table className="w-full max-w-lg text-[13px]">
          <thead>
            <tr className="text-left text-faint">
              <th scope="col" className="pb-1 font-medium"><span className="sr-only">Measure</span></th>
              <th scope="col" className="pb-1 text-right font-medium">{mesh.origin === 'imported' ? 'Imported' : 'Original'}</th>
              {changed && <th scope="col" className="pb-1 text-right font-medium">Current</th>}
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.label} className="border-t border-line">
                <th scope="row" className="py-1 text-left font-normal text-dim">{row.label}</th>
                <td className="num py-1 text-right text-xs">{row.read(original)}</td>
                {changed && <td className="num py-1 text-right text-xs">{row.read(current)}</td>}
              </tr>
            ))}
          </tbody>
        </table>
        <p className="mt-2 text-[13px] text-dim">
          {mesh.origin === 'imaging' && mesh.source_method ? sourceLabel[mesh.source_method] : originLabel[mesh.origin]}. {original.deviation && `The original was compared with the edge of the segmented voxels, allowing ${formatMm(original.deviation.tolerance_mm)}. `}
          {changed && (current.deviation ? 'The current version was compared with the original.' : 'How far the current version is from the original was not measured.')}
          {mesh.outdated && (mesh.segmentation_id
            ? ' The segmentation was changed, or its series was moved, after this model was built. Build it again on the Segmentation tab.'
            : ` Its series was moved after this model was ${mesh.origin === 'imported' ? 'imported' : 'built'}, so it lies where the series lay before.${mesh.origin === 'imported' ? ' Import it again.' : ' Its segmentation was deleted.'}`)}
        </p>
        <Origin mesh={mesh} />
        <Findings version={current} />
      </div>
      <Versions mesh={mesh} mayEdit={mayEdit} />
    </div>
  );
}

/** How much of the voxels a person has set, who may change the model, and what its review holds for. */
function Origin({ mesh }: { mesh: Mesh }) {
  const { source_edited_fraction: share, changed_since_review: changed, reviewed_by: by, reviewed_at: at, owner_only } = mesh;
  const lines = [
    share !== null && `Of the voxels it was built from, ${share < 0.01 ? 'less than 1%' : formatPercent(share)} were changed by hand.`,
    changed && 'It was corrected after its segmentation had been reviewed. Compare it with the images in the workstation and approve it there.',
    at && `Approved in this version${by ? ` by ${by.full_name}` : ''}, ${formatRelative(at)}.`,
    owner_only && `${OWNER_ONLY} Others can still use it in their plans.`,
  ].filter(Boolean);
  return lines.length > 0 && <p className="mt-2 text-[13px] text-dim">{lines.join(' ')}</p>;
}

const numberIn = (version: MeshVersion, key: string, format: (value: number) => string): string => {
  const value = version.quality[key];
  return typeof value === 'number' ? format(value) : '–';
};

const defects: Record<string, [one: string, many: string]> = {
  boundary_edges: ['open edge', 'open edges'],
  non_manifold_edges: ['edge shared by more than two triangles', 'edges shared by more than two triangles'],
  misoriented_edges: ['edge between triangles that face different ways', 'edges between triangles that face different ways'],
  degenerate_triangles: ['collapsed triangle', 'collapsed triangles'],
  genus: ['tunnel through the surface', 'tunnels through the surface'],
};

/** What the server noticed about a surface, only where there is something to say. */
function Findings({ version }: { version: MeshVersion }) {
  const { notes } = version.quality;
  const found = Object.entries(defects)
    .map(([key, [one, many]]) => [version.quality[key], one, many] as const)
    .flatMap(([count, one, many]) => (typeof count === 'number' && count > 0 ? [plural(count, one, many)] : []));
  const lines = [...(Array.isArray(notes) ? notes.map(String) : []), ...(found.length ? [`Found in the surface: ${found.join(', ')}.`] : [])];
  if (!lines.length) return null;
  return (
    <div className="mt-3 text-[13px]">
      <p className="font-medium">Know before you use it</p>
      <ul className="mt-1 list-disc space-y-0.5 pl-4 text-dim">{lines.map((line) => <li key={line}>{line}</li>)}</ul>
    </div>
  );
}

/** Makes an earlier version current again, unless somebody else has changed the model since it was listed. */
export async function restoreVersion(mesh: Mesh, version: MeshVersion): Promise<void> {
  try {
    replace(await api.meshes.restore(mesh.id, version.id, mesh.current_version.id));
    toast.success(version.kind === 'original' ? 'Original restored' : `Version ${version.number} restored`, { description: 'The other versions are kept.' });
  } catch (cause) {
    toast.error('The version was not restored', cause);
    // Somebody else was faster: show what is current now, before anything is restored on top of it.
    if (cause instanceof ApiError && cause.code === 'version_conflict') await Promise.all([loadResource(queries.meshes(mesh.case_id), true), refreshResources(`/meshes/${mesh.id}/`)]);
  }
}

function Versions({ mesh, mayEdit }: { mesh: Mesh; mayEdit: boolean }) {
  const query: Query<MeshVersion[]> = { key: `/meshes/${mesh.id}/versions?${mesh.version_count}`, load: () => api.meshes.versions(mesh.id) };
  const versions = useResource(query);
  const [restoring, setRestoring] = useState<string | null>(null);
  const restore = async (version: MeshVersion) => {
    setRestoring(version.id);
    await restoreVersion(mesh, version);
    setRestoring(null);
  };
  return (
    <div>
      <p className="text-[13px] font-medium">Versions</p>
      <Loaded resource={versions} what="versions">
        {(list) => (
          <ul className="mt-1 text-[13px]">
            {list.map((version) => (
              <li key={version.id} className="flex items-center gap-3 border-t border-line py-1.5 first:border-t-0">
                <span className="num w-6 shrink-0 text-xs text-faint">{version.number}</span>
                <KindBadge kind={version.kind} origin={mesh.origin} />
                <span className="min-w-0 flex-1 truncate" title={version.label}>
                  {version.label}<span className="text-dim">, {volumeOf(version)}, {version.created_by?.full_name ?? 'automatic'}, {formatRelative(version.created_at)}</span>
                </span>
                {version.id === mesh.current_version.id
                  ? <Badge>Current</Badge>
                  : mayEdit && version.kind !== 'simulated' && <Button size="sm" variant="ghost" loading={restoring === version.id} disabled={restoring !== null} onClick={() => void restore(version)}>Restore</Button>}
              </li>
            ))}
          </ul>
        )}
      </Loaded>
    </div>
  );
}

function Tractograms({ item, mayEdit, list }: CaseTabProps & { list: Tractogram[] }) {
  const [renaming, setRenaming] = useState<Tractogram | null>(null);
  const key = queries.tractograms(item.id).key;
  const remove = async (tract: Tractogram) => {
    if (!(await confirm({ title: 'Delete this tractogram?', body: `${tract.name} is removed from the case. This cannot be undone.`, confirmLabel: 'Delete tractogram', danger: true }))) return;
    try {
      await api.tractograms.remove(tract.id);
      setResource<Tractogram[]>(key, (current) => current.filter((entry) => entry.id !== tract.id));
      toast.success('Tractogram deleted', { description: tract.name });
    } catch (cause) {
      toast.error('The tractogram was not deleted', cause);
    }
  };
  return (
    <Block title="Tractograms" description="Imported fiber tracts. NeurOptra shows them but does not compute them.">
      <ul className="border-t border-line">
        {list.map((tract) => (
          <li key={tract.id} className="flex items-center gap-3 border-b border-line py-2.5">
            <Swatch color={tract.color} />
            <div className="min-w-0 flex-1 sm:grid sm:grid-cols-2 sm:items-center sm:gap-6">
              <p className="truncate font-medium">{tract.name}</p>
              <p className="num text-xs text-dim">{formatCount(tract.streamline_count)} streamlines, {tract.length_mm.min.toFixed(0)} to {tract.length_mm.max.toFixed(0)} mm, {tract.source_format.toUpperCase()}</p>
              {tract.unaligned && <p className="text-[13px] text-warn">Not aligned. {whyUnaligned(tract)}</p>}
              {tract.outdated && <p className="text-[13px] text-warn">Its series was moved after the import, so it lies where the series lay before. Import it again.</p>}
            </div>
            <Menu
              align="end"
              trigger={<IconButton label={`Actions for ${tract.name}`}><MoreVertical size={16} aria-hidden /></IconButton>}
              items={[
                { label: 'Rename', icon: <Pencil size={15} aria-hidden />, disabled: !mayEdit, onSelect: () => setRenaming(tract) },
                { label: 'Delete tractogram', icon: <Trash2 size={15} aria-hidden />, danger: true, disabled: !mayEdit, onSelect: () => void remove(tract) },
              ]}
            />
          </li>
        ))}
      </ul>
      <NameDialog
        open={renaming !== null}
        onOpenChange={(open) => !open && setRenaming(null)}
        title="Rename tractogram"
        name={renaming?.name ?? ''}
        onSave={async (name) => {
          if (!renaming) return;
          const saved = await api.tractograms.update(renaming.id, { name });
          setResource<Tractogram[]>(key, (current) => current.map((entry) => (entry.id === saved.id ? saved : entry)));
        }}
      />
    </Block>
  );
}

const formats = [
  { value: 'stl', label: 'STL', description: 'For 3D printing. Shape only, no colors.' },
  { value: 'obj', label: 'OBJ', description: 'For most 3D programs, with colors in a second file' },
  { value: 'ply', label: 'PLY', description: 'For mesh processing software, with colors' },
  { value: 'glb', label: 'GLB', description: 'For presentations and viewers, with colors' },
] as const;
type Format = (typeof formats)[number]['value'];

function ExportDialog({ item, items, onClose }: CaseTabProps & { items: Mesh[] | null; onClose: () => void }) {
  const [format, setFormat] = useState<Format>('stl');
  const [space, setSpace] = useState<'RAS' | 'LPS'>('RAS');
  const [version, setVersion] = useState<'current' | 'original'>('current');
  const [combined, setCombined] = useState(false);
  const { busy, run } = useDownload();
  const list = items ?? [];
  const corrected = list.some((mesh) => mesh.current_version.id !== mesh.original_version.id);
  const open = list.filter((mesh) => !(version === 'current' ? mesh.current_version : mesh.original_version).watertight).length;

  const start = async () => {
    const done = await run('export', () => api.exports.models(item.id, {
      items: list.map((mesh) => ({ mesh_version_id: (version === 'current' ? mesh.current_version : mesh.original_version).id, name: mesh.name, color: mesh.color })),
      format,
      space: format === 'glb' ? 'RAS' : space,
      combined: combined && list.length > 1,
    }));
    if (done) onClose();
  };
  return (
    <Dialog
      open={items !== null}
      onOpenChange={(next) => !next && onClose()}
      title={list.length === 1 ? `Export ${list[0].name}` : `Export ${plural(list.length, 'model')}`}
      footer={<><Button onClick={onClose}>Cancel</Button><Button variant="primary" loading={busy !== null} onClick={() => void start()}>Export</Button></>}
    >
      <div className="space-y-4">
        <PhiReminder item={item} action="export it" />
        <SelectField label="Format" value={format} onChange={(value) => setFormat(value as Format)} options={formats.map((entry) => ({ ...entry }))} />
        {format === 'glb' ? (
          <p className="text-[13px] text-dim">The format prescribes meters and the y axis pointing up. The file contains the conversion back to patient coordinates.</p>
        ) : (
          <SelectField
            label="Coordinates"
            hint="Must match what the receiving software expects. Otherwise the model is turned by 180 degrees, and left and right are exchanged. The file states the choice; 3D Slicer reads it."
            value={space}
            onChange={(value) => setSpace(value as typeof space)}
            options={[
              { value: 'RAS', label: 'RAS, millimeters', description: 'As in NIfTI and most neuroimaging research software' },
              { value: 'LPS', label: 'LPS, millimeters', description: 'As in DICOM and software built on it' },
            ]}
          />
        )}
        {corrected && (
          <div>
            <p className="mb-1 text-[13px] font-medium">Version</p>
            <Segmented ariaLabel="Version" value={version} onChange={setVersion} options={[{ value: 'current', label: 'Current, with edits' }, { value: 'original', label: 'Original reconstruction' }]} />
          </div>
        )}
        {list.length > 1 && <Switch checked={combined} onChange={setCombined} label="One file with all models" description={!combined ? 'Each model becomes a file of its own in a ZIP archive with a list of contents.' : format === 'stl' || format === 'ply' ? `${format.toUpperCase()} holds one surface, so the models are merged and can no longer be told apart.` : 'The models stay separate objects within the file.'} />}
        {format === 'stl' && open > 0 && <p className="text-[13px] text-warn">{plural(open, 'model is', 'models are')} not closed and may not be printable.</p>}
      </div>
    </Dialog>
  );
}
