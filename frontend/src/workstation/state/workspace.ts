/** Opening and closing the workstation, redrawing on changes, and remembering the layout. */
import { api } from '@/lib/api/client';
import type { Mesh, Plan, Segmentation } from '@/lib/api/types';
import { usePreferences } from '@/lib/preferences';
import { incisionPreset, usualIncision } from '@/lib/surgery/presets';
import { clearLive } from '../engine/live';
import { gridCenter, gridOf } from '../engine/volume';
import { closeSession, hasSession, openSession, session, type Session } from '../session';
import { mainScene, redrawAll, redrawOverlays, redrawScenes, redrawSlices, slicePanes } from '../views/panes';
import { withCorridor } from './access';
import { analyzeTrajectory, resetAnalysis, useAnalysis } from './analysis';
import { findMesh, findSeries, loadCase, resetCase, useCase } from './case';
import { caseVersion, changePlan, currentStage, localVersions, openPlan, resetPlan, startReleasing, usePlan } from './plan';
import { adoptMeshes } from './plan-data';
import { watchSelection } from './edit';
import { resetMaskEdits, saveMasks, hasUnsavedMasks } from './masks';
import { useBusy } from './operations';
import { leavePlan, newestMeshes, planMeshes, save, startAutosave, storesMeshes } from './sync';
import { resetExposure } from './exposure';
import { resetAcPc } from './stereotaxy';
import { resetMeasures } from './measures';
import { DEFAULTS, setOptions, SPINAL_DEFAULTS, useOptions } from './tool-options';
import { resetTracts, useTracts } from './tracts';
import { resetView, restoreView, savedView, setView, SLICE_KINDS, useView, view, type LayoutKey, type ViewState } from './view';

const PREFERRED_LAYOUT: Record<string, LayoutKey> = { quad: 'quad', '3d': 'main3d', slices: 'slices' };

/** Settled when the last closed case is stored. Its geometry must not be released earlier. */
let closing: Promise<void> = Promise.resolve();

/**
 * Loads the case and connects everything. Returns the function that stores and closes it again.
 * An aborted signal stops the loading; nothing is shown or reported then.
 */
export async function openWorkspace(caseId: string, planId: string | null, role: string, signal: AbortSignal): Promise<() => Promise<void>> {
  const nothing = async () => undefined;
  await closing;
  if (signal.aborted) return nothing;
  const current = openSession();
  let ready = false;
  signal.addEventListener('abort', () => ready || closeSession(current), { once: true });
  resetCase();
  resetPlan();
  resetView();
  resetMaskEdits();
  const stop: (() => void)[] = [];
  try {
    const [, saved] = await Promise.all([loadCase(caseId, role), api.cases.workspace(caseId).catch(() => ({}) as Record<string, unknown>)]);
    const { plans, series, case: record } = useCase.getState();
    const remembered = typeof saved.planId === 'string' ? saved.planId : null;
    const wanted = planId ?? remembered ?? [...plans].sort((a, b) => b.updated_at.localeCompare(a.updated_at))[0]?.id ?? null;
    const plan: Plan | null = wanted && plans.some((p) => p.id === wanted) ? await api.plans.get(wanted) : null;
    const meshes = signal.aborted ? [] : await planMeshes(plan);
    if (signal.aborted) return nothing;
    openPlan(plan, meshes, `Plan ${plans.length + 1}`);
    changePlan('', (document) => ({ ...document, data: adoptMeshes(document.data, meshes) }), { undoable: false });
    // Following the case is not a change of the plan by the user.
    usePlan.setState({ status: 'saved' });

    const first = findSeries(record?.reference_series_id ?? null) ?? series[0];
    setView({ seriesId: first?.id ?? null, layout: PREFERRED_LAYOUT[usePreferences.getState().preferences?.default_layout ?? ''] ?? 'quad' });
    if (first) setView({ cursor: gridCenter(gridOf(first)) });
    restoreView(saved.view);
    if (!findSeries(view().seriesId)) setView({ seriesId: first?.id ?? null });
    if (view().fusion.seriesId && !findSeries(view().fusion.seriesId)) setView({ fusion: { ...view().fusion, seriesId: null } });
    // The plan itself knows its last step, too; this one counts if the plan was not stored again since.
    if (typeof saved.stageId === 'string' && remembered === plan?.id && saved.planRevision === (plan?.revision ?? 0) && plan?.data?.stages.some((s) => s.id === saved.stageId)) {
      changePlan('', (d) => ({ ...d, data: { ...d.data, active_stage_id: saved.stageId as string } }), { undoable: false });
      usePlan.setState({ status: 'saved' });
    }
    const incision = usualIncision(record?.region);
    setOptions('incision', { ...DEFAULTS.incision, preset: incision, sizeMm: incisionPreset(incision)!.sizeMm });
    setOptions('dura', (record?.region?.startsWith('spine') ? SPINAL_DEFAULTS : DEFAULTS).dura);
    stop.push(connect(current), startAutosave(), startReleasing(() => useBusy.getState().label !== null), watchSelection(), rememberWorkspace(caseId));
    loadMasks();
    ready = true;
  } catch (error) {
    stop.forEach((f) => f());
    if (!signal.aborted) useCase.setState({ status: 'error', error: error instanceof Error ? error.message : 'The case could not be opened.' });
    closeSession(current);
    return nothing;
  }
  return () => {
    closing = (async () => {
      await Promise.all([save(), saveMasks()]);
      stop.forEach((f) => f());
      clearLive();
      resetAnalysis();
      resetMeasures();
      resetExposure();
      resetAcPc();
      resetTracts();
      localVersions.clear();
      resetMaskEdits();
      resetCase();
      resetPlan();
      resetView();
      closeSession(current);
    })();
    return closing;
  };
}

/**
 * Opens another plan of the same case. Unsaved work is stored first. When that is not possible the
 * user decides whether it may go: false means that the plan that was open stays open.
 */
export async function switchPlan(planId: string | null, stageId?: string): Promise<boolean> {
  if (!(await leavePlan())) return false;
  const plan = planId ? await api.plans.get(planId) : null;
  clearLive();
  resetMeasures();
  resetExposure();
  resetAcPc();
  const meshes = await planMeshes(plan);
  openPlan(plan, meshes, `Plan ${useCase.getState().plans.length + 1}`);
  changePlan('', (d) => ({ ...d, data: { ...adoptMeshes(d.data, meshes), ...(stageId ? { active_stage_id: stageId } : {}) } }), { undoable: false });
  usePlan.setState({ status: 'saved' });
  const url = new URL(window.location.href);
  if (planId) url.searchParams.set('plan', planId);
  else url.searchParams.delete('plan');
  window.history.replaceState(null, '', url);
  setView({ selectedTrajectory: null, selectedMeasurement: null, isolated: null });
  return true;
}

/** The surfaces of the case changed: the open plan follows. */
export function followMeshes(changed: Mesh[], before: Mesh[]): void {
  // What saving the plan changed in the case is what the plan asked for. It is not a change to follow.
  if (storesMeshes()) return;
  const meshes = newestMeshes(changed, before);
  const { document } = usePlan.getState();
  const { data, corrected } = document;
  // A correction that was undone here counts on neither side, also while the case still has it.
  const counted = (mesh: Mesh): Mesh => ({ ...mesh, current_version: { ...mesh.current_version, id: caseVersion(mesh, document) } });
  const adopted = adoptMeshes(data, meshes.map(counted), before.map(counted));
  // A correction of this plan that was replaced in the case since, e.g. by a new surface from the mask, no longer counts.
  const earlier = new Map(before.map((mesh) => [mesh.id, mesh.current_version.id]));
  const outdated = meshes.filter((mesh) => mesh.id in corrected && corrected[mesh.id] === earlier.get(mesh.id) && mesh.current_version.id !== corrected[mesh.id]).map((mesh) => mesh.id);
  if (adopted === data && !outdated.length) return;
  changePlan('', (d) => ({ data: adopted, corrected: outdated.length ? Object.fromEntries(Object.entries(d.corrected).filter(([id]) => !outdated.includes(id))) : d.corrected }), { undoable: false });
}

// ---------------------------------------------------------------- redrawing

const SLICE_KEYS: (keyof ViewState)[] = ['cursor', 'axes', 'slices', 'neurological', 'seriesId', 'compareSeriesId', 'comparePlane', 'frame', 'windows', 'luts', 'smooth', 'fusion', 'slab', 'masks', 'hiddenMasks', 'selectedSegmentation'];
const SCENE_KEYS: (keyof ViewState)[] = ['camera', 'planesIn3d', 'imageOnCuts', 'volume', 'selectedMesh', 'hoveredMesh', 'isolated', 'mode', 'compareStage'];
const SCENE_IMAGE_KEYS: (keyof ViewState)[] = ['seriesId', 'frame', 'windows', 'axes'];
const OVERLAY_KEYS: (keyof ViewState)[] = ['contours', 'crosshair', 'overlayText', 'labels', 'selectedMesh', 'selectedTrajectory', 'selectedMeasurement', 'tool', 'cursor', 'selectedSegmentation'];

function connect(current: Session): () => void {
  const stops = [
    useView.subscribe((state, before) => {
      const changed = (keys: (keyof ViewState)[]) => keys.some((key) => state[key] !== before[key]);
      if (changed(SLICE_KEYS)) redrawSlices();
      const imageShown = state.volume.enabled || state.imageOnCuts || Object.values(state.planesIn3d).some(Boolean);
      const planes = Object.values(state.planesIn3d).some(Boolean);
      if (changed(SCENE_KEYS) || (imageShown && changed(SCENE_IMAGE_KEYS)) || (planes && state.cursor !== before.cursor)) redrawScenes();
      if (changed(OVERLAY_KEYS)) redrawOverlays();
      if (state.seriesId !== before.seriesId || state.hiddenMasks !== before.hiddenMasks || state.selectedSegmentation !== before.selectedSegmentation) loadMasks();
      if (state.tool !== before.tool || state.selectedTrajectory !== before.selectedTrajectory) queueAnalysis();
      linkSelection(state, before);
    }),
    useOptions.subscribe((state, before) => state.corridor !== before.corridor && queueAnalysis()),
    usePlan.subscribe((state, before) => {
      if (state.document === before.document) return;
      redrawScenes();
      redrawOverlays();
      queueAnalysis();
    }),
    useCase.subscribe((state, before) => {
      if (state.segmentations !== before.segmentations || state.series !== before.series) {
        for (const old of before.series) {
          const next = state.series.find((s) => s.id === old.id);
          if (!next || JSON.stringify(next.to_world) !== JSON.stringify(old.to_world)) current.images.forget(old.id);
          // Masks keep their voxels, also strokes that are not stored yet: they move with their series, or go with it.
          if (!next) current.masks.forget(old.id);
          else if (JSON.stringify(next.to_world) !== JSON.stringify(old.to_world)) current.masks.place(next);
        }
        for (const old of before.segmentations) if (!state.segmentations.some((s) => s.id === old.id)) current.masks.remove(old.id);
        loadMasks();
        redrawSlices();
      }
      if (state.meshes !== before.meshes) followMeshes(state.meshes, before.meshes);
      if (state.tractograms !== before.tractograms) redrawAll();
    }),
    useAnalysis.subscribe(redrawOverlays),
    useTracts.subscribe(() => queueAnalysis()),
    current.images.subscribe(redrawAll),
    current.masks.subscribe(redrawSlices),
    current.meshes.subscribe(() => {
      redrawScenes();
      redrawOverlays();
      queueAnalysis();
    }),
    current.graphics.subscribe(redrawAll),
  ];
  const onVisible = () => (document.visibilityState === 'visible' ? redrawAll() : void saveMasks());
  const onLeave = (event: BeforeUnloadEvent) => hasUnsavedMasks() && event.preventDefault();
  document.addEventListener('visibilitychange', onVisible);
  window.addEventListener('beforeunload', onLeave);
  return () => {
    stops.forEach((f) => f());
    document.removeEventListener('visibilitychange', onVisible);
    window.removeEventListener('beforeunload', onLeave);
    clearTimeout(analysisTimer);
  };
}

/** A mask and the surface made from it are one structure to the user: choosing one chooses the other. */
function linkSelection(state: ViewState, before: ViewState): void {
  const { meshes, segmentations } = useCase.getState();
  if (state.selectedMesh && state.selectedMesh !== before.selectedMesh) {
    const mask = segmentations.find((s) => s.id === findMesh(state.selectedMesh!)?.segmentation_id);
    if (mask && mask.id !== state.selectedSegmentation) setView({ selectedSegmentation: mask.id });
  } else if (state.selectedSegmentation && state.selectedSegmentation !== before.selectedSegmentation) {
    const mesh = meshes.find((m) => m.segmentation_id === state.selectedSegmentation && currentStage().objects.some((o) => o.mesh_id === m.id));
    if (mesh && mesh.id !== state.selectedMesh) setView({ selectedMesh: mesh.id });
  }
}

let analysisTimer: ReturnType<typeof setTimeout> | undefined;
/** Keeps the numbers of the trajectories current without recomputing at every drag step. */
export function queueAnalysis(): void {
  clearTimeout(analysisTimer);
  analysisTimer = setTimeout(() => {
    if (!hasSession()) return;
    const stage = currentStage();
    const { selectedTrajectory, tool } = view();
    for (const trajectory of stage.trajectories) if (trajectory.visible || trajectory.id === selectedTrajectory) analyzeTrajectory(withCorridor(trajectory, tool), stage);
  }, 350);
}

/** Loads the masks that are shown; the selected one first, and also while it is still empty, so that it can be painted. */
export function loadMasks(): void {
  const { segmentations } = useCase.getState();
  const { hiddenMasks, selectedSegmentation, seriesId } = view();
  const rank = (s: Segmentation) => (s.id === selectedSegmentation ? 0 : s.series_id === seriesId ? 1 : 2);
  const wanted = segmentations.filter((s) => !hiddenMasks[s.id] && (s.voxel_count > 0 || s.id === selectedSegmentation)).sort((a, b) => rank(a) - rank(b));
  const perSeries = new Map<string, number>();
  for (const segmentation of wanted) {
    const count = (perSeries.get(segmentation.series_id) ?? 0) + 1;
    perSeries.set(segmentation.series_id, count);
    const series = findSeries(segmentation.series_id);
    if (series && count <= 32) void session().masks.load(segmentation, series).catch(() => undefined);
  }
}

// ------------------------------------------------------------- remembering

function rememberWorkspace(caseId: string): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let since = 0;
  let last = '';
  const content = () => {
    const { meta, document } = usePlan.getState();
    return { view: savedView(), planId: meta.id, planRevision: meta.revision, stageId: document.data.active_stage_id };
  };
  const store = () => {
    clearTimeout(timer);
    since = 0;
    const body = content();
    const text = JSON.stringify(body);
    if (text === last) return;
    last = text;
    // Losing the layout is not worth a message.
    void api.cases.saveWorkspace(caseId, body).catch(() => undefined);
  };
  last = JSON.stringify(content());
  const later = () => {
    // The pointer alone changes the view all the time, so waiting for a quiet moment has an end.
    since ||= Date.now();
    clearTimeout(timer);
    timer = setTimeout(store, Math.max(0, Math.min(4000, since + 10_000 - Date.now())));
  };
  const hidden = () => document.visibilityState === 'hidden' && store();
  document.addEventListener('visibilitychange', hidden);
  const stops = [useView.subscribe(later), usePlan.subscribe((s, b) => (s.document.data.active_stage_id !== b.document.data.active_stage_id || s.meta.id !== b.meta.id) && later())];
  const thumbnail = setTimeout(() => void storeThumbnail(caseId), 12_000);
  return () => {
    clearTimeout(thumbnail);
    document.removeEventListener('visibilitychange', hidden);
    stops.forEach((f) => f());
    store();
  };
}

/** Picture for the case list: the 3D model, or the axial slice when there is none. */
export async function storeThumbnail(caseId: string): Promise<void> {
  const { readOnly, case: record } = useCase.getState();
  if (readOnly || !record || !hasSession() || document.visibilityState !== 'visible') return;
  const scene = currentStage().objects.some((o) => o.visible) ? mainScene() : null;
  const source = (scene ?? [...slicePanes].find((p) => p.kind === SLICE_KINDS[0]))?.snapshot();
  if (!source || source.width < 100) return;
  const canvas = document.createElement('canvas');
  canvas.width = 480;
  canvas.height = 300;
  const scale = Math.max(canvas.width / source.width, canvas.height / source.height);
  const ctx = canvas.getContext('2d')!;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(source, (canvas.width - source.width * scale) / 2, (canvas.height - source.height * scale) / 2, source.width * scale, source.height * scale);
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/webp', 0.85));
  if (blob) await api.cases.saveThumbnail(caseId, blob).catch(() => undefined);
}
