'use client';
import clsx from 'clsx';
import { ArrowRight, ChevronDown, LayoutGrid, ListFilter, Plus, Search, Table2, X } from 'lucide-react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';
import { SliceStack } from '@/components/landing/slice-stack';
import { pageWidth } from '@/components/shell/page-width';
import { Banner, Button, buttonClass, Dialog, EmptyState, Menu, Segmented, SelectField, Spinner, TextField } from '@/components/ui';
import type { Case, CaseQuery, Page } from '@/lib/api/types';
import { useAuth } from '@/lib/auth';
import { formatCount, formatRelative, plural } from '@/lib/format';
import { usePreferences } from '@/lib/preferences';
import { queries } from '@/lib/queries';
import { useLatest, useResource } from '@/lib/resource';
import { useUrlState } from '@/lib/url-state';
import { CaseFilters, describeFilter, type FilterName, type Filters } from './case-filters';
import { CaseFormDialog } from './case-form';
import { CaseGrid, CaseTable } from './case-list';
import { casePath, caseSubject, CaseThumbnail, hasContent, workstationPath } from './case-parts';
import { SampleButton, sampleInfo, useSampleCase, type Sample } from './sample-cases';

const PAGE = 48;
type Sort = NonNullable<CaseQuery['sort']>;
type Status = NonNullable<CaseQuery['status']>;
const sorts: { value: Sort; label: string }[] = [
  { value: 'updated', label: 'Last updated' },
  { value: 'opened', label: 'Last opened' },
  { value: 'created', label: 'Newest first' },
  { value: 'name', label: 'Name' },
];
const filterNames: FilterName[] = ['shared', 'region', 'modality', 'pathology', 'procedure'];

/** The case list: find a case, continue with one, or start a new one. */
export function Dashboard() {
  const router = useRouter();
  const url = useUrlState();
  const role = useAuth((s) => s.auth?.user?.role);
  const mayCreate = role !== 'viewer';
  const view = usePreferences((s) => s.preferences?.case_view) ?? 'grid';
  const updatePreferences = usePreferences((s) => s.update);
  const [creating, setCreating] = useState(false);
  const [filtering, setFiltering] = useState(false);
  const samples = useSampleCase();

  const filters = Object.fromEntries(filterNames.map((name) => [name, url.get(name)])) as Filters;
  const text = url.get('q');
  const status = (['active', 'archived', 'all'].includes(url.get('status')) ? url.get('status') : 'active') as Status;
  const sort = (sorts.some((item) => item.value === url.get('sort')) ? url.get('sort') : 'updated') as Sort;
  const page = Math.max(1, Number.parseInt(url.get('page'), 10) || 1);
  const active = filterNames.filter((name) => filters[name]);
  const narrowed = active.length > 0 || !!text;

  const query: CaseQuery = {
    q: text || undefined,
    status,
    sort,
    region: filters.region || undefined,
    modality: filters.modality || undefined,
    pathology: filters.pathology || undefined,
    procedure: filters.procedure || undefined,
    shared: (filters.shared || undefined) as CaseQuery['shared'],
    limit: PAGE,
    offset: (page - 1) * PAGE,
  };
  const pollMs = (data: Page<Case> | undefined) => (data?.items.some((item) => item.processing_status === 'processing') ? 6000 : 60_000);
  const { data, error, reload } = useResource(queries.cases(query), { pollMs });
  const shown = useLatest(data);
  const facets = useLatest(useResource(queries.facets(status)).data);
  const { data: recent } = useResource(queries.cases({ sort: 'opened', limit: 5 }));
  const { data: any, error: unknown } = useResource(queries.cases({ status: 'all', limit: 1 }));

  const change = (name: FilterName, value: string) => url.set({ [name]: value, page: null });
  const clear = () => url.set({ ...Object.fromEntries(filterNames.map((name) => [name, null])), q: null, page: null });

  const isNew = any?.total === 0 && !narrowed;
  // An empty list can also mean that everything is archived. The page waits until it knows which one it is.
  const undecided = !any && !unknown && !narrowed && !shown?.items.length;
  const pages = Math.max(1, Math.ceil((shown?.total ?? 0) / PAGE));

  return (
    <main id="content" className={clsx(pageWidth, 'pb-12 pt-6')}>
      <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3">
        <h1 className="text-[26px] font-medium leading-tight tracking-[-0.022em] [font-stretch:86%]">Cases</h1>
        {mayCreate && !isNew && !undecided && (
          <div className="flex gap-2">
            <Menu
              align="end"
              trigger={<Button loading={samples.pending !== null}>Sample cases<ChevronDown size={14} aria-hidden /></Button>}
              items={(Object.keys(sampleInfo) as Sample[]).map((sample) => ({ label: sampleInfo[sample].action, onSelect: () => void samples.open(sample) }))}
            />
            <Button variant="primary" icon={<Plus size={16} aria-hidden />} onClick={() => setCreating(true)}>New case</Button>
          </div>
        )}
      </div>

      {undecided ? (
        <div className="flex justify-center py-32 text-faint"><Spinner size={20} label="Loading cases" /></div>
      ) : isNew ? (
        <Welcome mayCreate={mayCreate} samples={samples} onCreate={() => setCreating(true)} />
      ) : (
        <>
          {!narrowed && status === 'active' && page === 1 && <Continue items={recent?.items.filter((item) => item.last_opened_at) ?? []} />}

          <div className="mt-6 lg:grid lg:grid-cols-[13.5rem_minmax(0,1fr)] lg:gap-8">
            <aside aria-label="Filters" className="hidden lg:block">
              <div className="scroll-slim sticky top-13 -ml-2 max-h-[calc(100dvh-3.25rem)] overflow-y-auto pb-6 pt-1">
                <CaseFilters filters={filters} onChange={change} facets={facets} />
              </div>
            </aside>

            <section aria-label="Case list" className="min-w-0">
              <h2 className="sr-only">Case list</h2>
              <div className="flex flex-wrap items-center gap-2">
                <SearchField value={text} onChange={(q) => url.set({ q, page: null })} />
                <Segmented ariaLabel="Status" value={status} onChange={(value) => url.set({ status: value === 'active' ? null : value, page: null })} options={[{ value: 'active', label: 'Active' }, { value: 'archived', label: 'Archived' }, { value: 'all', label: 'All' }]} />
                <Button className="lg:hidden" icon={<ListFilter size={16} aria-hidden />} onClick={() => setFiltering(true)}>Filters{active.length > 0 && ` (${active.length})`}</Button>
                <div className="ml-auto flex items-center gap-2 max-sm:ml-0">
                  <SelectField ariaLabel="Sort by" className="w-40" value={sort} onChange={(value) => url.set({ sort: value === 'updated' ? null : value, page: null })} options={sorts} />
                  <Segmented
                    ariaLabel="View"
                    value={view}
                    onChange={(value) => void updatePreferences({ case_view: value }).catch(() => undefined)}
                    options={[
                      { value: 'grid', label: <LayoutGrid size={15} aria-hidden />, tooltip: 'Cards' },
                      { value: 'table', label: <Table2 size={15} aria-hidden />, tooltip: 'Table' },
                    ]}
                  />
                </div>
              </div>

              <div className="mb-3 mt-3 flex min-h-7 flex-wrap items-center gap-1.5 text-[13px]" aria-live="polite">
                {shown && <span className="mr-1 text-dim">{narrowed || status !== 'active' ? plural(shown.total, 'case found', 'cases found') : plural(shown.total, 'active case')}</span>}
                {active.map((name) => (
                  <button key={name} type="button" onClick={() => change(name, '')} aria-label={`Remove filter ${describeFilter(name, filters[name])}`} className="inline-flex items-center gap-1 rounded-sm bg-accent-soft px-1.5 py-0.5 font-medium text-accent hover:underline">
                    {describeFilter(name, filters[name])}<X size={12} aria-hidden />
                  </button>
                ))}
                {narrowed && <button type="button" onClick={clear} className="px-1 text-accent hover:underline">Clear all</button>}
              </div>

              {error && <Banner tone="danger" className="mb-4" title={shown ? 'The list may be out of date' : 'The cases could not be loaded'} action={<Button size="sm" onClick={() => void reload()}>Try again</Button>}>{error.message}</Banner>}

              {!shown ? (
                !error && <div className="flex justify-center py-24 text-faint"><Spinner size={20} label="Loading cases" /></div>
              ) : shown.items.length === 0 ? (
                <EmptyState
                  icon={<Search size={22} aria-hidden />}
                  title={narrowed ? 'No case matches' : status === 'archived' ? 'Nothing is archived' : 'No active cases'}
                  action={narrowed ? <Button onClick={clear}>Clear search and filters</Button> : mayCreate && status !== 'archived' ? <Button variant="primary" onClick={() => setCreating(true)}>New case</Button> : undefined}
                >
                  {narrowed
                    ? 'Search looks at the name, the identifier, the pathology, the procedure, the notes and the tags.'
                    : status === 'archived' ? 'Archive a case to take it off the list without deleting it.' : 'Your cases are archived. Choose Archived to see them.'}
                </EmptyState>
              ) : (
                <div aria-busy={!data} className={clsx('transition-opacity', !data && 'opacity-60')}>
                  {view === 'table' ? <CaseTable items={shown.items} /> : <CaseGrid items={shown.items} sort={sort} />}
                </div>
              )}

              {shown && pages > 1 && (
                <nav aria-label="Pages" className="mt-6 flex items-center justify-between gap-4 text-[13px] text-dim">
                  <span className="num text-xs">{formatCount((page - 1) * PAGE + 1)}–{formatCount(Math.min(page * PAGE, shown.total))} of {formatCount(shown.total)}</span>
                  <span className="flex gap-2">
                    <Button size="sm" disabled={page <= 1} onClick={() => { url.set({ page: page > 2 ? String(page - 1) : null }, { push: true }); window.scrollTo(0, 0); }}>Previous</Button>
                    <Button size="sm" disabled={page >= pages} onClick={() => { url.set({ page: String(page + 1) }, { push: true }); window.scrollTo(0, 0); }}>Next</Button>
                  </span>
                </nav>
              )}
            </section>
          </div>
        </>
      )}

      <Dialog open={filtering} onOpenChange={setFiltering} title="Filters" size="sm" footer={<><Button onClick={clear} disabled={!narrowed}>Clear all</Button><Button variant="primary" onClick={() => setFiltering(false)}>{shown ? `Show ${plural(shown.total, 'case')}` : 'Show cases'}</Button></>}>
        <div className="-mx-2"><CaseFilters filters={filters} onChange={change} facets={facets} /></div>
      </Dialog>
      <CaseFormDialog open={creating} onOpenChange={setCreating} onSaved={(created) => router.push(casePath(created.id))} />
    </main>
  );
}

/** Typing filters after a short pause; the address keeps the last search. */
function SearchField({ value, onChange }: { value: string; onChange: (text: string) => void }) {
  const [draft, setDraft] = useState(value);
  const [applied, setApplied] = useState(value);
  if (applied !== value) {
    // Changed from outside, e.g. by "Clear all" or the Back button
    setApplied(value);
    if (draft.trim() !== value) setDraft(value);
  }
  useEffect(() => {
    if (draft.trim() === value) return;
    const timer = window.setTimeout(() => onChange(draft.trim()), 250);
    return () => window.clearTimeout(timer);
  });
  const clear = () => {
    setDraft('');
    onChange('');
  };
  return (
    <div className="relative min-w-48 flex-1 sm:max-w-72">
      <Search size={15} aria-hidden className="pointer-events-none absolute left-2.5 top-[11px] z-10 text-faint" />
      <TextField
        type="search"
        aria-label="Search cases"
        placeholder="Search cases"
        className="[&_input::-webkit-search-cancel-button]:hidden [&_input]:pl-8"
        value={draft}
        onChange={(event) => setDraft(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Enter') onChange(draft.trim());
          if (event.key === 'Escape' && draft) {
            event.preventDefault();
            clear();
          }
        }}
        trailing={draft && <button type="button" aria-label="Clear search" className="rounded-sm p-1 text-faint hover:text-text" onClick={clear}><X size={14} aria-hidden /></button>}
      />
    </div>
  );
}

/** The last opened case, one click from where it was left, and the ones before it. */
function Continue({ items }: { items: Case[] }) {
  const [first, ...rest] = items;
  if (!first) return null;
  const ready = hasContent(first);
  return (
    <section aria-label="Recently opened" className="mt-5 grid grid-cols-1 gap-x-8 gap-y-4 border-y border-line py-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.1fr)]">
      <div className="flex min-w-0 items-center gap-4">
        <CaseThumbnail item={first} className="aspect-[16/10] w-28 shrink-0 rounded-md sm:w-40" />
        <div className="min-w-0">
          <h2 className="text-[13px] text-dim">Continue where you left off</h2>
          <p className="truncate text-base font-medium"><Link href={casePath(first.id)} className="hover:underline">{first.name}</Link></p>
          <p className="truncate text-[13px] text-dim">{caseSubject(first)}, opened {formatRelative(first.last_opened_at ?? first.updated_at)}</p>
          <Link href={ready ? workstationPath(first.id) : casePath(first.id)} className={buttonClass('primary', 'sm', 'mt-2.5')}>{ready ? 'Open workstation' : 'Open case'}<ArrowRight size={14} aria-hidden /></Link>
        </div>
      </div>
      {rest.length > 0 && (
        <div className="min-w-0 max-lg:border-t max-lg:border-line max-lg:pt-4 lg:border-l lg:border-line lg:pl-8">
          <h2 className="mb-1.5 text-[13px] text-dim">Opened before</h2>
          <ul className="grid grid-cols-1 gap-x-6 sm:grid-cols-2">
            {rest.slice(0, 4).map((item) => (
              <li key={item.id} className="min-w-0">
                <Link href={casePath(item.id)} className="group flex items-center gap-2.5 py-1">
                  <CaseThumbnail item={item} sizes="small" className="h-8 w-[3.2rem] shrink-0 rounded-sm" />
                  <span className="min-w-0">
                    <span className="block truncate text-[13px] font-medium group-hover:underline">{item.name}</span>
                    <span className="block truncate text-xs text-faint">{formatRelative(item.last_opened_at ?? item.updated_at)}</span>
                  </span>
                </Link>
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}

/** First visit. A finished case teaches more than an empty form. */
function Welcome({ mayCreate, samples, onCreate }: { mayCreate: boolean; samples: ReturnType<typeof useSampleCase>; onCreate: () => void }) {
  if (!mayCreate) {
    return (
      <EmptyState title="No case has been shared with you yet">
        Your role can open cases but not create them. Cases appear here as soon as a colleague shares one with your account.
      </EmptyState>
    );
  }
  return (
    <div className="mt-5 grid grid-cols-1 gap-x-20 border-t border-line pt-8 xl:grid-cols-[minmax(0,38rem)_minmax(0,1fr)]">
      <div className="max-w-[38rem] divide-y divide-line">
        <section className="pb-8">
          <h2 className="text-lg font-semibold">Start with a sample case</h2>
          <p className="mt-1 text-dim">The quickest way to get to know the workstation. It comes with imaging, segmented structures and 3D models, and contains no patient data.</p>
          <ul className="mt-5 space-y-4">
            {(Object.keys(sampleInfo) as Sample[]).map((sample, index) => (
              <li key={sample} className="grid grid-cols-1 items-center gap-x-5 gap-y-1.5 sm:grid-cols-[14.5rem_minmax(0,1fr)]">
                <SampleButton sample={sample} state={samples} variant={index ? 'secondary' : 'primary'} className="w-full" />
                <p className="text-[13px] text-dim">{sampleInfo[sample].description}</p>
              </li>
            ))}
          </ul>
        </section>
        <section className="py-8">
          <h2 className="text-lg font-semibold">Or bring your own imaging</h2>
          <p className="mt-1 text-dim">Create a case, then drop DICOM folders, ZIP archives, NIfTI or NRRD volumes. Identifying header fields are removed during the import unless you choose otherwise.</p>
          <Button className="mt-5" icon={<Plus size={16} aria-hidden />} onClick={onCreate}>New case</Button>
        </section>
        <p className="pt-5 text-[13px] text-dim">From the first upload to the exported plan, step by step: <Link href="/help" className="font-medium text-accent hover:underline">user guide</Link></p>
      </div>
      {/* The path comes in at the line above and is cut off there. */}
      <div className="-mt-8 flex justify-center overflow-hidden pt-14 max-xl:hidden"><SliceStack className="h-[36rem] !w-auto" /></div>
    </div>
  );
}
