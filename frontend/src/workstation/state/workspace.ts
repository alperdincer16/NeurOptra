/** Opening and closing the workstation, redrawing on changes, and remembering the layout. */
import { toast } from '@/components/ui';
import { api } from '@/lib/api/client';
import type { Mesh, Segmentation } from '@/lib/api/types';
import { useAuth } from '@/lib/auth';
import { beforeRouter } from '@/lib/history-steps';
import { askBeforeLeaving } from '@/lib/leaving';
import { usePreferences } from '@/lib/preferences';
import { incisionPreset, usualIncision } from '@/lib/surgery/presets';
import { clearLive } from '../engine/live';
import { gridCenter, gridOf } from '../engine/volume';
import { closeSession, hasSession, openSession, session, type Session } from '../session';
import { mainScene, redrawAll, redrawOverlays, redrawScenes, redrawSlices, slicePanes } from '../views/panes';
import type { ScenePane } from '../views/scene-pane';
import type { SlicePane } from '../views/slice-pane';
import { withCorridor } from './access';
import { analyzeTrajectory, resetAnalysis, useAnalysis } from './analysis';
import { checkAccess, findMesh, findSeries, isReserved, loadCase, OWNER_ONLY, resetCase, useCase } from './case';
import { imagesInScene, tractsInView } from './complete';
import { followCase, strayCorrections } from './corrections';
import { changePlan, currentStage, freeName, localVersions, resetPlan, startReleasing, usePlan } from './plan';
import { watchSelection } from './edit';
import { dropMaskEdits, editsNotStored, resetMaskEdits, saveMasks, hasUnsavedMasks, useMaskEdit } from './masks';
import { pending, useBusy } from './operations';
import { loadPlan, showPlan, UnreadablePlan } from './show-plan';
import { askUnsaved, chooseCorrection, dropPlan, endWork, following, hasOnlyFollowed, hasUnsaved, idle, isGivenUp, leavePlan, save, saveAsBranch, startAutosave, unsavedSteps } from './sync';
import { resetExposure } from './exposure';
import { resetAcPc } from './stereotaxy';
import { resetMeasures } from './measures';
import { resetTissue } from './tissue';
import { DEFAULTS, setOptions, SPINAL_DEFAULTS, useOptions } from './tool-options';
import { resetTracts, useTracts } from './tracts';
import { resetUi } from './ui';
import { frameOf, resetView, restoreView, savedView, setView, SLICE_KINDS, useView, view, type LayoutKey, type ViewState } from './view';

const PREFERRED_LAYOUT: Record<string, LayoutKey> = { quad: 'quad', '3d': 'main3d', slices: 'slices' };

/** Settled when the last closed case is stored. Its geometry must not be released earlier. */
let closing: Promise<void> = Promise.resolve();

/**
 * Loads the case and connects everything. Returns the function that stores and closes it again.
 * An aborted signal stops the loading; nothing is shown or reported then.
 */
export async function openWorkspace(caseId: string, planId: string | null, role: string, signal: AbortSignal): Promise<() => Promise<void>> {
  const nothing = async () => undefined;
  // The page can close a visit and open the next one in the same moment, for example when the role of the account has
  // changed. Only a turn later `closing` tells what is still being stored of the visit before.
  await Promise.resolve();
  await closing;
  if (signal.aborted) return nothing;
  person = useAuth.getState().auth?.user?.id;
  const current = openSession();
  let ready = false;
  signal.addEventListener('abort', () => {
    if (ready) return;
    // The case can have arrived already. It goes with the session, and nobody follows its jobs on the next page.
    if (hasSession() && session() === current) resetCase();
    closeSession(current);
  }, { once: true });
  resetCase();
  resetPlan();
  resetView();
  resetMaskEdits();
  const stop: (() => void)[] = [];
  try {
    const [, saved] = await Promise.all([loadCase(caseId, role, signal), api.cases.workspace(caseId).catch(() => ({}) as Record<string, unknown>)]);
    if (signal.aborted) return nothing;
    const { plans, series, case: record } = useCase.getState();
    const remembered = typeof saved.planId === 'string' ? saved.planId : null;
    const wanted = planId ?? remembered;
    const isThere = plans.some((p) => p.id === wanted);
    const latest = [...plans].sort((a, b) => b.updated_at.localeCompare(a.updated_at))[0]?.id ?? null;
    const loaded = await loadPlan(isThere ? wanted : latest).catch((error: unknown) => {
      if (!(error instanceof UnreadablePlan)) throw error;
      // One plan must not keep anybody from the case.
      if (!signal.aborted) toast.warn('The case is open without its last plan', { description: error.message, durationMs: 15_000 });
      return loadPlan(null);
    });
    if (signal.aborted) return nothing;
    const { plan } = loaded;
    showPlan(loaded, { name: `Plan ${plans.length + 1}` });
    if (wanted && !isThere) toast.warn(planId ? 'The plan in the address does not exist' : 'The plan that was open last no longer exists', { description: `${plan ? `“${plan.name}”, the plan that was changed last,` : 'A new plan'} is open instead.`, durationMs: 15_000 });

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
    stop.push(connect(current), startAutosave(), startReleasing(() => useBusy.getState().label !== null), watchSelection(), rememberWorkspace(caseId), watchBack(), askBeforeLeaving(mayGo, isBusyOrUnsaved), watchPerson());
    loadMasks();
    // The panes are on the page since the case is there. They were drawn before an image was chosen for them.
    redrawAll();
    ready = true;
  } catch (error) {
    stop.forEach((f) => f());
    if (!signal.aborted) {
      resetCase();
      useCase.setState({ status: 'error', error: error instanceof Error ? error.message : 'The case could not be opened.' });
    }
    closeSession(current);
    return nothing;
  }
  return () => {
    choice += 1;
    closing = (async () => {
      if (!isSomebodyElse()) await Promise.all([keepPlan(), saveMasks()]);
      stop.forEach((f) => f());
      resetUi();
      clearLive();
      resetAnalysis();
      resetMeasures();
      resetExposure();
      resetAcPc();
      resetTracts();
      localVersions.clear();
      resetTissue();
      resetMaskEdits();
      resetCase();
      resetPlan();
      resetView();
      closeSession(current);
    })();
    return closing;
  };
}

/** Counts the plans that were chosen. The last choice counts, whichever plan arrives first. */
let choice = 0;
/**
 * Opens another plan of the same case. It is loaded first; right before it takes the place of the
 * open one, that is stored. When this is not possible the user decides whether the changes may go:
 * false means that the plan that was open stays open. `discard` leaves out storing and asking, for a
 * plan that was just deleted on purpose.
 */
export async function switchPlan(planId: string | null, stageId?: string, { discard = false }: { discard?: boolean } = {}): Promise<boolean> {
  const turn = ++choice;
  const outdated = () => turn !== choice;
  for (;;) {
    const loaded = await loadPlan(planId).catch((error: unknown) => {
      if (outdated()) return null;
      throw error;
    });
    if (!loaded || outdated()) return false;
    if (discard) await dropPlan();
    else if (!(await leavePlan())) return false;
    if (outdated()) return false;
    const { meta } = usePlan.getState();
    // The open plan itself, loaded again: what was stored meanwhile must not be lost.
    if (loaded.plan && loaded.plan.id === meta.id && loaded.plan.revision < meta.revision) continue;
    showPlan(loaded, { name: `Plan ${useCase.getState().plans.length + 1}`, stageId });
    const url = new URL(window.location.href);
    if (planId) url.searchParams.set('plan', planId);
    else url.searchParams.delete('plan');
    window.history.replaceState(null, '', url);
    return true;
  }
}

/** The way out is being prepared: everything is stored, or the user is asked. That happens once at a time. */
let leaving = false;
/**
 * Before the workstation is left by a link or by the Back button of the browser: the plan and the
 * segmentations are stored, and the user decides about what cannot be. False means: stay.
 */
export async function leaveWorkspace(): Promise<boolean> {
  if (leaving) return false;
  leaving = true;
  const over = new AbortController();
  const timer = setTimeout(() => {
    // It can also be the person who is thinking about a question.
    if (usePlan.getState().status !== 'saving' && !useMaskEdit.getState().saving) return;
    toast.warn('The server has not answered yet', { description: 'Your latest changes are not confirmed as stored. You leave as soon as they are. To leave without them, close this tab.', durationMs: 0, signal: over.signal });
  }, LONGEST_WAIT_MS);
  try {
    return await mayLeave();
  } finally {
    clearTimeout(timer);
    over.abort();
    leaving = false;
  }
}
async function mayLeave(): Promise<boolean> {
  for (;;) {
    // What was drawn while the server was busy goes the same way. Only what was refused or has failed is a question.
    for (let tries = 0; tries < 3; tries++) {
      await saveMasks();
      const { unsaved, conflicts, failure } = useMaskEdit.getState();
      if (failure || Object.keys(unsaved).every((id) => id in conflicts)) break;
    }
    const { unsaved, keeping, replacing, error } = useMaskEdit.getState();
    // About edits that are being kept as a new segmentation, or replaced by a stored version, the user has decided already.
    const ids = Object.keys(unsaved).filter((id) => !keeping[id] && !replacing[id]);
    const ok = !ids.length || (await askUnsaved({
      title: `Edits of ${namesOf(ids).join(', ')} are not saved`,
      body: `${error ?? 'They are still on their way to the server.'} If you go on, they are lost.`,
      confirmLabel: 'Discard edits',
      danger: true,
    }, () => ids.some((id) => editsNotStored(id) !== null), useMaskEdit));
    if (ok === null) continue;
    if (!ok || !(await leavePlan())) return false;
    ids.forEach(dropMaskEdits);
    return true;
  }
}
/** Whether something would be lost, or would still have to be stored, if the workstation closed now. */
const isBusyOrUnsaved = (): boolean => hasUnsaved() || pending.current !== null || hasUnsavedMasks() || useBusy.getState().label !== null;
/**
 * The Back button of the browser: before the router hears of the step and takes the workstation away,
 * the step is undone. It is taken again when everything is stored or the user lets it go.
 */
function watchBack(): () => void {
  const { state } = window.history;
  const address = new URL(window.location.href);
  address.searchParams.delete('comment'); // it is opened once
  let again = false;
  return beforeRouter((event) => {
    const free = again || !(leaving || isBusyOrUnsaved());
    again = false;
    if (free) return;
    event.stopImmediatePropagation();
    const { id } = usePlan.getState().meta;
    if (id) address.searchParams.set('plan', id);
    else address.searchParams.delete('plan');
    window.history.pushState(state, '', address);
    // Out of sight there is nobody to ask. After signing in the work is stored, and the way is free.
    if (useAuth.getState().covered) return;
    void mayGo().then((ok) => {
      if (!ok) return;
      again = true;
      window.history.back();
    });
  });
}
/** Who has opened the case */
let person: string | undefined;
const isSomebodyElse = (): boolean => {
  const user = useAuth.getState().auth?.user;
  return !!person && !!user && user.id !== person;
};
/** The session can end while work is not stored. That is stored when the same person has signed in again. For another one nothing of it is stored or named. */
const watchPerson = (): (() => void) => useAuth.subscribe(({ auth, covered }, before) => {
  if (isSomebodyElse()) {
    useCase.setState({ readOnly: true });
    Object.keys(useMaskEdit.getState().unsaved).forEach(dropMaskEdits);
  } else if (before.covered && !covered && auth?.user) void Promise.all([save(), saveMasks()]);
});
const mayGo = (): Promise<boolean> => leaveWorkspace().catch((error: unknown) => {
  toast.error('The workstation stays open', error);
  return false;
});
const namesOf = (ids: string[]): string[] => ids.map((id) => `“${useCase.getState().segmentations.find((s) => s.id === id)?.name ?? 'A segmentation'}”`);

const LONGEST_WAIT_MS = 15_000;
/**
 * The workstation closes without a question, e.g. because the account has another role now. Everything is
 * stored that can be, work that its plan cannot hold any more as a new plan, and what is lost is said.
 */
async function keepPlan(): Promise<void> {
  if (isGivenUp()) return idle(); // corrections may still be on their way back
  const { name, id } = usePlan.getState().meta;
  let kept: { why: string | null; name: string } | null = null;
  try {
    // Without its view a task may never end.
    if (useBusy.getState().label) await Promise.race([endWork(), new Promise((resolve) => setTimeout(resolve, LONGEST_WAIT_MS))]);
    await pending.current?.finish();
    // Something may change while saving, one conflict can follow another, and only a second attempt finds out what became of a lost answer.
    for (let i = 0, failed = 0; i < 20 && failed < 2; i++) {
      const { status, conflict, saveError: why } = usePlan.getState();
      if (status !== 'conflict') await save();
      else if (conflict?.kind === 'correction') {
        const mesh = findMesh(conflict.meshId);
        const reserved = mesh && isReserved(mesh);
        if (reserved) toast.warn(`Your correction of “${mesh.name}” is in this plan only`, { description: `${OWNER_ONLY} The case keeps the surface it has.`, durationMs: 0 });
        else toast.warn(`Your correction of “${mesh?.name}” was not kept`, { description: 'It was changed elsewhere in the meantime, and the workstation was closed before you had chosen between the two.', durationMs: 0 });
        await chooseCorrection(reserved ? 'here' : false);
      } else {
        kept = { why, name: conflict?.kind === 'deleted' ? name : freeName(name, ', my version') };
        await saveAsBranch(kept.name).catch((error: unknown) => {
          if (usePlan.getState().status === 'conflict') throw error; // its objects could not be read
        });
      }
      if (!hasUnsaved()) break;
      if (useCase.getState().readOnly || usePlan.getState().status === 'failed') failed += 1;
    }
    if (hasUnsaved() && !hasOnlyFollowed()) throw new Error(useCase.getState().ended ?? usePlan.getState().saveError ?? 'The latest changes were not stored.');
    if (kept) toast.warn(`Your version of “${name}” was kept as a new plan`, { description: `${kept.why} The new plan is called “${kept.name}”.`, durationMs: 0 });
  } catch (error) {
    const { names, sure } = strayCorrections();
    const several = names.length > 1;
    const except = names.length ? `, except your correction${several ? 's' : ''} of ${names.join(', ')}: the case ${sure ? 'has' : 'may have'} ${several ? 'them' : 'it'} already` : '';
    toast.error(`“${name}” was not saved`, `${error instanceof Error ? error.message : 'Saving failed.'} ${id ? 'The changes since it was last saved are lost' : 'This plan is lost'}${except}.`);
  }
}

/** The person may no longer change the case. What is not stored stays in this window, and that is said once. */
function sayEnded(why: string): void {
  const masks = Object.keys(useMaskEdit.getState().unsaved);
  const parts = [...(hasUnsaved() ? unsavedSteps().map((label) => `“${label}”`) : []), ...namesOf(masks).map((name) => `edits of ${name}`)];
  const more = parts.length - 5;
  const named = parts.length ? `${parts.slice(0, 5).join(', ')}${more > 0 ? ` and ${more} more` : ''}` : 'your latest changes';
  const over = new AbortController();
  const stop = useCase.subscribe(({ readOnly }) => {
    if (readOnly) return;
    stop();
    over.abort();
  });
  toast.error('Your changes are no longer saved', `${why} ${hasUnsaved() || masks.length ? `Not stored: ${named}. They stay here as long as this page is open.` : 'Everything you did before is stored.'}`, { signal: over.signal });
}

/** The surfaces of the case changed: the open plan follows. */
export const followMeshes = (changed: Mesh[], before: Mesh[]): void => following(() => followCase(changed, before));

// ---------------------------------------------------------------- redrawing

const SLICE_KEYS: (keyof ViewState)[] = ['cursor', 'axes', 'slices', 'neurological', 'seriesId', 'compareSeriesId', 'comparePlane', 'frames', 'frameWindows', 'windows', 'luts', 'smooth', 'fusion', 'slab', 'masks', 'hiddenMasks', 'selectedSegmentation'];
const SCENE_KEYS: (keyof ViewState)[] = ['camera', 'planesIn3d', 'imageOnCuts', 'volume', 'selectedMesh', 'hoveredMesh', 'isolated', 'mode', 'compareStage'];
const SCENE_IMAGE_KEYS: (keyof ViewState)[] = ['seriesId', 'frames', 'frameWindows', 'windows', 'axes'];
const OVERLAY_KEYS: (keyof ViewState)[] = ['contours', 'crosshair', 'overlayText', 'labels', 'names', 'selectedMesh', 'selectedTrajectory', 'selectedMeasurement', 'tool', 'cursor', 'selectedSegmentation'];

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
    useOptions.subscribe((state, before) => {
      redrawOverlays(); // the handles and outlines of the tool
      if (state.corridor !== before.corridor) queueAnalysis();
    }),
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
          if (!next) {
            current.images.forget(old.id);
            current.masks.forget(old.id);
          } else if (JSON.stringify(next.to_world) !== JSON.stringify(old.to_world)) {
            current.images.place(next);
            // Masks keep their voxels, also strokes that are not stored yet, and move with their series.
            current.masks.place(next);
          }
        }
        for (const old of before.segmentations) if (!state.segmentations.some((s) => s.id === old.id)) current.masks.remove(old.id);
        loadMasks();
        redrawSlices();
      }
      if (state.meshes !== before.meshes) followMeshes(state.meshes, before.meshes);
      if (state.tractograms !== before.tractograms) {
        redrawAll();
        queueAnalysis();
      }
      if (state.ended && state.ended !== before.ended) sayEnded(state.ended);
      // The person may change the case again: edits of masks that had to wait are stored.
      if (before.readOnly && !state.readOnly) void saveMasks();
    }),
    // A mask can be the first thing that is refused after access to the case has ended.
    useMaskEdit.subscribe((state, before) => state.failure !== before.failure && state.failure && void checkAccess().catch(() => undefined)),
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

/**
 * Loads the masks that are shown; the selected one first, and also while it is still empty, so that
 * it can be painted. One that is here, or on its way, and was emptied elsewhere gets that version.
 */
export function loadMasks(): void {
  const { segmentations } = useCase.getState();
  const { hiddenMasks, selectedSegmentation, seriesId } = view();
  const rank = (s: Segmentation) => (s.id === selectedSegmentation ? 0 : s.series_id === seriesId ? 1 : 2);
  const isHere = (s: Segmentation) => session().masks.isLoaded(s) || session().masks.arriving(s.id);
  const wanted = segmentations.filter((s) => !hiddenMasks[s.id] && (s.voxel_count > 0 || s.id === selectedSegmentation || isHere(s))).sort((a, b) => rank(a) - rank(b));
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
  let thumbnail = setTimeout(function take() {
    if (pictureArrived()) void storeThumbnail(caseId);
    else thumbnail = setTimeout(take, 2000);
  }, 12_000);
  return () => {
    clearTimeout(thumbnail);
    document.removeEventListener('visibilitychange', hidden);
    stops.forEach((f) => f());
    store();
  };
}

/** What the picture for the case list shows: the 3D model, or the axial slice when there is none. */
function pictured(): { scene: ScenePane | null; slice?: SlicePane } {
  const scene = currentStage().objects.some((o) => o.visible) ? mainScene() : null;
  return scene ? { scene } : { scene, slice: [...slicePanes].find((p) => p.kind === SLICE_KINDS[0]) };
}
/**
 * Whether all of it is there, in full detail. Without one of its structures the picture looks as complete as any other.
 * What could not be loaded does not arrive, and the picture from before stays.
 */
function pictureArrived(): boolean {
  const { meshes, images } = session();
  const { scene, slice } = pictured();
  const stage = currentStage();
  const { isolated } = view();
  const shown = scene ? stage.objects.filter((o) => o.visible && (!isolated || isolated.includes(o.mesh_id))) : [];
  const series = scene ? imagesInScene([stage]) : slice?.series ? [slice.series] : [];
  return shown.every((o) => meshes.exact(o.version_id)) && series.every((s) => images.peek(s.id, frameOf(s))) && (!scene || tractsInView().every((t) => useTracts.getState().loaded[t.id]));
}
export async function storeThumbnail(caseId: string): Promise<void> {
  // What has just arrived is drawn with the next frame.
  redrawAll();
  await new Promise((resolve) => requestAnimationFrame(resolve));
  const { readOnly, case: record } = useCase.getState();
  if (readOnly || record?.id !== caseId || !hasSession() || document.visibilityState !== 'visible') return;
  const { scene, slice } = pictured();
  const source = (scene ?? slice)?.snapshot();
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
