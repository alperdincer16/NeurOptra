'use client';
/** The selected measurement: value, what it was measured on, and its end points. */
import { Trash2 } from 'lucide-react';
import { Badge, Datum, IconButton, Section, TextField, Tooltip } from '@/components/ui';
import type { Measurement } from '@/lib/api/types';
import { formatDateTime, formatMeasure } from '@/lib/format';
import { formatPoint } from '@/lib/vec';
import { useCase } from '../state/case';
import { changeStage, stageObjectOf } from '../state/plan';
import { setView } from '../state/view';
import { measuredOn } from '../tools/measured';

export function MeasurementPanel({ measurement: m }: { measurement: Measurement }) {
  const readOnly = useCase((s) => s.readOnly);
  const meshes = useCase((s) => s.meshes);
  // The shapes below its points when it was taken, compared with what this step shows now
  const { names, changed } = measuredOn(m.mesh_version_ids, meshes, (meshId) => stageObjectOf(meshId)?.version_id);
  return (
    <Section title="Measurement" id="ws-measurement" actions={!readOnly && <IconButton size="sm" label="Delete measurement" onClick={() => { changeStage('Delete measurement', (s) => ({ ...s, measurements: s.measurements.filter((x) => x.id !== m.id) })); setView({ selectedMeasurement: null }); }}><Trash2 size={14} /></IconButton>}>
      <p className="num text-xl font-semibold">{formatMeasure(m.value, m.unit)}</p>
      <div className="mt-1 mb-2 flex gap-1.5">
        <Tooltip title={m.basis === 'original' ? 'Original' : 'Simulated'} description={m.basis === 'original' ? 'Measured on the images or on unchanged anatomy.' : 'Measured on geometry changed by a simulated step.'}><span tabIndex={0} className="inline-flex"><Badge tone={m.basis === 'original' ? 'accent' : 'sim'}>{m.basis === 'original' ? 'Original' : 'Simulated'}</Badge></span></Tooltip>
        <Badge tone="neutral">{m.source === 'image' ? 'On the image' : 'On the model'}</Badge>
      </div>
      <TextField small aria-label="Name" placeholder="Name" disabled={readOnly} value={m.label} onChange={(e) => changeStage('Rename measurement', (s) => ({ ...s, measurements: s.measurements.map((x) => (x.id === m.id ? { ...x, label: e.target.value } : x)) }), { merge: `measure:${m.id}` })} />
      <div className="mt-2">
        {names.length > 0 && <Datum label={names.length > 1 ? 'Structures' : 'Structure'}>{names.join(', ')}</Datum>}
        {changed && <p className="text-xs text-warn">{m.mesh_version_ids.length > 1 ? 'A structure has changed since it was measured.' : 'The structure has changed since it was measured.'}</p>}
        {m.points.length > 0 && m.points.length <= 3 && m.points.map((p, i) => <Datum key={i} label={`Point ${i + 1}`}><button type="button" className="hover:text-accent" onClick={() => setView({ cursor: p })}>{formatPoint(p)}</button></Datum>)}
        <Datum label="Taken">{formatDateTime(m.created_at)}</Datum>
      </div>
    </Section>
  );
}
