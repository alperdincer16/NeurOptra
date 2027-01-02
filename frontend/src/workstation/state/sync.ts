/**
 * Saving. Geometry is stored first, as immutable versions; then the plan that refers to it.
 * The user can go on working meanwhile: what changed since is saved in the next round.
 *
 * A refusal is not the end of the work. When there was no answer, saving is tried again. What
 * somebody else has changed is taken over, or the user decides about it. Work that its plan cannot
 * hold any more can be kept as a new plan.
 */
import { confirm, toast } from '@/components/ui';
import { api, ApiError } from '@/lib/api/client';
import type { Plan, PlanData } from '@/lib/api/types';
import { useAuth } from '@/lib/auth';
import { caseId, checkAccess, findMesh, isReserved, OWNER_ONLY, putPlan, refreshPlans, takeRefusal, uncovered, useCase, withinCase } from './case';
import { Again, decideCorrection, disputedIn, dropShapes, dropStructure, forgetCorrections, Missing, noAnswer, noteStored, settle, storeGeometry, takeBack, withdraw } from './corrections';
import { withFinalIds } from './ids';
import { pending, useBusy } from './operations';
import { inOneLine, usePlan, type Conflict, type PlanDocument, type PlanMeta } from './plan';
import { referencedIds } from './plan-data';
import { absent, ownShapes, type LeftOut } from './rescue';
import { loadPlan, openedAs, showPlan } from './show-plan';
import { useUi } from './ui';

const QUIET_MS = 2500;
const LONGEST_MS = 20_000;

let timer: ReturnType<typeof setTimeout> | undefined;
let dirtySince = 0;
let running: Promise<void> | null = null;
/** This save has sent the plan itself. What else is heard of it until the save has ended can be older or newer than the answer. */
let sending = false;
let failures = 0;
/** Counts the plans that were opened. A save that is still under way belongs to the plan it began with. */
let opened = 0;

/** What is known about the plan that is open. Another one starts without any of it. */
const nothingKnown = () => {
  const { meta } = usePlan.getState();
  const origin = openedAs();
  return {
    /** Whether it was the preferred plan when the server last said so. Others can move the mark, so only a change made here is sent. */
    preferred: meta.preferred,
    /** The content the server has, as far as it is known */
    stored: origin?.data && origin.id === meta.id ? textOf(origin.data, origin) : null,
    /** What was sent without getting an answer, with the mark the plan had here then. The server can have any of it. */
    sent: new Map<string, Set<boolean>>(),
    /** A new plan that was asked for without getting an answer, what it has in it, and the plans there were before: it can exist all the same */
    asked: null as { name: string; text: string; others: string[] } | null,
    /** The steps of the history that are stored */
    steps: new Set<string>(),
    /** The plan as it was when the user agreed to give it up, so that the question is asked once */
    givenUp: null as Content | null,
    /** The plan as it is when it differs from the stored one only because it followed the case: nobody here has changed anything */
    followed: null as string | null,
    /** The reference series of the case when the plan was opened, which its positions are relative to */
    reference: useCase.getState().case?.reference_series_id ?? undefined,
  };
};
let known = nothingKnown();
const MOST_SENT = 20;
function noteSent(text: string, preferred: boolean): void {
  known.sent.set(text, (known.sent.get(text) ?? new Set()).add(preferred));
  // The first one is the most likely to have arrived: it was on its way when the connection broke.
  if (known.sent.size > MOST_SENT) known.sent.delete([...known.sent.keys()][1]);
}

/** The content of a plan as one text. The step that is shown does not count: looking is no change. */
function textOf(data: PlanData | null, { name, description, approach }: Pick<Plan, 'name' | 'description' | 'approach'>): string {
  return JSON.stringify([{ ...data, active_stage_id: null }, name, description || null, approach || null]);
}
/** All that a save would take care of */
interface Content { document: PlanDocument; meta: PlanMeta }
const content = (): Content => {
  const { document, meta } = usePlan.getState();
  return { document, meta };
};
const contentsOf = ({ document, meta }: Content): string => JSON.stringify([textOf(document.data, meta), document.corrected, meta.preferred]);
const contents = (): string => contentsOf(content());

/** Saves shortly after the last change, and at least every 20 seconds while changes go on. */
export function startAutosave(): () => void {
  forget();
  const stops = [
    usePlan.subscribe((state, before) => {
      const changed = state.document !== before.document;
      // Document and description are new and nothing can be undone: another plan was opened.
      if (changed && state.meta !== before.meta && !state.past.length && !state.future.length) forget();
      // The correction in question was undone: there is nothing to decide any more.
      if (changed && state.status === 'conflict' && state.conflict?.kind === 'correction' && !disputedIn(state.document)) return goOn();
      if (state.status !== 'dirty' || useCase.getState().readOnly) return;
      if (before.status !== 'dirty') dirtySince = Date.now();
      if (changed || before.status !== 'dirty' || state.meta !== before.meta) schedule(Math.min(QUIET_MS, Math.max(0, dirtySince + LONGEST_MS - Date.now())));
    }),
    // The person may change the case again: what had to wait is stored.
    useCase.subscribe((state, before) => before.readOnly && !state.readOnly && hasUnsaved() && void save()),
    useCase.subscribe((state, before) => state.plans !== before.plans && followMark()),
    // The owner lets others change the structure again.
    useCase.subscribe((state, before) => {
      const { status, conflict, document } = usePlan.getState();
      if (state.meshes !== before.meshes && status === 'conflict' && conflict?.kind === 'correction' && !disputedIn(document)) goOn();
    }),
  ];
  const warn = (event: BeforeUnloadEvent) => {
    if (hasUnsaved() || pending.current) event.preventDefault();
  };
  const hidden = () => document.visibilityState === 'hidden' && hasUnsaved() && !isGivenUp() && void save();
  window.addEventListener('beforeunload', warn);
  document.addEventListener('visibilitychange', hidden);
  return () => {
    stops.forEach((stop) => stop());
    clearTimeout(timer);
    forget();
    window.removeEventListener('beforeunload', warn);
    document.removeEventListener('visibilitychange', hidden);
  };
}
/** What is known of the plan that was open goes with it; a save of it that is still under way writes nothing here any more. */
function forget(): void {
  opened += 1;
  failures = 0;
  known = nothingKnown();
  forgetCorrections();
}
const schedule = (ms: number) => {
  clearTimeout(timer);
  timer = setTimeout(() => void save(), ms);
};

/** Whether something here is not stored. Of a case that can only be viewed, that is what was done while it could be changed. */
export const hasUnsaved = (): boolean => {
  const { readOnly, ended } = useCase.getState();
  return usePlan.getState().status !== 'saved' && (!readOnly || (ended !== null && known.followed !== contents()));
};
/** The steps of the history that are not stored, for a message */
export const unsavedSteps = (): string[] => [...new Set(usePlan.getState().past.filter((entry) => !known.steps.has(entry.id)).map((entry) => entry.label))];
/** Whether the user has agreed to lose what is not stored of the plan as it is now. Ids can have become final since. */
export const isGivenUp = (): boolean => known.givenUp !== null && contentsOf(withFinalIds(known.givenUp)) === contents();
/** Whether nobody here has changed anything that is not stored. What the plan took over from the case, it takes over again when it is opened. */
export const hasOnlyFollowed = (): boolean => known.followed !== null && known.followed === contents();

/** For what the plan takes over from the case. As long as nothing else is new here, a newer version of the plan simply takes its place. */
export function following(change: () => void): void {
  const isFollowed = usePlan.getState().status === 'saved' || hasOnlyFollowed();
  change();
  if (isFollowed) known.followed = contents();
}

/** Whether the server has the plan as the preferred one. A mark that was changed here and is not stored yet stays. */
function hearMark(told: boolean): void {
  const { meta } = usePlan.getState();
  const isOwn = meta.preferred !== known.preferred;
  known.preferred = told;
  for (const text of known.sent.keys()) known.sent.set(text, new Set([told])); // whatever was sent is older
  if (!isOwn && told !== meta.preferred) following(() => usePlan.setState({ meta: { ...meta, preferred: told } }));
}
/** The list of plans is newer: somebody else has moved the mark, or another plan got it here. */
function followMark(): void {
  const { id } = usePlan.getState().meta;
  const listed = useCase.getState().plans.find((plan) => plan.id === id);
  const isOpen = sending || [...known.sent.values()].some((marks) => marks.has(!known.preferred)); // a change of the mark got no answer
  if (listed && !isOpen) hearMark(listed.is_preferred);
}

/** Saves now. Resolves when everything up to this moment is stored, or saving failed. */
export async function save(): Promise<void> {
  // Nothing is stored before the user has decided about a conflict, also one that came up while this waited, or while the plan is being deleted.
  const waits = () => useCase.getState().readOnly || ['conflict', 'paused'].includes(usePlan.getState().status);
  if (waits()) return;
  clearTimeout(timer);
  while (running) await running;
  if (waits() || !hasUnsaved()) return;
  await alone(run);
}
/** Resolves when nothing is being stored or taken back any more. */
export async function idle(): Promise<void> {
  while (running) await running;
}
/** One task at a time tells the server what is done here. */
async function alone(task: () => Promise<void>): Promise<void> {
  while (running) await running;
  running = task().finally(() => {
    running = null;
    sending = false;
  });
  await running;
}

/** What a plan took over from the case when it was opened is on the screen, and the server has not heard of it. */
function markTakenOver(): void {
  const { document, meta, status } = usePlan.getState();
  if (useCase.getState().readOnly || status !== 'saved' || known.stored === null || textOf(document.data, meta) === known.stored) return;
  following(() => usePlan.setState({ status: 'dirty' }));
}
/** For everything the server does with a plan: it must know the plan exactly as it is shown. */
export async function ensureStored(): Promise<string> {
  const checkCase = withinCase();
  // A new plan without changes has never been stored.
  if (!usePlan.getState().meta.id && !useCase.getState().readOnly) usePlan.setState({ status: 'dirty' });
  // Something may change while saving, and a newer version can take the place of this one.
  for (let i = 0; i < 3; i++) {
    markTakenOver();
    if (i && usePlan.getState().status !== 'dirty') break;
    await save();
    checkCase();
  }
  const { meta, saveError } = usePlan.getState();
  const { readOnly, ended } = useCase.getState();
  if (!meta.id || hasUnsaved()) throw new Error(ended ?? saveError ?? (readOnly ? 'This case has no saved plan yet, and you can only view it.' : 'The plan could not be saved.'));
  await takeNewer();
  checkCase();
  return meta.id;
}
/** Whether this person could not change the case at any time since it was opened. Nothing that they do here can be stored. */
const onlyLooks = (): boolean => useCase.getState().readOnly && useCase.getState().ended === null;
/** Whether somebody who may only look has measured or noted something. What they have hidden or colored is no work that could be lost. */
function hasOwnMarks(): boolean {
  const marks = (data: PlanData | null | undefined) => (data?.stages ?? []).flatMap(({ measurements, annotations }) => [...measurements, ...annotations]).map((mark) => JSON.stringify(mark));
  const before = new Set(marks(openedAs()?.data));
  return marks(usePlan.getState().document.data).some((mark) => !before.has(mark));
}
/** Everything here is stored, so saving has not found out whether somebody else stored the plan since. Their version is opened, and whoever asked for something looks at it first. */
async function takeNewer(): Promise<void> {
  await refreshPlans();
  const { id, revision } = usePlan.getState().meta;
  const listed = useCase.getState().plans.find((plan) => plan.id === id);
  if (!listed || listed.revision <= revision) return;
  following(() => undefined); // nothing is new here, so that version simply takes the place of this one
  const plan = opened;
  const gone = () => plan !== opened;
  let same = true;
  const look = () => alone(async () => {
    same = await compare({ gone, renewed: false });
  });
  if (onlyLooks() && !hasOwnMarks()) known.followed = contents();
  await look();
  const question = {
    title: 'A newer version of this plan was stored elsewhere',
    body: 'You can only view this case, so what you measured or noted here cannot be stored. It is lost when the newer version opens.',
    confirmLabel: 'Open the newer version',
  };
  if (!same && !gone() && onlyLooks() && hasOwnMarks() && (await askUnsaved(question, () => !gone(), usePlan))) {
    known.followed = contents();
    await look();
  }
  if (!same) throw new Error(usePlan.getState().saveError ?? 'A newer version of this plan was stored elsewhere. Look at it first, then try again.');
}

/**
 * Asks whether something that is not stored may be lost. Null: that is not the question any more. The dialog closes by
 * itself once everything is stored, and while the page waits out of sight for somebody to sign in, nobody is asked.
 */
export async function askUnsaved(question: Parameters<typeof confirm>[0], isUnsaved: () => boolean, changes: { subscribe(listener: () => void): () => void }): Promise<boolean | null> {
  if (useAuth.getState().covered) {
    await uncovered();
    return useAuth.getState().auth?.user ? null : false;
  }
  const over = new AbortController();
  // The case as well: for somebody else who has signed in, nothing here is a question.
  const stops = [changes, useCase].map((store) => store.subscribe(() => isUnsaved() || over.abort()));
  const ok = await confirm(question, over.signal);
  stops.forEach((stop) => stop());
  return over.signal.aborted ? null : ok;
}
/**
 * Before another plan takes the place of the open one, or the workstation is left: what a tool
 * still holds back is finished, and what is not saved yet is stored. When that is not possible the
 * user decides whether those changes may go. False means: stay with this plan.
 */
export async function leavePlan(): Promise<boolean> {
  // While this waits for the server or for the user, the work can go on: whatever is new then goes the same way.
  for (let tries = 0; ; ) {
    await pending.current?.finish();
    const working = useBusy.getState().label;
    if (working) {
      // Its result belongs to this plan.
      toast.info('Please wait', { description: `“${working}” is still running.` });
      return false;
    }
    if (running) {
      await running; // when two plans are chosen one after the other, this can be what the first question has led to
      continue;
    }
    if (!hasUnsaved() || isGivenUp()) return true;
    const { status, saveError, meta } = usePlan.getState();
    if (status === 'conflict') {
      useUi.setState({ dialog: 'conflict' }); // it offers the ways out
      return false;
    }
    if (tries === 0 || (tries < 3 && status === 'dirty')) {
      tries += 1;
      await save();
      continue;
    }
    if (hasOnlyFollowed()) return true;
    const ok = await askUnsaved({
      title: `“${meta.name}” is not saved`,
      body: `${useCase.getState().ended ?? saveError ?? 'The latest changes are not stored yet.'} If you go on, ${meta.id ? 'the changes since it was last saved are lost' : 'this plan is lost'}.`,
      confirmLabel: 'Discard changes',
      danger: true,
    }, hasUnsaved, usePlan);
    if (ok === null) continue;
    if (!ok) return false;
    // A save can still be under way. Whatever is done until it has ended is not part of the answer.
    const agreed = content();
    const plan = opened;
    await alone(async () => {
      if (plan !== opened || !hasUnsaved()) return; // it was stored while the question was open
      clearTimeout(timer);
      known.givenUp = agreed;
      usePlan.setState({ retrying: false });
      await takeBack();
    });
  }
}
/** The open plan was deleted: nothing of it is stored or asked about. */
export async function dropPlan(): Promise<void> {
  await dropWork();
  // Somebody else deleted it, and the user discards what is not stored. Corrections that are in the case already are part of that.
  if (usePlan.getState().conflict?.kind === 'deleted') await alone(takeBack);
}
/** Nothing that is held back or computed for this plan may reach the one that takes its place. */
async function dropWork(): Promise<void> {
  pending.current?.drop();
  await pending.current?.finish(); // strokes that are being written already cannot be dropped: they go with this plan
  await endWork();
}
/** Stops the calculation that is running, or waits until it has ended when it cannot be stopped. */
export async function endWork(): Promise<void> {
  useBusy.getState().stop?.();
  while (useBusy.getState().label) {
    await new Promise<void>((resolve) => {
      const stop = useBusy.subscribe(({ label }) => {
        if (label) return;
        stop();
        resolve();
      });
    });
    // What it has computed is written right after the task has ended.
    await new Promise((resolve) => setTimeout(resolve));
  }
}

// ------------------------------------------------------------- storing

/** The case can change again and again while the plan is being stored. */
const MOST_ROUNDS = 8;
interface Attempt {
  /** Another plan may be opened while this one is being stored. Nothing of this one is written into it. */
  gone: () => boolean;
  /** Shapes that the server had lost were given to it again */
  renewed: boolean;
}
async function run(): Promise<void> {
  const plan = opened;
  const attempt: Attempt = { gone: () => plan !== opened, renewed: false };
  for (let round = 1; ; round++) {
    usePlan.setState({ status: 'saving', saveError: null, retrying: false });
    try {
      return await store(attempt);
    } catch (error) {
      if (attempt.gone()) return;
      try {
        if (!(await sortOut(error, attempt)) || attempt.gone()) return;
        if (round === MOST_ROUNDS) throw new Error('The case is being changed at the same time. Try again in a moment.');
      } catch (last) {
        if (!attempt.gone()) failed(last);
        return;
      }
    }
  }
}

async function store({ gone }: Attempt): Promise<void> {
  await settle(gone);
  if (gone()) return;
  dropShapes();
  const { document, past } = usePlan.getState();
  const meshId = disputedIn(document);
  if (meshId) {
    // The question is about what others have made. A correction from here that was undone since is none of it.
    if (await withdraw(meshId, gone)) throw new Again();
    return void decide({ kind: 'correction', meshId });
  }
  if (!usePlan.getState().meta.id && !(await createPlan(document.data, gone))) return;
  const stored = await storeGeometry(document, gone);
  if (!stored) return;

  const { meta, savedAt } = usePlan.getState();
  const text = textOf(stored.data, meta);
  const marked = meta.preferred !== known.preferred;
  let answer = { revision: meta.revision, is_preferred: known.preferred, updated_at: savedAt };
  // When only the case had to be told, the plan is stored as it is. As long as it is open what became of an earlier save, the server can have something else.
  if (marked || text !== known.stored || known.sent.size) {
    const isOwn = contentsOf({ document: stored, meta }) !== known.followed;
    sending = true;
    const saved = await api.plans.save(meta.id!, {
      revision: meta.revision,
      name: meta.name,
      description: meta.description ?? undefined,
      approach: meta.approach ?? undefined,
      is_preferred: marked ? meta.preferred : undefined,
      data: stored.data,
      reference_series_id: known.reference,
    }).catch((error: unknown) => {
      if (noAnswer(error) && !gone()) {
        noteSent(text, meta.preferred);
        // The server can have a change that was made here. Who takes it back changes something, also when the plan is as it was before.
        if (isOwn) known.followed = null;
      }
      throw error;
    });
    putPlan(saved);
    if (gone()) return;
    answer = saved;
  }
  failures = 0;
  noteStored(stored);
  noteMark(answer.is_preferred);
  Object.assign(known, { stored: text, sent: new Map(), followed: null, steps: new Set(past.map((entry) => entry.id)) });
  usePlan.setState((state) => {
    const preferred = state.meta.preferred === meta.preferred ? answer.is_preferred : state.meta.preferred;
    // Something may have changed while saving; compare what was sent with what is there now.
    const same = preferred === answer.is_preferred && textOf(state.document.data, state.meta) === text && JSON.stringify(state.document.corrected) === JSON.stringify(stored.corrected);
    return { meta: { ...state.meta, revision: answer.revision, preferred }, savedAt: answer.updated_at, status: same ? 'saved' : 'dirty' };
  });
  if (usePlan.getState().status === 'dirty') schedule(QUIET_MS);
}
/** The server says whether this is the preferred plan. When it has lost the mark, the list shows which other plan has got it. */
function noteMark(told: boolean): void {
  if (known.preferred && !told) void refreshPlans().catch(() => undefined);
  known.preferred = told;
}

/** What a new plan can begin with: the steps before the first one with a surface that the server does not have yet. Such a surface needs the plan it belongs to. */
function firstContent(data: PlanData): PlanData {
  const isStored = (id: string) => !id.startsWith('local-');
  const end = data.stages.findIndex((stage) => {
    const { meshes, versions } = referencedIds({ ...data, stages: [stage] });
    return ![...meshes, ...versions].every(isStored);
  });
  const stages = end < 0 ? data.stages : data.stages.slice(0, end);
  const active = stages.find((stage) => stage.id === data.active_stage_id) ?? stages.at(-1);
  return { ...data, stages, active_stage_id: active?.id ?? null, critical_mesh_ids: data.critical_mesh_ids.filter(isStored) };
}
/** False when another plan was opened meanwhile. The new one exists then, but it is not this one. */
async function createPlan(content: PlanData, gone: () => boolean): Promise<boolean> {
  const { meta } = usePlan.getState();
  const body = { name: meta.name, approach: meta.approach ?? undefined, description: meta.description ?? undefined, data: firstContent(content), reference_series_id: known.reference };
  const others = useCase.getState().plans.map((plan) => plan.id);
  const plan = (known.asked && (await lostPlan(known.asked))) ?? await api.plans.create(caseId(), body).catch((error: unknown) => {
    known.asked = noAnswer(error) ? { name: meta.name, text: textOf(body.data, meta), others } : null;
    throw error;
  });
  putPlan(plan);
  if (gone()) return false;
  Object.assign(known, { asked: null, stored: plan.data && textOf(plan.data, plan) });
  usePlan.setState((state) => ({ meta: { ...state.meta, id: plan.id, revision: plan.revision }, savedAt: plan.updated_at }));
  hearMark(plan.is_preferred);
  const url = new URL(window.location.href);
  url.searchParams.set('plan', plan.id);
  window.history.replaceState(null, '', url);
  return true;
}
/** The new plan of which the server never said that it made it. Steps have ids of their own, so that its content tells it from any other. */
async function lostPlan({ name, text, others }: { name: string; text: string; others: string[] }): Promise<Plan | undefined> {
  await refreshPlans();
  const me = useAuth.getState().auth?.user?.id;
  for (const { id } of useCase.getState().plans.filter((plan) => plan.name === name && (!me || plan.created_by.id === me) && !others.includes(plan.id))) {
    const plan = await api.plans.get(id).catch(absent);
    if (plan && textOf(plan.data, plan) === text) return plan;
  }
  return undefined;
}

// ----------------------------------------------------------- refusals

function failed(error: unknown): void {
  failures += 1;
  const retrying = noAnswer(error) || (error instanceof ApiError && error.status === 429);
  usePlan.setState({ status: 'failed', saveError: error instanceof Error ? error.message : 'Saving failed.', retrying });
  // What the server has refused it will refuse again.
  if (retrying || !(error instanceof ApiError)) schedule(Math.min(60_000, 3000 * 2 ** failures));
}

/**
 * What stopped an attempt. True: it is out of the way, and storing starts anew. False: the user has
 * to decide first, or nothing is left to do. What cannot be sorted out is thrown.
 */
async function sortOut(error: unknown, attempt: Attempt): Promise<boolean> {
  if (error instanceof Again) return true;
  if (error instanceof ApiError) {
    if (error.code === 'revision_conflict') return compare(attempt).catch((cause: unknown) => sortOut(cause, attempt));
    if (takeRefusal(error)) throw error;
    const { missing } = (error.body ?? {}) as { missing?: string[] };
    // Shapes went with another plan: of this one, or the surface that a new one was made from.
    const lost = error.code === 'unknown_mesh_version' || error.fields.some(({ field }) => field === 'parent_version_id');
    if (lost && !attempt.renewed && !missing?.some((id) => id.startsWith('local-'))) {
      attempt.renewed = true;
      sayLeft(await ownShapes(null, true, missing));
      return true;
    }
  }
  // A plan or a case that is gone answers like one that never was, and so do the objects that went with it.
  if (!(error instanceof Missing || (error instanceof ApiError && (error.status === 404 || error.fields.some(({ field }) => field === 'plan_id'))))) throw error;
  await checkAccess();
  if (attempt.gone()) return false;
  const { ended } = useCase.getState();
  if (ended) throw new Error(ended);
  await refreshPlans();
  if (attempt.gone()) return false;
  const { id } = usePlan.getState().meta;
  if (id && !useCase.getState().plans.some((plan) => plan.id === id)) return decide({ kind: 'deleted' });
  if (!(error instanceof Missing)) throw error;
  dropStructure(error.meshId);
  return true;
}

/** The server has another version of the plan: what was sent from here without an answer, the same with another mark, or the work of somebody else. */
async function compare({ gone }: Attempt): Promise<boolean> {
  const plan = await api.plans.get(usePlan.getState().meta.id!);
  if (gone()) return false;
  const text = textOf(plan.data, plan);
  // With the content of before, somebody else has only moved the mark.
  const marks = known.sent.get(text) ?? (text === known.stored ? new Set([known.preferred]) : null);
  if (marks) {
    const { revision, preferred } = usePlan.getState().meta;
    // The mark was changed here, and is as it was. Either somebody has changed it back since, or that request never arrived.
    const isAsBefore = preferred !== known.preferred && marks.has(preferred) && plan.is_preferred === known.preferred;
    const arrived = !isAsBefore || (await ownRevisionAfter(plan.id, revision)) === revision + 1;
    if (gone()) return false;
    putPlan(plan);
    noteMark(plan.is_preferred);
    Object.assign(known, { stored: text, sent: new Map(), followed: null });
    usePlan.setState(({ meta }) => {
      const markedSince = !arrived || marks.size > 1 || !marks.has(meta.preferred);
      return { meta: { ...meta, revision: plan.revision, preferred: markedSince ? meta.preferred : plan.is_preferred }, savedAt: plan.updated_at };
    });
    return true;
  }
  const onlyFollowed = () => hasOnlyFollowed() && !pending.current && !useBusy.getState().label;
  if (onlyFollowed()) {
    const loaded = await loadPlan(plan.id);
    if (gone()) return false;
    if (onlyFollowed()) {
      showPlan(loaded, { stageId: usePlan.getState().document.data.active_stage_id });
      toast.info('A newer version of this plan is open', { description: `It was stored elsewhere in the meantime. ${useCase.getState().readOnly ? 'Everything is shown as it was stored.' : 'You had not changed anything here since you last saved.'}` });
      return false;
    }
  }
  // Somebody who may only look cannot keep a version of their own.
  return onlyLooks() ? false : decide({ kind: 'changed' });
}

/** The first version after `revision` that this person has stored. Undefined when there is none. */
export async function ownRevisionAfter(id: string, revision: number): Promise<number | undefined> {
  const me = useAuth.getState().auth?.user?.id;
  const own = (await api.plans.versions(id)).filter((version) => version.revision > revision && version.created_by?.id === me);
  return own.map((version) => version.revision).sort((a, b) => a - b)[0];
}

const WHY: Record<Conflict['kind'], string> = {
  changed: 'This plan was saved elsewhere in the meantime.',
  deleted: 'This plan was deleted in the meantime.',
  correction: 'A structure that you corrected here was changed elsewhere in the meantime.',
};
function decide(conflict: Conflict): false {
  const mesh = conflict.kind === 'correction' ? findMesh(conflict.meshId) : undefined;
  usePlan.setState({ status: 'conflict', conflict, saveError: mesh && isReserved(mesh) ? `“${mesh.name}” cannot get your correction. ${OWNER_ONLY}` : WHY[conflict.kind] });
  useUi.setState({ dialog: 'conflict' }); // nothing is saved from here on until this is decided
  return false;
}
const closeQuestion = (): void => useUi.setState((state) => (state.dialog === 'conflict' ? { dialog: null } : state));
/** A conflict is over: the plan is saved like after any other change. */
function goOn(): void {
  usePlan.setState({ status: 'dirty', conflict: null, saveError: null });
  closeQuestion();
}

/** The user has chosen between a correction made here (`mine`) and what the case has now of the structure. */
export async function chooseCorrection(mine: boolean | 'here'): Promise<void> {
  const { status, conflict } = usePlan.getState();
  if (status !== 'conflict' || conflict?.kind !== 'correction') return;
  decideCorrection(conflict.meshId, mine);
  // Without the correction the conflict has ended already.
  if (usePlan.getState().status === 'conflict') goOn();
  await save();
}

const sayLeft = ({ left, measurements }: LeftOut): void => {
  const named = (names: string[]) => names.map((name) => `“${name}”`).join(', ');
  if (left.length) toast.warn('Some steps could not be kept', { description: `The server has deleted their shapes, and this window no longer had them: ${named(left)}.`, durationMs: 60_000 });
  if (measurements.length) toast.warn('Some measurements could not be kept', { description: `The server has deleted the surfaces they were taken on: ${named(measurements)}.`, durationMs: 60_000 });
};
/**
 * Somebody else changed or deleted the plan: keep this work as a new plan. The objects it made
 * belong to the plan they were stored with, so the new plan gets copies of its own.
 */
export async function saveAsBranch(name: string): Promise<void> {
  // A second answer to the same question would make the plan twice.
  if (usePlan.getState().status !== 'conflict') return;
  const working = useBusy.getState().label;
  // Running work still knows the objects by the ids they have now.
  if (working) throw new Error(`“${working}” is still running. Try again when it has finished.`);
  // Copying is work like any other: nothing else starts meanwhile, and no surface is let go of.
  useBusy.setState({ label: 'Copying the objects of the plan', since: performance.now() });
  let left: LeftOut;
  try {
    // A save that is still under way stores objects with the plan of before.
    while (running) await running;
    // What a tool still holds back is part of this work as well.
    await pending.current?.finish();
    const { meta, conflict } = usePlan.getState();
    left = await ownShapes(meta.id, conflict?.kind === 'deleted');
  } finally {
    useBusy.setState({ label: null });
  }
  Object.assign(known, { stored: null, sent: new Map(), asked: null, steps: new Set(), preferred: false });
  usePlan.setState((state) => ({ meta: { ...state.meta, id: null, name: inOneLine(name), revision: 0, preferred: false }, status: 'dirty', conflict: null, saveError: null }));
  sayLeft(left);
  await save();
  const { status, saveError, meta } = usePlan.getState();
  if (status === 'conflict') return; // the next question is open
  closeQuestion();
  if (meta.id && status !== 'failed') return;
  // The conflict is decided all the same: what is left is a new plan that is not stored yet.
  throw new Error(`“${name}” is open here, but it is not stored yet. ${useCase.getState().ended ?? saveError ?? 'Saving failed.'}`);
}

/** Somebody else changed the plan: take their version and drop the changes made here. */
export async function reloadPlan(): Promise<void> {
  const { id } = usePlan.getState().meta;
  if (!id) return;
  const plan = opened;
  const gone = () => plan !== opened;
  const loaded = await loadPlan(id).catch(async (error: unknown) => {
    if (gone()) return null;
    // Deleted since the conflict arose: there is nothing to open, and another question.
    if (error instanceof ApiError && error.status === 404) await sortOut(error, { gone, renewed: true });
    throw error;
  });
  // The workstation was left meanwhile. What is open now is not what the person has given up.
  if (!loaded || gone()) return;
  await dropWork();
  await alone(takeBack);
  showPlan(loaded, { stageId: usePlan.getState().document.data.active_stage_id });
}
