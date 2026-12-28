/** Files made from the case. Models, masks and reports come from the server; pictures and videos are made here and reported to its audit log. */
import { api, saveFile } from '@/lib/api/client';
import type { CameraState, Mesh, MeshVersion, PlanStage, ReportRequest, StageObject } from '@/lib/api/types';
import { dot, isIdentity } from '@/lib/vec';
import { planeContour } from '../engine/contour';
import { live } from '../engine/live';
import { smallContour } from '../engine/shapes';
import { session } from '../session';
import { openingCamera, preloadSurfaces, usePlayer } from '../timeline/player';
import { captionFor, drawCaption, recordVideo, shownInVideo, shownOf, surfacesIn, type KnownPlan, type Shown, type VideoSpec } from '../timeline/recorder';
import { trajectoryParts } from '../views/marks';
import { mainScene, redrawAll, scenePanes, slicePanes } from '../views/panes';
import { SCENE_BACKGROUND, type ScenePane } from '../views/scene-pane';
import type { SlicePane } from '../views/slice-pane';
import { releaseStills, stillCanvas } from '../views/still';
import { caseId, findMesh, findSeries, useCase } from './case';
import { baseVersion } from './operations';
import { currentStage, isSimulated, localVersions, planData, usePlan } from './plan';
import { loadPlan } from './show-plan';
import { ensureStored } from './sync';
import { SLICE_KINDS, view } from './view';

const slug = (text: string) => text.normalize('NFKD').replace(/[^\w-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'neuroptra';
const fileName = (what: string, extension: string) => `${slug(useCase.getState().case?.case_identifier ?? '')}_${slug(what)}.${extension}`;

export type ModelFormat = 'stl' | 'obj' | 'ply' | 'glb';
export interface ModelExport { source: 'step' | 'original'; meshIds: string[]; format: ModelFormat; space: 'RAS' | 'LPS'; combined: boolean }

/** A structure of an export: the shape that goes into the file, what kind of shape that is, and whether it is known to lie in the coordinates of the reference series. */
export interface ExportItem { id: string; name: string; color: string; visible: boolean; version: string; kind: MeshVersion['kind']; place: 'known' | 'unaligned' | 'changed' | 'unknown' }
/** The server follows a model to its images in the same way, for the manifest of the file (`trace` in backend/neuroptra/services/provenance.py). */
function placeOf(mesh: Mesh): ExportItem['place'] {
  let root: Mesh | undefined = mesh;
  // What a plan has made lies where the structure does that it was made from.
  while (root?.origin === 'simulation') root = findMesh(root.parent_mesh_id ?? '');
  const mask = useCase.getState().segmentations.find((s) => s.id === root?.segmentation_id);
  const series = findSeries(mask?.series_id ?? null);
  if (!root || !series) return 'unknown';
  if (series.warnings.some((warning) => warning.code === 'unregistered')) return 'unaligned';
  return root.outdated ? 'changed' : 'known';
}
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
  return { id: mesh.id, name: mesh.name, color: object.color, visible: object.visible, version, kind, place: placeOf(mesh) };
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

// ------------------------------------------------- what the screen shows

const visible = (objects: StageObject[]): StageObject[] => objects.filter((o) => o.visible);
/** The surfaces of a step that the 3D view shows: all visible ones, or the structure that is shown alone. */
function onScreen(stage: PlanStage): StageObject[] {
  const { isolated } = view();
  return visible(stage.objects).filter((o) => !isolated || isolated.includes(o.mesh_id));
}

/** The steps in a 3D pane: one, or the two that the timeline is between while it plays. */
function stepsIn(pane: ScenePane): PlanStage[] {
  if (pane.source) return [pane.source.stage];
  if (!live.playback) return [currentStage()];
  const { position } = usePlayer.getState();
  return [...new Set([Math.floor(position), Math.ceil(position)])].flatMap((i) => planData().stages[i] ?? []);
}
/** `plan`: the one the pane takes its step from, if that is not the open plan */
function shownInScene(pane: ScenePane, plan?: KnownPlan | null): Shown[] {
  // What a tool shows before it is done is in no step yet: a cut that waits for its confirmation, a flap that is being turned.
  const preview = !pane.source && !live.playback && live.objects.size + live.solids.size + live.glass.size > 0;
  return stepsIn(pane).map((stage) => shownOf(stage, onScreen(stage), plan)).map((shown) => ({ ...shown, planned: shown.planned || preview }));
}

/** The surfaces whose outlines are drawn over the slices. A selected structure has one also while it is hidden. */
function outlined(): StageObject[] {
  const { contours, selectedMesh } = view();
  if (contours === 'off') return [];
  return currentStage().objects.filter((o) => (contours === 'selected' ? o.mesh_id === selectedMesh : o.visible));
}
/** What a slice shows over the image: only the outlines that run through the part of it that the pane has. */
function shownOnSlice(pane: SlicePane): Shown {
  const plane = pane.plane();
  if (!plane) return { ...surfacesIn([]), planned: false, operated: false };
  const { center, normal, right, up, mmPerPixel } = plane;
  const offset = dot(center, normal);
  const [u, v, w, h] = [dot(center, right), dot(center, up), (pane.width / 2) * mmPerPixel, (pane.height / 2) * mmPerPixel];
  /** Lines as u0, v0, u1, v1, ... in millimeters along right and up. One can cross the pane with both ends outside. */
  const inPane = (lines: ArrayLike<number>): boolean => {
    for (let i = 0; i < lines.length; i += 4) {
      if (Math.min(lines[i], lines[i + 2]) < u + w && Math.max(lines[i], lines[i + 2]) > u - w && Math.min(lines[i + 1], lines[i + 3]) < v + h && Math.max(lines[i + 1], lines[i + 3]) > v - h) return true;
    }
    return false;
  };
  const parts = currentStage().trajectories.filter((t) => t.visible).map(trajectoryParts);
  const solids = parts.flatMap(({ corridor, implant }) => [...(corridor ? [corridor] : []), ...implant.map((part) => part.mesh)]);
  return {
    ...surfacesIn(outlined().filter((o) => {
      const surface = session().meshes.peek(o.version_id);
      return !!surface && inPane(planeContour(surface.gpu, o.transform, normal, offset, right, up));
    })),
    planned: solids.some((mesh) => inPane(smallContour(mesh, normal, offset).flat().flatMap((p) => [dot(p, right), dot(p, up)]))),
    // An operation takes nothing out of the image, so that a slice only shows one by the outline it leaves.
    operated: false,
  };
}

/** 'Skull', 'Skull and Tumor', 'Skull, Tumor, Ventricles and 2 more' */
export function listed(names: string[]): string {
  const [first, last] = names.length > 4 ? [names.slice(0, 3), `${names.length - 3} more`] : [names.slice(0, -1), names.at(-1)];
  return first.length ? `${first.join(', ')} and ${last}` : `${last}`;
}
/** A picture without one of its structures looks as complete as any other. So none is made until all of them are there. */
async function complete(objects: StageObject[], signal?: AbortSignal): Promise<void> {
  const missing = await preloadSurfaces(objects, signal);
  signal?.throwIfAborted();
  if (!missing.length) return;
  const names = [...new Set(missing.map(({ object }) => findMesh(object.mesh_id)?.name ?? 'A structure'))];
  const reason = missing.find((surface) => surface.reason)?.reason ?? `${names.length > 1 ? 'Their surfaces are' : 'Its surface is'} still loading. Try again in a moment.`;
  throw new Error(`${listed(names)} would be missing. ${reason}`);
}
/** The panes that can be seen. */
const onPage = <T extends SlicePane | ScenePane>(panes: Set<T>): T[] => [...panes].filter((pane) => pane.element.getBoundingClientRect().width > 0);
/**
 * Waits until these surfaces are on the panes. They can become more in the meantime: the case gets a structure, and the
 * step on screen with it. Panes draw with the next frame; a page in the background draws nothing.
 */
async function redrawn(wanted: () => StageObject[]): Promise<void> {
  do {
    await complete(wanted());
  } while (wanted().some((o) => !session().meshes.exact(o.version_id)));
  redrawAll();
  if (!document.hidden) await new Promise((resolve) => requestAnimationFrame(resolve));
}

// --------------------------------------------------------------- pictures

/** Writes onto a picture what it shows. */
function signed(canvas: HTMLCanvasElement, caption: string): HTMLCanvasElement {
  drawCaption(canvas.getContext('2d')!, canvas.width, canvas.height, '', caption);
  return canvas;
}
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
  const { canvas, caption } = spec.what === 'panes' ? await panesPicture() : await scenePicture(spec, stage);
  const blob = await toBlob(signed(canvas, caption));
  // What cannot be logged is not handed out.
  await api.exports.log(caseId(), 'screenshot', exportRecord(spec.what, canvas, [stage]));
  saveFile({ blob, filename: fileName(stage.name, 'png') });
}
/** A picture, and in words what it shows */
interface Picture { canvas: HTMLCanvasElement; caption: string }
async function scenePicture(spec: PictureSpec, stage: PlanStage): Promise<Picture> {
  const objects = onScreen(stage);
  // Of the same moment as the step: the case and the plan can change while its surfaces arrive.
  const caption = captionFor([shownOf(stage, objects)]);
  await complete(objects);
  const canvas = stillCanvas({
    stage, objects, camera: mainScene()?.camera() ?? view().camera ?? stage.camera,
    width: spec.width, height: spec.height, background: spec.background, marks: spec.marks,
  });
  releaseStills();
  return { canvas, caption };
}

/**
 * The plan of the step in the pane for comparison, if it is not the open one. Null when it cannot be
 * read: then nobody knows what was taken out of that step.
 */
async function comparedPlan(): Promise<KnownPlan | null | undefined> {
  const id = view().compareStage?.planId;
  if (!id || id === usePlan.getState().meta.id) return undefined;
  const { plan, listed } = await loadPlan(id).catch(() => ({ plan: null, listed: null }));
  return plan?.data && listed ? { data: plan.data, meshes: listed } : null;
}
/** All panes in their present arrangement, in the resolution of the screen. */
async function panesPicture(): Promise<Picture> {
  const [slices, scenes] = [onPage(slicePanes), onPage(scenePanes)];
  if (!slices.length && !scenes.length) throw new Error('No pane is visible.');
  const compared = scenes.some((pane) => pane.source) ? await comparedPlan() : undefined;
  await redrawn(() => [...scenes.flatMap(stepsIn).flatMap(onScreen), ...(slices.length ? outlined() : [])]);
  // The words and the picture are from the same moment, also while the timeline plays.
  const shown = [...scenes.flatMap((pane) => shownInScene(pane, pane.source ? compared : undefined)), ...slices.map(shownOnSlice)];
  return { canvas: arranged([...slices, ...scenes]), caption: captionFor(shown) };
}
function arranged(panes: (SlicePane | ScenePane)[]): HTMLCanvasElement {
  const boxes = panes.map((pane) => ({ pane, box: pane.element.getBoundingClientRect() }));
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

export async function exportVideo(spec: Omit<VideoSpec, 'stages' | 'objects' | 'camera'>, onProgress: (fraction: number) => void, signal: AbortSignal): Promise<void> {
  const stages = spec.kind === 'turn' ? [currentStage()] : planData().stages;
  // The turning model is the 3D view as it is, with the same surfaces as a picture of it.
  const objects = spec.kind === 'turn' ? onScreen(stages[0]) : undefined;
  const shown = shownInVideo({ ...spec, stages, objects });
  await complete(objects ?? stages.flatMap((s) => visible(s.objects)), signal);
  const { blob, extension } = await recordVideo({ ...spec, stages, objects, shown, camera: mainScene()?.camera() ?? view().camera }, onProgress, signal);
  const name = spec.kind === 'turn' ? stages[0].name : usePlan.getState().meta.name;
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
  // The same line as on an exported picture: these can be copied out of the report, too. All are of the moment of the steps.
  const lines = chosen.map((stage) => captionFor([shownOf(stage)]));
  const slices = spec.slices ? onPage(slicePanes) : [];
  await complete([...chosen.flatMap((s) => visible(s.objects)), ...(slices.length ? outlined() : [])]);
  const fallback: CameraState | null = openingCamera(stages) ?? mainScene()?.camera() ?? view().camera;
  const images: ReportRequest['images'] = [];
  for (const [i, stage] of chosen.entries()) {
    const canvas = stillCanvas({ stage, camera: stage.camera ?? fallback, width: 1500, height: 1000, background: '#ffffff', marks: true });
    images.push({ stage_id: stage.id, caption: stage.name, png: await base64(await toBlob(signed(canvas, lines[i]))) });
    onProgress((0.8 * (i + 1)) / chosen.length);
  }
  releaseStills();
  if (slices.length) {
    await redrawn(outlined);
    for (const kind of SLICE_KINDS) {
      const pane = slices.find((p) => p.kind === kind);
      if (!pane) continue;
      const shown = shownOnSlice(pane);
      const outlines = notInImage(shown);
      const canvas = outlines ? signed(arranged([pane]), captionFor([shown])) : pane.snapshot();
      images.push({ stage_id: null, caption: `${kind[0].toUpperCase()}${kind.slice(1)} slice through the crosshair${outlines}`, png: await base64(await toBlob(canvas)) });
    }
  }
  const request: ReportRequest = { images, sections: [...spec.sections, 'notes', 'limitations'], notes: spec.notes.trim() || undefined };
  saveFile(await (spec.format === 'pdf' ? api.plans.report(planId, request) : api.plans.presentation(planId, request)));
}
/** Names the outlines on a slice that are not a plain reconstruction of the images below them. */
function notInImage({ simulated, planned, estimated, imported }: Shown): string {
  const outlines = [
    ...(simulated ? [simulated > 1 ? 'outlines of simulated surfaces' : 'the outline of a simulated surface'] : []),
    ...(planned ? ['the outline of a planned implant or corridor'] : []),
    ...(estimated ? [estimated > 1 ? 'outlines of estimated structures' : 'the outline of an estimated structure'] : []),
    ...(imported ? [imported > 1 ? 'outlines of imported models' : 'the outline of an imported model'] : []),
  ];
  return outlines.length ? `, with ${listed(outlines)}` : '';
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
