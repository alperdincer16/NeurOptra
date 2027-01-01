/**
 * Test support: a server for segmentations that answers as backend/neuroptra/api/segmentations.py
 * does, with delays and faults that a test chooses.
 */
import { ApiError } from '@/lib/api/client';
import type { Segmentation, Series, Vec3 } from '@/lib/api/types';
import { voxelVolumeMl } from '@/lib/masks/measure';
import type { Box } from '../engine/mask-volume';

export const network = (): ApiError => new ApiError(0, 'network_error', 'The server cannot be reached. Check the connection.');
const stale = ({ version }: Segmentation): ApiError => new ApiError(409, 'version_conflict', 'Somebody else changed this segmentation in the meantime.', [], { detail: '', code: 'version_conflict', current_version: version });
const missing = (): ApiError => new ApiError(404, 'not_found', 'This segmentation does not exist, or you do not have access to it.');
export const same = (a: Uint8Array, b: Uint8Array): boolean => a.length === b.length && a.every((v, i) => v === b[i]);
export const count = (mask: Uint8Array): number => mask.reduce((n, v) => n + v, 0);
export const box = (min: Vec3, max: Vec3): Box => ({ min, max });
/** A mask with the voxels of some boxes set. */
export function filled(dims: Vec3, ...boxes: Box[]): Uint8Array {
  const mask = new Uint8Array(dims[0] * dims[1] * dims[2]);
  for (const { min, max } of boxes) for (let k = min[2]; k < max[2]; k++) for (let j = min[1]; j < max[1]; j++) for (let i = min[0]; i < max[0]; i++) mask[i + dims[0] * (j + dims[1] * k)] = 1;
  return mask;
}

type Call = 'list' | 'get' | 'mask' | 'saveMask' | 'create' | 'duplicate' | 'remove' | 'revert' | 'update' | 'versions';
export class MaskServer {
  readonly rows = new Map<string, Segmentation>();
  readonly history = new Map<string, { mask: Uint8Array; note: string | null }[]>();
  /** Every upload that arrived, with the version it was based on */
  readonly uploads: { id: string; base: number; voxels: number }[] = [];
  /** Voxels that were ever stored in each segmentation. When this program removes one, those in it are gone with it. */
  private readonly kept = new Map<string, Set<number>>();
  /** What this program deleted */
  readonly removed = new Set<string>();
  /** What others deleted. A new segmentation can name one of them as its origin. */
  private readonly dropped = new Map<string, Segmentation>();
  /** What a server answers that does not know the origin of a new segmentation */
  unknownOrigin: ApiError | null = null;
  /**
   * What happens to a request on its way there and on the way back. A test makes it wait or throw: an
   * error on the way there means that nothing arrived, one on the way back that only the answer was lost.
   */
  way: (call: Call, back: boolean, id: string) => Promise<void> | void = () => undefined;
  private made = 0;
  constructor(readonly series: Series) {}

  private async pass<T>(call: Call, id: string, work: () => T): Promise<T> {
    await this.way(call, false, id);
    const answer = work();
    await this.way(call, true, id);
    return answer;
  }
  private get voxelMl(): number {
    return voxelVolumeMl(this.series.affine, this.series.to_world);
  }
  /** Voxels that were ever stored, except where this program removed all of the segmentations that held them. What others deleted counts. */
  get stored(): Set<number> {
    return new Set([...this.kept.values()].flatMap((voxels) => [...voxels]));
  }
  private put(row: Segmentation, mask: Uint8Array): Segmentation {
    const kept = this.kept.get(row.id) ?? new Set();
    this.kept.set(row.id, kept);
    mask.forEach((v, i) => v && kept.add(i));
    const next = { ...row, voxel_count: count(mask), volume_ml: count(mask) * this.voxelMl };
    this.rows.set(row.id, next);
    return next;
  }
  private row(id: string): Segmentation {
    const row = this.rows.get(id);
    if (!row) throw missing();
    return row;
  }

  /** A segmentation that is there from the beginning. */
  add(row: Segmentation, mask: Uint8Array = filled(this.series.dims)): Segmentation {
    this.history.set(row.id, [{ mask, note: null }]);
    return this.put({ ...row, version: 1 }, mask);
  }
  current(id: string): Uint8Array {
    return this.history.get(id)!.at(-1)!.mask;
  }
  /** A new version, as another person or another window stores it. */
  store(id: string, mask: Uint8Array, note: string | null = null): Segmentation {
    const row = this.row(id);
    this.history.get(id)!.push({ mask: mask.slice(), note });
    return this.put({ ...row, version: row.version + 1, review_status: 'unreviewed' }, mask);
  }
  /** Deleted, as by another person. */
  drop(id: string): void {
    if (this.rows.has(id)) this.dropped.set(id, this.row(id));
    this.rows.delete(id);
    this.history.delete(id);
  }

  readonly routes = {
    list: () => this.pass('list', '', () => [...this.rows.values()]),
    get: (id: string) => this.pass('get', id, () => this.row(id)),
    mask: (id: string, version?: number) => this.pass('mask', id, () => {
      const row = this.row(id);
      return this.history.get(id)![(version ?? row.version) - 1].mask.slice();
    }),
    saveMask: (id: string, mask: Uint8Array, base: number, note?: string) => this.pass('saveMask', id, () => {
      this.uploads.push({ id, base, voxels: count(mask) });
      if (!Number.isInteger(base) || base < 1) throw new ApiError(422, 'validation_error', 'Input should be greater than or equal to 1');
      const row = this.row(id);
      if (row.version !== base) throw stale(row);
      return same(mask, this.current(id)) ? row : this.store(id, mask, note);
    }),
    create: (_caseId: string, { origin_id, ...body }: { series_id: string; name: string; structure: string; color?: string; origin_id?: string }) => this.pass('create', '', () => {
      if (origin_id && this.unknownOrigin) throw this.unknownOrigin;
      const { method = 'manual', limitations = [] } = (origin_id && this.dropped.get(origin_id)) || {};
      const row = { case_id: 'case', method, review_status: 'unreviewed', mesh_id: null, mesh_outdated: false, limitations, color: '#ffffff', ...body, id: `made${++this.made}` };
      return this.add(row as unknown as Segmentation);
    }),
    duplicate: (id: string) => this.pass('duplicate', id, () => {
      const row = this.row(id);
      const versions = this.history.get(id)!;
      const kept = versions.length > 1 ? [versions[0], versions.at(-1)!] : [versions[0]];
      const copy = { ...row, id: `copy${++this.made}`, name: `${row.name} (copy)`, review_status: 'unreviewed' as const, version: kept.length };
      this.history.set(copy.id, kept.map(({ mask }) => ({ mask, note: null })));
      return this.put(copy, kept.at(-1)!.mask);
    }),
    remove: (id: string, version?: number) => this.pass('remove', id, () => {
      const row = this.row(id);
      if (version !== undefined && version !== row.version) throw stale(row);
      this.drop(id);
      this.kept.delete(id);
      this.removed.add(id);
    }),
    revert: (id: string, version: number) => this.pass('revert', id, () => {
      const row = this.row(id);
      const { mask } = this.history.get(id)![version - 1];
      return same(mask, this.current(id)) ? row : this.store(id, mask, `Restored version ${version}`);
    }),
    update: (id: string, body: Partial<Segmentation>) => this.pass('update', id, () => {
      const row = { ...this.row(id), ...body };
      this.rows.set(id, row);
      return row;
    }),
    versions: (id: string) => this.pass('versions', id, () => this.history.get(id)!.map(({ mask, note }, i) => ({ version: i + 1, note, voxel_count: count(mask), volume_ml: count(mask) * this.voxelMl, created_at: '2026-01-05T08:00:00Z' })).reverse()),
  };
}
