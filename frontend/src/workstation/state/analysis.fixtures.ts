/**
 * A workstation without a browser, for the tests of the analyses of a step: a case with a plan of
 * one step, surfaces in memory or only on the server, and fiber tracts. The functions of the
 * worker run in the calling thread.
 */
import { vi } from 'vitest';
import { api } from '@/lib/api/client';
import type { Mesh, StageObject, Tractogram, Vec3 } from '@/lib/api/types';
import { analysisOps } from '@/lib/geometry/analysis';
import type { GeometryClient } from '@/lib/geometry/client';
import { encodeMesh } from '@/lib/geometry/codec';
import { createGeometryEngine } from '@/lib/geometry/engine';
import type { MeshData } from '@/lib/geometry/mesh';
import { surgeryOps } from '@/lib/surgery/worker-ops';
import * as sessionModule from '../session';
import { resetAnalysis } from './analysis';
import { useCase } from './case';
import { changeData, changeStage, openPlan } from './plan';
import { resetTracts, useTracts, type Streamlines } from './tracts';

/**
 * The test replaces the session by this holder before anything else is loaded:
 *
 *     vi.mock('../session', async (original) => {
 *       const bench = { current: null as unknown };
 *       return { ...(await original<typeof import('../session')>()), bench, hasSession: () => bench.current !== null, session: () => bench.current };
 *     });
 */
const holder = (sessionModule as unknown as { bench: { current: unknown } }).bench;

/** Surfaces the server holds, by version */
const stored = new Map<string, MeshData>();
/** Fibers the server holds, by tract */
const storedTracts = new Map<string, Streamlines>();

/** Before every test: nothing in memory, and a server that only knows what the test gives it. */
export function resetBench(): void {
  holder.current = null;
  stored.clear();
  storedTracts.clear();
  resetAnalysis();
  resetTracts();
  vi.restoreAllMocks();
  vi.spyOn(api.meshes, 'geometry').mockImplementation(async (versionId) => {
    const mesh = stored.get(versionId);
    if (!mesh) throw new Error('The surface is not available.');
    return encodeMesh(mesh) as unknown as ArrayBuffer;
  });
  vi.spyOn(api.tractograms, 'geometry').mockImplementation(async (id) => {
    const lines = storedTracts.get(id);
    if (!lines) throw new Error('The tract is not available.');
    return encodeStreamlines(lines);
  });
}

export interface BenchSetup {
  /** Structures whose surface is on the server but not in memory, as after a reload */
  notLoaded?: string[];
  /** Structures whose surface is neither in memory nor on the server */
  gone?: string[];
  hidden?: string[];
  /** What differs from a reconstructed structure named after its key, e.g. a part made by a simulated step */
  meshes?: Record<string, Partial<Mesh>>;
  /** `loaded: false` leaves the fibers on the server; `gone` not even there. `inFile` is the number of fibers before thinning. */
  tracts?: Record<string, { lines: Streamlines; inFile?: number; loaded?: boolean; gone?: boolean }>;
}

/** The stores of images and masks, in which everything has arrived. A test replaces what it is about in `session()`. */
const IMAGES = { load: async (): Promise<unknown> => null, subscribe: () => () => undefined };
const MASKS = { load: async (): Promise<void> => undefined, arriving: (_id: string) => false, isLoaded: () => true, error: (_id: string): string | null => null };

/**
 * Opens a case with these structures in a plan of one step. The key is the id and the structure
 * of each; its version is `<id>-v1`. Vessels and the like are critical, as in a new plan.
 */
export async function openBench(parts: Record<string, MeshData>, { notLoaded = [], gone = [], hidden = [], meshes: changes = {}, tracts = {} }: BenchSetup = {}): Promise<sessionModule.MeshStore> {
  const engine = { ...createGeometryEngine(), ...surgeryOps, ...analysisOps } as unknown as GeometryClient;
  const signal = new AbortController().signal;
  const meshes = new sessionModule.MeshStore(engine, signal);
  holder.current = { geometry: engine, background: engine, meshes, signal, images: { ...IMAGES }, masks: { ...MASKS } };
  const records = Object.entries(parts).map(([id, mesh]) => ({
    id, name: id[0].toUpperCase() + id.slice(1), structure: id, group: 'anatomy', plan_id: null, origin: 'segmentation', color: '#ffffff', opacity: 1, parent_mesh_id: null,
    current_version: { id: `${id}-v1`, triangle_count: mesh.indices.length / 3 }, original_version: { id: `${id}-v1` }, left_behind_ids: [], reconstruction_ids: [`${id}-v1`], version_count: 1, ...changes[id],
  }) as unknown as Mesh);
  const tractograms = Object.entries(tracts).map(([id, tract]) => ({ id, case_id: 'case', name: id, source_format: 'trk', color: '#ffcc00', streamline_count: tract.inFile ?? tract.lines.offsets.length - 1 }) as unknown as Tractogram);
  useCase.setState({ meshes: records, tractograms, readOnly: false });
  openPlan(null, records);
  if (hidden.length) changeStage('Hide', (stage) => ({ ...stage, objects: stage.objects.map((o) => (hidden.includes(o.mesh_id) ? { ...o, visible: false } : o)) }));
  for (const [id, mesh] of Object.entries(parts)) {
    if (gone.includes(id)) continue;
    if (notLoaded.includes(id)) stored.set(`${id}-v1`, mesh);
    else await meshes.put(`${id}-v1`, mesh);
  }
  for (const [id, tract] of Object.entries(tracts)) {
    if (tract.gone) continue;
    if (tract.loaded === false) storedTracts.set(id, tract.lines);
    else useTracts.setState((s) => ({ loaded: { ...s.loaded, [id]: tract.lines } }));
  }
  return meshes;
}

/** Changes how the step shows a structure. */
export const showAs = (meshId: string, change: Partial<StageObject>): void =>
  changeStage('Change', (stage) => ({ ...stage, objects: stage.objects.map((o) => (o.mesh_id === meshId ? { ...o, ...change } : o)) }));
/** Marks exactly these structures as critical. */
export const markCritical = (meshIds: string[]): void => changeData('Mark', (data) => ({ ...data, critical_mesh_ids: meshIds }));
/** The server gets a surface that was missing. */
export const serveSurface = (versionId: string, mesh: MeshData): void => void stored.set(versionId, mesh);
/** The server gets the fibers of a tract that were missing. */
export const serveTract = (id: string, lines: Streamlines): void => void storedTracts.set(id, lines);

/** The format the server sends fibers in. */
export function encodeStreamlines({ offsets, points }: Streamlines): ArrayBuffer {
  const buffer = new ArrayBuffer(16 + offsets.byteLength + points.byteLength);
  const view = new DataView(buffer);
  [0x4e, 0x50, 0x53, 0x54].forEach((letter, i) => view.setUint8(i, letter));
  view.setUint32(4, 1, true);
  view.setUint32(8, offsets.length - 1, true);
  view.setUint32(12, points.length / 3, true);
  new Uint32Array(buffer, 16, offsets.length).set(offsets);
  new Float32Array(buffer, 16 + offsets.byteLength, points.length).set(points);
  return buffer;
}

export function streamlines(fibers: Vec3[][]): Streamlines {
  const offsets = new Uint32Array(fibers.length + 1);
  const points = new Float32Array(3 * fibers.reduce((sum, fiber) => sum + fiber.length, 0));
  let at = 0;
  fibers.forEach((fiber, s) => {
    offsets[s] = at;
    for (const point of fiber) points.set(point, 3 * at++);
  });
  offsets[fibers.length] = at;
  return { offsets, points };
}
/** A straight fiber along x with a point every `step` mm */
export const fiber = (y: number, z: number, step = 1, half = 30): Vec3[] => Array.from({ length: Math.round((2 * half) / step) + 1 }, (_, i): Vec3 => [-half + i * step, y, z]);
