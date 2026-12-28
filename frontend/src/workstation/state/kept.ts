/** What a distance says of itself once it is kept in a step, and whether the step still shows what it was taken on. */
import type { Measurement, PlanStage } from '@/lib/api/types';
import { formatCount } from '@/lib/format';
import { IDENTITY } from '@/lib/vec';
import { findMesh } from './case';

/** Inferred from an atlas or a geometric rule, not seen in the images */
export const isEstimated = (meshId: string): boolean => findMesh(meshId)?.source_method === 'estimated';

/** Reports and exports show no more of a label. */
const LABEL_LENGTH = 200;

/**
 * The label that a distance is kept with. The panel it comes from is not there where it is read
 * later, in a report or a table, so what limits the figure stands in brackets behind its name.
 * Long names are shortened, never that.
 */
export function keptLabel(name: string, { estimated, open, passing, fibers }: { estimated: boolean; open: boolean; passing?: string; fibers?: { total: number; inFile: number } }): string {
  const limits = [
    estimated && 'estimated structure',
    open && 'open surface',
    passing,
    fibers && fibers.inFile > fibers.total && `${formatCount(fibers.total)} of ${formatCount(fibers.inFile)} fibers analyzed`,
  ].filter(Boolean).join('; ');
  const end = limits && ` (${limits})`;
  const room = LABEL_LENGTH - end.length;
  return (name.length > room ? `${name.slice(0, room - 1)}…` : name) + end;
}

/**
 * Whether a step shows the surfaces that a distance was taken on, and where they lay then. This is
 * the rule by which reports and tables mark a distance as out of date (`_changed_since` in
 * plan_content.py), whatever the figure is by now. One that was kept before their places were
 * stored holds only while none of them is moved.
 */
export function onSameSurfaces({ mesh_version_ids: versions, mesh_transforms: places }: Pick<Measurement, 'mesh_version_ids' | 'mesh_transforms'>, { objects }: Pick<PlanStage, 'objects'>): boolean {
  const then = places?.length === versions.length ? places : versions.map(() => IDENTITY);
  return versions.every((id, i) => objects.some((o) => o.version_id === id && o.transform.every((value, k) => Math.abs(value - then[i][k]) <= 1e-6)));
}
