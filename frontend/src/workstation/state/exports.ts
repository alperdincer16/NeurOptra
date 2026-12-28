/** Files made from the case. Models, masks and reports come from the server; pictures and videos are made here and reported to its audit log. */
import { api, saveFile } from '@/lib/api/client';
import type { CameraState, MeshVersion, PlanStage, ReportRequest, StageObject } from '@/lib/api/types';
import { isIdentity } from '@/lib/vec';
import { openingCamera, preloadStages } from '../timeline/player';
import { drawCaption, recordVideo, showsSimulation, type VideoSpec } from '../timeline/recorder';
import { mainScene, scenePanes, slicePanes } from '../views/panes';
import { SCENE_BACKGROUND } from '../views/scene-pane';
import { releaseStills, stillCanvas } from '../views/still';
import { caseId, findMesh, useCase } from './case';
import { baseVersion } from './operations';
import { currentStage, isSimulated, localVersions, planData, usePlan } from './plan';
import { ensureStored } from './sync';
import { SLICE_KINDS, view } from './view';

const slug = (text: string) => text.normalize('NFKD').replace(/[^\w-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'neuroptra';
const fileName = (what: string, extension: string) => `${slug(useCase.getState().case?.case_identifier ?? '')}_${slug(what)}.${extension}`;

export type ModelFormat = 'stl' | 'obj' | 'ply' | 'glb';
export interface ModelExport { source: 'step' | 'original'; meshIds: string[]; format: ModelFormat; space: 'RAS' | 'LPS'; combined: boolean }

/** A structure of an export: the shape that goes into the file, and what kind of shape that is. */
export interface ExportItem { id: string; name: string; color: string; visible: boolean; version: string; kind: MeshVersion['kind'] }
/**
 * "As reconstructed" is the reconstruction the plan works with: the one its first step shows and
 * its volumes are measured on, corrections by a person included. The first surface of a structure
 * is kept as well; the case page exports it.
 */
function exportItem(source: ModelExport['source'], object: StageObject): ExportItem | null {
  const mesh = findMesh(object.mesh_id);
  if (!mesh || (source === 'original' && mesh.origin === 'simulation')) return null;
  const version = source === 'step' ? object.version_id : (baseVersion(mesh.id) ?? mesh.current_version.id);
  const kind = source === 'step' && isSimulated(object) ? 'simulated' : version === mesh.original_version.id ? 'original' : 'edited';
  return { id: mesh.id, name: mesh.name, color: object.color, visible: object.visible, version, kind };
}
/** Structures that can be exported: as this step shows them, or as they were reconstructed. */
export const exportable = (source: ModelExport['source'], stage: PlanStage): ExportItem[] => stage.objects.flatMap((object) => exportItem(source, object) ?? []);

export async function exportModels(spec: ModelExport): Promise<void> {
  // Ids of new structures change when they are stored.
  const wanted = spec.meshIds.map((id) => currentStage().objects.findIndex((o) => o.mesh_id === id)).filter((i) => i >= 0);
  // The server has to know every shape it is asked for: the step as it is shown, or a correction made since the last save.
  const unsaved = wanted.some((i) => localVersions.has(exportItem(spec.source, currentStage().objects[i])?.version ?? ''));
  if (spec.source === 'step' || unsaved) await ensureStored();
  const { objects } = currentStage();
  const items = wanted.flatMap((i) => {
    const object = objects[i];
    const item = exportItem(spec.source, object);
    if (!item) return [];
    return [{
      mesh_version_id: item.version, name: item.name, color: item.color,
      ...(spec.source === 'step' && !isIdentity(object.transform) ? { transform: object.transform } : {}),
    }];
  });
  saveFile(await api.exports.models(caseId(), { items, format: spec.format, space: spec.space, combined: spec.combined }));
}
export async function exportMasks(ids: string[], format: 'nifti' | 'nrrd' | 'dicom-seg', combined: boolean): Promise<void> {
  saveFile(await api.exports.segmentations(caseId(), { segmentation_ids: ids, format, combined }));
}

// --------------------------------------------------------------- pictures

const toBlob = (canvas: HTMLCanvasElement): Promise<Blob> =>
  new Promise((resolve, reject) => canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('The picture is too large for this browser.'))), 'image/png'));

type ExportRecord = NonNullable<Parameters<typeof api.exports.log>[2]>;
/**
 * What the audit trail learns about a picture or a video made in this browser: what it shows, its
 * size, and the plan and step it was made from. Names are free text and stay here.
 */
function exportRecord(content: ExportRecord['content'], size: { width: number; height: number }, stages: PlanStage[]): ExportRecord {
  // A plan that was never saved is not known to the server.
  const planId = usePlan.getState().meta.id;
  return {
    content, width: size.width, height: size.height,
    ...(planId ? { plan_id: planId } : {}),
    // A video of the plan runs through all of its steps; everything else shows one.
    ...(content === 'plan' ? { steps: stages.length } : { stage_id: stages[0].id }),
  };
}

export interface PictureSpec { what: '3d' | 'panes'; width: number; height: number; background: string; marks: boolean }
export async function exportPicture(spec: PictureSpec): Promise<void> {
  const stage = currentStage();
  const canvas = spec.what === 'panes' ? panesPicture() : await scenePicture(spec, stage);
  drawCaption(canvas.getContext('2d')!, canvas.width, canvas.height, '', showsSimulation(stage));
  const blob = await toBlob(canvas);
  // What cannot be logged is not handed out.
  await api.exports.log(caseId(), 'screenshot', exportRecord(spec.what, canvas, [stage]));
  saveFile({ blob, filename: fileName(stage.name, 'png') });
}
async function scenePicture(spec: PictureSpec, stage: PlanStage): Promise<HTMLCanvasElement> {
  await preloadStages([stage]);
  const { isolated } = view();
  const canvas = stillCanvas({
    stage, objects: isolated ? stage.objects.filter((o) => isolated.includes(o.mesh_id)) : stage.objects, camera: mainScene()?.camera() ?? view().camera ?? stage.camera,
    width: spec.width, height: spec.height, background: spec.background, marks: spec.marks,
  });
  releaseStills();
  return canvas;
}
/** All panes in their present arrangement, in the resolution of the screen. */
function panesPicture(): HTMLCanvasElement {
  const boxes = [...slicePanes, ...scenePanes].map((pane) => ({ pane, box: pane.element.getBoundingClientRect() })).filter(({ box }) => box.width > 0);
  if (!boxes.length) throw new Error('No pane is visible.');
  const left = Math.min(...boxes.map(({ box }) => box.left));
  const top = Math.min(...boxes.map(({ box }) => box.top));
  const ratio = boxes[0].pane.pixelRatio;
  const canvas = document.createElement('canvas');
  canvas.width = Math.round((Math.max(...boxes.map(({ box }) => box.right)) - left) * ratio);
  const height = Math.round((Math.max(...boxes.map(({ box }) => box.bottom)) - top) * ratio);
  const strip = Math.round(30 * ratio);
  canvas.height = height + strip;
  const ctx = canvas.getContext('2d')!;
  ctx.fillStyle = '#223049';
  ctx.fillRect(0, 0, canvas.width, height);
  ctx.fillStyle = SCENE_BACKGROUND;
  ctx.fillRect(0, height, canvas.width, strip);
  for (const { pane, box } of boxes) ctx.drawImage(pane.snapshot(), Math.round((box.left - left) * ratio), Math.round((box.top - top) * ratio));
  return canvas;
}

export async function exportVideo(spec: Omit<VideoSpec, 'stages' | 'camera'>, onProgress: (fraction: number) => void, signal: AbortSignal): Promise<void> {
  const stages = spec.kind === 'turn' ? [currentStage()] : planData().stages;
  await preloadStages(stages);
  signal.throwIfAborted();
  const { blob, extension } = await recordVideo({ ...spec, stages, camera: mainScene()?.camera() ?? view().camera }, onProgress, signal);
  const name = spec.kind === 'turn' ? currentStage().name : usePlan.getState().meta.name;
  await api.exports.log(caseId(), 'video', exportRecord(spec.kind, spec, stages));
  saveFile({ blob, filename: fileName(name, extension) });
}

// ---------------------------------------------------------------- reports

export interface ReportSpec { format: 'pdf' | 'pptx'; stageIds: string[]; slices: boolean; sections: string[]; notes: string }
export const REPORT_SECTIONS: { key: string; label: string }[] = [
  { key: 'summary', label: 'Key figures' },
  { key: 'stages', label: 'Steps with pictures' },
  { key: 'trajectories', label: 'Trajectories' },
  { key: 'measurements', label: 'Measurements' },
  { key: 'structures', label: 'Structures and how they were made' },
  { key: 'imaging', label: 'Images used' },
];

export async function exportReport(spec: ReportSpec, onProgress: (fraction: number) => void): Promise<void> {
  const planId = await ensureStored();
  const { stages } = planData();
  const chosen = stages.filter((s) => spec.stageIds.includes(s.id));
  await preloadStages(chosen);
  const fallback: CameraState | null = openingCamera(stages) ?? mainScene()?.camera() ?? view().camera;
  const images: ReportRequest['images'] = [];
  for (const [i, stage] of chosen.entries()) {
    const canvas = stillCanvas({ stage, camera: stage.camera ?? fallback, width: 1500, height: 1000, background: '#ffffff', marks: true });
    images.push({ stage_id: stage.id, caption: stage.name, png: await base64(await toBlob(canvas)) });
    onProgress((0.8 * (i + 1)) / chosen.length);
  }
  releaseStills();
  if (spec.slices) {
    for (const kind of SLICE_KINDS) {
      const pane = [...slicePanes].find((p) => p.kind === kind);
      if (pane) images.push({ stage_id: null, caption: `${kind[0].toUpperCase()}${kind.slice(1)} slice through the crosshair`, png: await base64(await toBlob(pane.snapshot())) });
    }
  }
  const request: ReportRequest = { images, sections: [...spec.sections, 'notes', 'limitations'], notes: spec.notes.trim() || undefined };
  saveFile(await (spec.format === 'pdf' ? api.plans.report(planId, request) : api.plans.presentation(planId, request)));
}
export async function exportMeasurements(): Promise<void> {
  saveFile(await api.plans.measurementsCsv(await ensureStored()));
}
const base64 = (blob: Blob): Promise<string> =>
  new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve((reader.result as string).split(',')[1]);
    reader.onerror = () => reject(reader.error ?? new Error('The picture could not be read.'));
    reader.readAsDataURL(blob);
  });
