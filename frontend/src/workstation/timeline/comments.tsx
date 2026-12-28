'use client';
/** Comments of the case, with the place in the anatomy and the step they refer to. */
import clsx from 'clsx';
import { Check, MapPin, RotateCcw, Trash2 } from 'lucide-react';
import { useEffect, useState } from 'react';
import { Button, Checkbox, confirm, IconButton, Spinner, TextArea, toast } from '@/components/ui';
import { api } from '@/lib/api/client';
import type { Comment } from '@/lib/api/types';
import { useAuth } from '@/lib/auth';
import { formatDateTime, formatRelative } from '@/lib/format';
import { queries } from '@/lib/queries';
import { setResource, useResource } from '@/lib/resource';
import { formatPoint } from '@/lib/vec';
import { refreshPlans, useCase } from '../state/case';
import { usePlan, useStage } from '../state/plan';
import { hasUnsaved, save } from '../state/sync';
import { setView, useView, view } from '../state/view';
import { switchPlan } from '../state/workspace';
import { commentPlace } from './comment-place';
import { player } from './player';

const put = (caseId: string, saved: Comment) =>
  setResource<Comment[]>(queries.comments(caseId).key, (list) => (list.some((c) => c.id === saved.id) ? list.map((c) => (c.id === saved.id ? saved : c)) : [...list, saved]));

export function Comments() {
  const id = useCase((s) => s.case!.id);
  const comments = useResource(queries.comments(id), { pollMs: 20_000 });
  const mayComment = useAuth((s) => s.auth?.user?.role !== 'viewer');
  const [resolved, setResolved] = useState(false);
  const all = comments.data ?? [];
  const shown = all.filter((c) => resolved || !c.resolved).toSorted((a, b) => b.created_at.localeCompare(a.created_at));
  const closed = all.filter((c) => c.resolved).length;
  const fresh = useKnownPlans(shown);
  return (
    <div className="flex h-full">
      <div className="flex min-w-0 flex-1 flex-col">
        <ul className="scroll-slim min-h-0 flex-1 overflow-y-auto">
          {comments.loading && <li className="flex items-center gap-2 p-3 text-[13px] text-dim"><Spinner size={13} />Loading comments</li>}
          {comments.error && <li className="p-3 text-[13px] text-danger">Comments could not be loaded. {comments.error.message}</li>}
          {comments.data && !shown.length && <li className="p-3 text-[13px] text-dim">{all.length ? 'All comments are resolved.' : 'No comments yet. Everyone with access to the case can read them.'}</li>}
          {shown.map((c) => <Entry key={c.id} caseId={id} comment={c} mayComment={mayComment} fresh={fresh} />)}
        </ul>
        {closed > 0 && <div className="border-t border-line px-3 py-1.5"><Checkbox checked={resolved} onChange={setResolved} label={`Show ${closed} resolved`} /></div>}
      </div>
      {mayComment && <Composer caseId={id} />}
    </div>
  );
}

/** Others may have made a plan since the list of plans was read: it is read again before a plan counts as deleted. True when that is done. */
function useKnownPlans(comments: Comment[]): boolean {
  const plans = useCase((s) => s.plans);
  const open = usePlan((s) => s.meta.id);
  const unknown = [...new Set(comments.map((c) => c.anchor?.plan_id).filter((id) => id && id !== open && !plans.some((plan) => plan.id === id)))].sort().join(' ');
  const [checked, setChecked] = useState('');
  useEffect(() => {
    if (unknown) refreshPlans().then(() => setChecked(unknown), () => undefined);
  }, [unknown]);
  return checked === unknown;
}

function Entry({ caseId, comment: c, mayComment, fresh }: { caseId: string; comment: Comment; mayComment: boolean; fresh: boolean }) {
  const { user } = useAuth((s) => s.auth) ?? { user: null };
  const owner = useCase((s) => s.case?.owner.id === user?.id);
  const plans = useCase((s) => s.plans);
  const planId = usePlan((s) => s.meta.id);
  const stages = usePlan((s) => s.document.data.stages);
  const { anchor } = c;
  const place = commentPlace(anchor, { id: planId, stages }, plans, fresh);
  const go = async () => {
    try {
      if (place.planId && !(await switchPlan(place.planId, place.stageId ?? undefined))) return;
    } catch (error) {
      return void toast.error('The plan was not opened', error);
    }
    if (!place.planId && place.stageId) player.show(place.stageId);
    if (anchor?.point) setView({ cursor: anchor.point });
  };
  const act = async (failed: string, task: () => Promise<void>) => {
    try {
      await task();
    } catch (error) {
      toast.error(failed, error);
    }
  };
  const remove = async () => {
    if (!(await confirm({ title: 'Delete this comment?', body: 'It is removed for everyone.', confirmLabel: 'Delete comment', danger: true }))) return;
    await act('The comment was not deleted', async () => {
      await api.collaboration.removeComment(c.id);
      setResource<Comment[]>(queries.comments(caseId).key, (list) => list.filter((other) => other.id !== c.id));
    });
  };
  return (
    <li className={clsx('group/comment border-b border-line px-3 py-2 text-[13px]', c.resolved && 'text-dim')}>
      <div className="flex items-center gap-2">
        <span className="font-medium">{c.user.full_name}</span>
        <time dateTime={c.created_at} title={formatDateTime(c.created_at)} className="text-xs text-faint">{formatRelative(c.created_at)}</time>
        {c.resolved && <span className="text-xs text-ok">Resolved</span>}
        <span className="ml-auto flex">
          {mayComment && <IconButton size="sm" label={c.resolved ? 'Reopen' : 'Resolve'} onClick={() => void act('The comment was not changed', async () => put(caseId, await api.collaboration.updateComment(c.id, { resolved: !c.resolved })))}>{c.resolved ? <RotateCcw size={13} /> : <Check size={14} />}</IconButton>}
          {mayComment && (owner || c.user.id === user?.id) && <IconButton size="sm" label="Delete comment" onClick={() => void remove()}><Trash2 size={13} /></IconButton>}
        </span>
      </div>
      <p className="whitespace-pre-wrap break-words">{c.body}</p>
      {place.lost && <p className="mt-0.5 text-xs text-faint">{place.lost}</p>}
      {place.text && <button type="button" onClick={() => void go()} className="mt-0.5 inline-flex items-center gap-1 text-xs text-accent hover:underline"><MapPin size={12} aria-hidden />{place.text}</button>}
    </li>
  );
}

function Composer({ caseId }: { caseId: string }) {
  const stage = useStage();
  const cursor = useView((s) => s.cursor);
  const phi = useCase((s) => s.case?.contains_phi ?? false);
  const [body, setBody] = useState('');
  const [pinned, setPinned] = useState(true);
  const [sending, setSending] = useState(false);
  const send = async () => {
    if (!body.trim() || sending) return;
    setSending(true);
    try {
      await save();
      const { id } = usePlan.getState().meta;
      // Others can only find the step when it is stored.
      const step = hasUnsaved() ? {} : { stage_id: stage.id };
      put(caseId, await api.collaboration.comment(caseId, { body: body.trim(), anchor: { ...(id ? { plan_id: id, ...step } : {}), ...(pinned ? { point: view().cursor } : {}) } }));
      setBody('');
    } catch (error) {
      toast.error('The comment was not added', error);
    } finally {
      setSending(false);
    }
  };
  return (
    <form className="flex w-80 shrink-0 flex-col gap-2 border-l border-line p-2.5" onSubmit={(e) => { e.preventDefault(); void send(); }}>
      <TextArea aria-label="New comment" className="flex min-h-14 flex-1 flex-col [&_textarea]:h-full [&_textarea]:resize-none [&_textarea]:text-[13px]" maxLength={10_000} value={body} onChange={(e) => setBody(e.target.value)} placeholder={phi ? 'Comment on this step' : 'Comment on this step. Do not identify the patient.'} onKeyDown={(e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); void send(); } }} />
      <div className="flex items-center gap-2">
        <span className="min-w-0 flex-1"><Checkbox checked={pinned} onChange={setPinned} label={<span className="num text-xs">At {formatPoint(cursor)}</span>} /></span>
        <Button type="submit" size="sm" variant="primary" loading={sending} disabled={!body.trim()}>Comment</Button>
      </div>
    </form>
  );
}
