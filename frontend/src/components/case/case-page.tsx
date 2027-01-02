'use client';
import clsx from 'clsx';
import { ArrowRight, ChevronRight, MoreVertical, PackageOpen, Pencil } from 'lucide-react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';
import { deleteCase, setArchived, useCaseActions } from '@/components/cases/case-actions';
import { CaseBadges, caseSubject, hasContent, workstationPath } from '@/components/cases/case-parts';
import { JobProgress, useCaseJobs } from '@/components/cases/jobs';
import { pageWidth } from '@/components/shell/page-width';
import { Badge, Banner, Button, buttonClass, EmptyState, IconButton, Menu, Spinner, TabPanel, Tabs, toast, Tooltip } from '@/components/ui';
import type { Case, Job } from '@/lib/api/types';
import { formatBytes, formatDate, formatRelative } from '@/lib/format';
import { regionLabel } from '@/lib/labels';
import { queries } from '@/lib/queries';
import { refreshResources, useResource } from '@/lib/resource';
import { useUploads } from '@/lib/uploads';
import { useUrlState } from '@/lib/url-state';
import { ActivityTab } from './activity-tab';
import { CommentsTab } from './comments-tab';
import { ImagingTab } from './imaging-tab';
import { ModelsTab } from './models-tab';
import { Fact, type CaseTabProps } from './parts';
import { PlansTab } from './plans-tab';
import { SegmentationTab } from './segmentation-tab';
import { SharingTab } from './sharing-tab';

type Tab = 'imaging' | 'segmentation' | 'models' | 'plans' | 'sharing' | 'comments' | 'activity';

export function CasePage({ id }: { id: string }) {
  const { data: item, error, reload } = useResource(queries.case(id), { pollMs: (data) => (data?.processing_status === 'processing' ? 5000 : 60_000) });
  // What was loaded before stays in memory. A case that was deleted or is not shared any more must not go on looking available.
  const gone = error?.status === 404;
  if (item && !gone) return <CaseView key={id} item={item} />;
  return (
    <main id="content" className={clsx(pageWidth, 'py-16')}>
      {!error ? (
        <div className="flex justify-center text-faint"><Spinner size={20} label="Loading the case" /></div>
      ) : (
        <div className="mx-auto max-w-md">
          <h1 className="text-lg font-semibold">{gone ? 'This case is not available' : 'The case could not be loaded'}</h1>
          <p className="mt-1 text-dim">{gone ? 'It was deleted, or you do not have access to it.' : error.message}</p>
          <div className="mt-4 flex gap-2">
            {!gone && <Button variant="primary" onClick={() => void reload()}>Try again</Button>}
            <Link href="/cases" className={buttonClass('secondary')}>All cases</Link>
          </div>
        </div>
      )}
    </main>
  );
}

const failure: Record<Job['kind'], string> = {
  ingest: 'The files could not be imported',
  segment: 'The segmentation failed',
  mesh: 'The model could not be built',
  register: 'The registration failed',
  sample: 'The sample case could not be prepared',
  export: 'The export failed',
};

function CaseView({ item }: { item: Case }) {
  const router = useRouter();
  const url = useUrlState();
  const { items, dialogs, isOwner, mayEdit, edit } = useCaseActions(item, { onDeleted: () => router.replace('/cases') });
  const jobs = useCaseJobs(item.id, {
    onFinished: (job) => {
      void refreshResources(`/cases/${item.id}`, '/cases?', '/cases/facets', '/account/storage');
      const shownElsewhere = job.kind === 'segment' || useUploads.getState().uploads.some((view) => view.job?.id === job.id);
      if (job.status === 'failed' && !shownElsewhere) toast.error(failure[job.kind], job.error ?? undefined);
      if (job.kind === 'register' && job.status === 'done') toast.success('Registration finished', { description: 'Check the result on the Imaging tab.' });
      if (job.kind === 'sample' && job.status === 'done') toast.success('The sample case is ready');
    },
  });

  useEffect(() => {
    const before = document.title;
    document.title = `${item.name} | NeurOptra`;
    return () => { document.title = before; };
  }, [item.name]);

  const tabs: { value: Tab; label: string; count?: number }[] = [
    { value: 'imaging', label: 'Imaging', count: item.counts.series },
    { value: 'segmentation', label: 'Segmentation', count: item.counts.segmentations },
    { value: 'models', label: 'Models', count: item.counts.meshes },
    { value: 'plans', label: 'Plans', count: item.counts.plans },
    { value: 'sharing', label: 'Sharing' },
    { value: 'comments', label: 'Comments', count: item.counts.comments },
    ...(isOwner ? [{ value: 'activity' as const, label: 'Activity' }] : []),
  ];
  const wanted = url.get('tab');
  const tab = tabs.find((entry) => entry.value === wanted)?.value ?? 'imaging';
  const archived = item.status === 'archived';
  const props: CaseTabProps = { item, mayEdit, isOwner };
  const ready = hasContent(item);
  const preparing = jobs.filter((job) => job.kind === 'sample');
  const filling = !ready && preparing.length > 0 ? (
    <EmptyState icon={<PackageOpen size={22} aria-hidden />} title="The sample case is being prepared">
      Images, segmentations and 3D models appear here as soon as they are complete.
    </EmptyState>
  ) : null;
  const { data: history } = useResource(queries.jobs(item.id));
  const notPrepared = !ready && !preparing.length ? history?.find((job) => job.kind === 'sample' && job.status === 'failed') : undefined;

  return (
    <main id="content" className={clsx(pageWidth, 'pb-14 pt-5')}>
      <nav aria-label="Breadcrumb" className="text-[13px]"><Link href="/cases" className="text-dim hover:text-text hover:underline">Cases</Link></nav>
      <div className="mt-1 flex flex-wrap items-start justify-between gap-x-8 gap-y-3">
        <div className="min-w-[min(100%,20rem)] flex-1">
          <h1 className="break-words text-[26px] font-medium leading-tight tracking-[-0.022em] [font-stretch:86%]">{item.name}</h1>
          <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[13px] text-dim">
            <span className="num text-xs">{item.case_identifier}</span>
            <span>{caseSubject(item)}</span>
            <span className="flex flex-wrap gap-1.5"><CaseBadges item={item} /></span>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <Menu align="end" trigger={<IconButton label="More actions"><MoreVertical size={18} aria-hidden /></IconButton>} items={items} />
          {ready ? (
            <Link href={workstationPath(item.id)} className={buttonClass('primary')}>Open workstation<ArrowRight size={16} aria-hidden /></Link>
          ) : (
            <Tooltip title={preparing.length ? 'The case is still being prepared' : 'Add imaging or a model first'}>
              <span tabIndex={0} className="inline-flex rounded-md"><Button variant="primary" disabled>Open workstation<ArrowRight size={16} aria-hidden /></Button></span>
            </Tooltip>
          )}
        </div>
      </div>

      {archived && (
        <Banner className="mt-4" title="This case is archived" action={isOwner && <Button size="sm" onClick={() => void setArchived(item, false)}>Move back to active</Button>}>
          It can be opened and exported. {isOwner ? 'Move it back to active to change it.' : 'Its owner can make it active again.'}
        </Banner>
      )}
      {preparing.map((job) => (
        <div key={job.id} className="mt-4 border-y border-line py-3">
          <JobProgress job={job} mayCancel={mayEdit} />
        </div>
      ))}

      {notPrepared && (
        <Banner
          tone="danger"
          className="mt-4"
          title="The sample case could not be prepared"
          action={isOwner && <Button size="sm" onClick={() => void deleteCase(item).then((gone) => gone && router.replace('/cases'))}>Delete this case</Button>}
        >
          {notPrepared.error ?? 'The server gave no reason.'}
        </Banner>
      )}

      <div className="mt-5 grid grid-cols-1 gap-x-10 xl:grid-cols-[minmax(0,1fr)_17rem]">
        <Details item={item} onEdit={mayEdit ? edit : undefined} />
        <Tabs value={tab} onChange={(next) => url.set({ tab: next === 'imaging' ? null : next })} tabs={tabs} className="min-w-0 xl:order-1">
          <TabPanel value="imaging">{filling ?? <ImagingTab {...props} />}</TabPanel>
          <TabPanel value="segmentation">{filling ?? <SegmentationTab {...props} />}</TabPanel>
          <TabPanel value="models">{filling ?? <ModelsTab {...props} />}</TabPanel>
          <TabPanel value="plans">{filling ?? <PlansTab {...props} />}</TabPanel>
          <TabPanel value="sharing"><SharingTab {...props} /></TabPanel>
          <TabPanel value="comments"><CommentsTab {...props} /></TabPanel>
          <TabPanel value="activity"><ActivityTab {...props} /></TabPanel>
        </Tabs>
      </div>
      {dialogs}
    </main>
  );
}

/** What the case is about. Beside the tabs on a wide screen; one line above them that opens otherwise. */
function Details({ item, onEdit }: { item: Case; onEdit?: () => void }) {
  const [open, setOpen] = useState(false);
  const unset = <span className="text-faint">Not set</span>;
  const summary = [item.procedure, item.owner.full_name, formatBytes(item.storage_bytes), `updated ${formatRelative(item.updated_at)}`].filter(Boolean).join(', ');
  return (
    <aside aria-label="Case details" className="mb-4 border-line max-xl:border-y xl:order-2 xl:mb-0">
      <div className="flex items-center justify-between gap-3 max-xl:py-1">
        <h2 className="shrink-0 text-sm font-semibold max-xl:hidden">Details</h2>
        <h2 className="min-w-0 xl:hidden">
          <button type="button" aria-expanded={open} aria-controls="case-details" onClick={() => setOpen(!open)} className="flex h-8 max-w-full items-center gap-2 text-[13px] text-dim hover:text-text">
            <ChevronRight size={14} aria-hidden className={clsx('shrink-0 transition-transform', open && 'rotate-90')} />
            <span className="font-semibold text-text">Details</span>
            {!open && <span className="truncate">{summary}</span>}
          </button>
        </h2>
        {onEdit && <Button size="sm" variant="ghost" className="shrink-0" icon={<Pencil size={13} aria-hidden />} onClick={onEdit}>Edit</Button>}
      </div>
      <dl id="case-details" className={clsx('grid grid-cols-2 gap-x-6 gap-y-3 border-line max-xl:pb-4 max-xl:pt-2 sm:grid-cols-4 lg:grid-cols-6 xl:mt-2 xl:grid-cols-2 xl:border-t xl:pt-3', !open && 'max-xl:hidden')}>
        <Fact label="Region">{item.region ? regionLabel[item.region] : unset}</Fact>
        <Fact label="Pathology">{item.pathology ?? unset}</Fact>
        <Fact label="Procedure" className="xl:col-span-2">{item.procedure ?? unset}</Fact>
        <Fact label="Owner">{item.owner.full_name}</Fact>
        <Fact label="Storage"><span className="num text-xs">{formatBytes(item.storage_bytes)}</span></Fact>
        <Fact label="Created">{formatDate(item.created_at)}</Fact>
        <Fact label="Updated">{formatRelative(item.updated_at)}</Fact>
        {item.tags.length > 0 && <Fact label="Tags" className="col-span-2"><span className="mt-0.5 flex flex-wrap gap-1">{item.tags.map((tag) => <Badge key={tag}>{tag}</Badge>)}</span></Fact>}
        {item.notes && <Fact label="Notes" className="col-span-full xl:col-span-2"><span className="whitespace-pre-wrap">{item.notes}</span></Fact>}
      </dl>
    </aside>
  );
}
