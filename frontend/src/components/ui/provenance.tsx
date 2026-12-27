'use client';
/**
 * Where a structure or a number comes from. Used everywhere the interface shows anatomy, so
 * that original, automated, estimated, corrected and simulated content can never be confused.
 * Meaning is carried by the words; color only supports them.
 */
import { Tooltip } from './tooltip';
import { Badge, type Tone } from './feedback';
import type { Mesh, MeshVersion, ReviewStatus, SegmentationMethod } from '@/lib/api/types';

const methods: Record<SegmentationMethod, { label: string; tone: Tone; meaning: string }> = {
  automated: { label: 'Automated', tone: 'auto', meaning: 'Found by an algorithm in this patient’s images. Needs human review.' },
  estimated: { label: 'Estimated', tone: 'warn', meaning: 'Inferred from an atlas or a geometric rule, not directly seen in the images.' },
  manual: { label: 'Manual', tone: 'ok', meaning: 'Drawn by a person.' },
  edited: { label: 'Corrected', tone: 'ok', meaning: 'Produced by an algorithm, then corrected by a person.' },
  imported: { label: 'Imported', tone: 'neutral', meaning: 'Loaded from a file. NeurOptra did not verify how it was made.' },
};
export function MethodBadge({ method }: { method: SegmentationMethod }) {
  const m = methods[method];
  return <Tooltip title={m.label} description={m.meaning}><span className="inline-flex" tabIndex={0}><Badge tone={m.tone}>{m.label}</Badge></span></Tooltip>;
}

const reviews: Record<ReviewStatus, { label: string; tone: Tone; meaning: string }> = {
  unreviewed: { label: 'Unreviewed', tone: 'warn', meaning: 'Nobody has confirmed this against the images yet.' },
  approved: { label: 'Approved', tone: 'ok', meaning: 'A person compared this with the images and accepted it.' },
  rejected: { label: 'Rejected', tone: 'danger', meaning: 'A person judged this incorrect. Do not use it for planning.' },
};
export function ReviewBadge({ status }: { status: ReviewStatus }) {
  const r = reviews[status];
  return <Tooltip title={r.label} description={r.meaning}><span className="inline-flex" tabIndex={0}><Badge tone={r.tone}>{r.label}</Badge></span></Tooltip>;
}

const kinds: Record<MeshVersion['kind'], { label: string; tone: Tone; meaning: string }> = {
  original: { label: 'Original', tone: 'accent', meaning: 'The reconstruction exactly as derived from the images. It is never changed.' },
  edited: { label: 'Corrected', tone: 'ok', meaning: 'A person changed the reconstruction. The original is kept.' },
  simulated: { label: 'Simulated', tone: 'sim', meaning: 'Changed by a simulated surgical step. This is not the patient’s anatomy.' },
};
export function KindBadge({ kind, origin }: { kind: MeshVersion['kind']; origin?: Mesh['origin'] }) {
  const k = origin === 'imported' && kind === 'original' ? { label: 'Imported', tone: 'neutral' as Tone, meaning: methods.imported.meaning } : kinds[kind];
  return <Tooltip title={k.label} description={k.meaning}><span className="inline-flex" tabIndex={0}><Badge tone={k.tone}>{k.label}</Badge></span></Tooltip>;
}
