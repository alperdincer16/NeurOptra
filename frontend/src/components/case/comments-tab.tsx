'use client';
import { Check, MapPin, MessageSquare, RotateCcw } from 'lucide-react';
import Link from 'next/link';
import { useState } from 'react';
import { workstationPath } from '@/components/cases/case-parts';
import { Badge, Button, confirm, EmptyState, Segmented, TextArea, toast } from '@/components/ui';
import { api } from '@/lib/api/client';
import type { Case, Comment, Plan } from '@/lib/api/types';
import { useAuth } from '@/lib/auth';
import { formatDateTime, formatRelative } from '@/lib/format';
import { initials } from '@/lib/labels';
import { queries } from '@/lib/queries';
import { setResource, useResource } from '@/lib/resource';
import { useSubmit } from '@/lib/use-submit';
import { Block, Loaded, type CaseTabProps } from './parts';

export function CommentsTab({ item, isOwner }: CaseTabProps) {
  const comments = useResource(queries.comments(item.id), { pollMs: 20_000 });
  const { data: plans } = useResource(queries.plans(item.id));
  const [show, setShow] = useState<'open' | 'all'>('open');
  const userId = useAuth((s) => s.auth?.user?.id);
  const role = useAuth((s) => s.auth?.user?.role);
  const list = comments.data ?? [];
  const resolved = list.filter((comment) => comment.resolved).length;
  const mayComment = role !== 'viewer';
  return (
    <div className="max-w-3xl">
      <Block
        title="Comments"
        description="Everyone with access to the case can read them. Comments on a point in the anatomy are placed in the workstation."
        actions={resolved > 0 && <Segmented size="sm" ariaLabel="Comments shown" value={show} onChange={setShow} options={[{ value: 'open', label: 'Open' }, { value: 'all', label: `All (${list.length})` }]} />}
      >
        <Loaded resource={comments} what="comments">
          {(entries) => {
            const shown = [...entries].filter((comment) => show === 'all' || !comment.resolved).sort((a, b) => a.created_at.localeCompare(b.created_at));
            return shown.length ? (
              <ul className="border-t border-line">
                {shown.map((comment) => <Entry key={comment.id} comment={comment} item={item} plans={plans} mine={comment.user.id === userId} mayResolve={mayComment} mayDelete={comment.user.id === userId || isOwner} />)}
              </ul>
            ) : (
              <EmptyState icon={<MessageSquare size={22} aria-hidden />} title={entries.length ? 'No open comments' : 'No comments yet'}>
                {entries.length ? 'Everything has been resolved.' : 'Ask a question or note what the next person should look at.'}
              </EmptyState>
            );
          }}
        </Loaded>
        {mayComment && <NewComment item={item} />}
      </Block>
    </div>
  );
}

const putInPlace = (caseId: string, saved: Comment) => setResource<Comment[]>(queries.comments(caseId).key, (list) => (list.some((entry) => entry.id === saved.id) ? list.map((entry) => (entry.id === saved.id ? saved : entry)) : [...list, saved]));

function NewComment({ item }: { item: Case }) {
  const [body, setBody] = useState('');
  const { pending, message, fieldError, submit } = useSubmit();
  const send = () => submit(async () => {
    putInPlace(item.id, await api.collaboration.comment(item.id, { body: body.trim() }));
    setBody('');
  }, { body: !body.trim() && 'Write something first.' });
  return (
    <form className="mt-5" noValidate onSubmit={(event) => { event.preventDefault(); void send(); }}>
      <TextArea
        label="Add a comment"
        rows={3}
        maxLength={10_000}
        value={body}
        onChange={(event) => setBody(event.target.value)}
        error={fieldError('body') ?? message ?? undefined}
        hint={item.contains_phi ? undefined : 'Do not write anything that identifies the patient.'}
        onKeyDown={(event) => { if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) { event.preventDefault(); void send(); } }}
      />
      <Button type="submit" variant="primary" className="mt-3" loading={pending}>Add comment</Button>
    </form>
  );
}

function Entry({ comment, item, plans, mine, mayResolve, mayDelete }: { comment: Comment; item: Case; plans: Plan[] | undefined; mine: boolean; mayResolve: boolean; mayDelete: boolean }) {
  const [draft, setDraft] = useState<string | null>(null);
  const { pending, message, submit } = useSubmit();
  const { anchor } = comment;
  const plan = anchor?.plan_id ? plans?.find((entry) => entry.id === anchor.plan_id) : undefined;

  const resolve = async () => {
    try {
      putInPlace(item.id, await api.collaboration.updateComment(comment.id, { resolved: !comment.resolved }));
    } catch (cause) {
      toast.error('The comment was not changed', cause);
    }
  };
  const remove = async () => {
    if (!(await confirm({ title: 'Delete this comment?', body: 'It is removed for everyone.', confirmLabel: 'Delete comment', danger: true }))) return;
    try {
      await api.collaboration.removeComment(comment.id);
      setResource<Comment[]>(queries.comments(item.id).key, (list) => list.filter((entry) => entry.id !== comment.id));
    } catch (cause) {
      toast.error('The comment was not deleted', cause);
    }
  };

  return (
    <li className="flex gap-3 border-b border-line py-3">
      <span aria-hidden className="flex size-8 shrink-0 items-center justify-center rounded-md bg-raised text-xs font-semibold text-dim">{initials(comment.user.full_name)}</span>
      <div className="min-w-0 flex-1">
        <p className="flex flex-wrap items-center gap-x-2 text-[13px]">
          <span className="font-medium">{comment.user.full_name}</span>
          <time dateTime={comment.created_at} title={formatDateTime(comment.created_at)} className="text-faint">{formatRelative(comment.created_at)}</time>
          {comment.resolved && <Badge tone="ok">Resolved</Badge>}
        </p>
        {draft === null ? (
          <p className="mt-0.5 whitespace-pre-wrap break-words">{comment.body}</p>
        ) : (
          <form className="mt-1" onSubmit={(event) => { event.preventDefault(); void submit(async () => { putInPlace(item.id, await api.collaboration.updateComment(comment.id, { body: draft.trim() })); setDraft(null); }); }}>
            <TextArea aria-label="Comment" autoFocus rows={3} maxLength={10_000} value={draft} onChange={(event) => setDraft(event.target.value)} error={message ?? undefined} />
            <div className="mt-2 flex gap-2"><Button type="submit" size="sm" variant="primary" loading={pending} disabled={!draft.trim()}>Save</Button><Button size="sm" onClick={() => setDraft(null)}>Cancel</Button></div>
          </form>
        )}
        {plans && anchor?.plan_id && !plan && <p className="mt-1 text-[13px] text-faint">About a plan that was deleted</p>}
        {(plan || anchor?.point) && (
          <Link href={workstationPath(item.id, plan?.id, comment.id)} className="mt-1 inline-flex items-center gap-1 text-[13px] text-accent hover:underline">
            <MapPin size={13} aria-hidden />{plan ? `In the plan “${plan.name}”` : 'In the anatomy'}, open in the workstation
          </Link>
        )}
        {draft === null && (
          <div className="-ml-2.5 mt-1 flex flex-wrap">
            {mayResolve && <Button size="sm" variant="ghost" icon={comment.resolved ? <RotateCcw size={13} aria-hidden /> : <Check size={13} aria-hidden />} onClick={() => void resolve()}>{comment.resolved ? 'Reopen' : 'Resolve'}</Button>}
            {mine && mayResolve && <Button size="sm" variant="ghost" onClick={() => setDraft(comment.body)}>Edit</Button>}
            {mayDelete && mayResolve && <Button size="sm" variant="ghost" onClick={() => void remove()}>Delete</Button>}
          </div>
        )}
      </div>
    </li>
  );
}
