'use client';
import clsx from 'clsx';
import { ArrowRight, MoreVertical } from 'lucide-react';
import Link from 'next/link';
import { ScrollBox } from '@/components/shell/scroll-box';
import { IconButton, Menu, Tooltip } from '@/components/ui';
import type { Case } from '@/lib/api/types';
import { formatBytes, formatDate, formatDateTime, formatRelative, plural } from '@/lib/format';
import { regionLabel } from '@/lib/labels';
import { useCaseActions } from './case-actions';
import { CaseBadges, casePath, CaseProcessing, caseSubject, CaseStatusText, CaseThumbnail, hasContent, Modalities, workstationPath } from './case-parts';

/** The case as an object: its image, what it is about, and how far it has come. */
export function CaseGrid({ items, sort }: { items: Case[]; sort: string }) {
  return (
    <ul className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,15rem),1fr))] gap-4">
      {items.map((item) => <CaseCard key={item.id} item={item} sort={sort} />)}
    </ul>
  );
}

function CaseCard({ item, sort }: { item: Case; sort: string }) {
  const { items, dialogs } = useCaseActions(item);
  return (
    <li className="group relative flex flex-col overflow-hidden rounded-lg border border-line bg-surface transition-colors hover:border-line-strong has-[a[data-main]:focus-visible]:border-accent">
      <CaseThumbnail item={item} className="aspect-[16/10] w-full border-b border-line" />
      <div className="@container flex flex-1 flex-col px-3 pb-3 pt-2.5">
        <div className="flex items-start gap-1">
          <div className="min-w-0 flex-1">
            <h3 className="truncate font-medium leading-snug">
              {/* The whole card is the target; the other controls lie above it. */}
              <Link data-main href={casePath(item.id)} className="outline-none after:absolute after:inset-0" title={item.name}>{item.name}</Link>
            </h3>
            <p className="num mt-0.5 truncate text-xs text-faint">{item.case_identifier}</p>
          </div>
          <div className="relative z-10 -mr-1.5 -mt-0.5">
            <Menu align="end" trigger={<IconButton label={`Actions for ${item.name}`}><MoreVertical size={16} aria-hidden /></IconButton>} items={items} />
          </div>
        </div>
        <p className="mt-2 truncate text-[13px] text-dim" title={caseSubject(item)}>{caseSubject(item)}</p>
        <div className="mt-2 flex flex-wrap items-center gap-1 text-[13px]"><Modalities item={item} /><CaseBadges item={item} /></div>
        <div className="mt-auto pt-3">
          {item.processing_status === 'processing' ? (
            <CaseProcessing caseId={item.id} />
          ) : (
            <div className="flex items-center justify-between gap-2 text-[13px]">
              <span className="min-w-0 truncate text-dim">
                {item.processing_status === 'ready'
                  ? item.counts.plans ? plural(item.counts.plans, 'plan') : 'No plans'
                  : <CaseStatusText item={item} />}
              </span>
              {hasContent(item) && (
                <Link href={workstationPath(item.id)} aria-label={`Open ${item.name} in the workstation`} className="relative z-10 inline-flex shrink-0 items-center gap-1 rounded-sm font-medium text-accent hover:underline">
                  Open<ArrowRight size={14} aria-hidden />
                </Link>
              )}
            </div>
          )}
          <p className="mt-1.5 flex flex-wrap gap-x-3 text-xs text-faint">
            <span title={formatDateTime(item.created_at)}>Created {formatDate(item.created_at)}</span>
            <span title={formatDateTime(item.updated_at)}>Updated {formatRelative(item.updated_at)}</span>
            {sort === 'opened' && item.last_opened_at && <span title={formatDateTime(item.last_opened_at)}>Opened {formatRelative(item.last_opened_at)}</span>}
          </p>
        </div>
      </div>
      {dialogs}
    </li>
  );
}

/** Dense list. Columns that carry less leave first when the window gets narrow. */
export function CaseTable({ items }: { items: Case[] }) {
  const head = 'px-3 py-2 text-left font-medium text-faint';
  return (
    <ScrollBox label="Cases">
      <table className="w-full border-collapse text-[13px]">
        <thead className="border-b border-line">
          <tr>
            <th scope="col" className={clsx(head, 'pl-0')}>Case</th>
            <th scope="col" className={clsx(head, 'hidden md:table-cell')}>Region and pathology</th>
            <th scope="col" className={clsx(head, 'hidden 2xl:table-cell')}>Procedure</th>
            <th scope="col" className={clsx(head, 'hidden sm:table-cell')}>Imaging</th>
            <th scope="col" className={clsx(head, 'hidden text-right lg:table-cell')}>Plans</th>
            <th scope="col" className={clsx(head, 'hidden lg:table-cell')}>Status</th>
            <th scope="col" className={clsx(head, 'hidden text-right 2xl:table-cell')}>Storage</th>
            <th scope="col" className={clsx(head, 'hidden xl:table-cell')}>Created</th>
            <th scope="col" className={clsx(head, 'hidden sm:table-cell')}>Updated</th>
            <th scope="col" className="w-10"><span className="sr-only">Actions</span></th>
          </tr>
        </thead>
        <tbody>{items.map((item) => <CaseRow key={item.id} item={item} />)}</tbody>
      </table>
    </ScrollBox>
  );
}

function CaseRow({ item }: { item: Case }) {
  const { items, dialogs } = useCaseActions(item);
  const cell = 'px-3 py-2 align-middle';
  return (
    <tr className="border-b border-line last:border-b-0 hover:bg-surface">
      <td className={clsx(cell, 'max-w-0 pl-0 max-sm:w-full sm:w-[34%] xl:w-[28%]')}>
        <div className="flex items-center gap-3">
          <CaseThumbnail item={item} sizes="small" className="h-10 w-16 shrink-0 rounded-sm" />
          <div className="min-w-0">
            <Link href={casePath(item.id)} className="block truncate text-sm font-medium hover:underline" title={item.name}>{item.name}</Link>
            <div className="mt-px flex flex-wrap items-center gap-x-1.5 gap-y-1"><span className="num max-w-full truncate text-xs text-faint">{item.case_identifier}</span><CaseBadges item={item} /></div>
            {(item.processing_status === 'processing' || item.processing_status === 'error') && <div className="mt-1 text-xs lg:hidden"><CaseStatusText item={item} /></div>}
          </div>
        </div>
      </td>
      <td className={clsx(cell, 'hidden md:table-cell')}>
        <span className="block">{item.region ? regionLabel[item.region] : <span className="text-faint">Not set</span>}</span>
        {item.pathology && <span className="block text-dim">{item.pathology}</span>}
      </td>
      <td className={clsx(cell, 'hidden 2xl:table-cell')}>{item.procedure ?? <span className="text-faint">Not set</span>}</td>
      <td className={clsx(cell, 'hidden sm:table-cell')}><Modalities item={item} /></td>
      <td className={clsx(cell, 'num hidden text-right text-xs lg:table-cell')}>{item.counts.plans}</td>
      <td className={clsx(cell, 'hidden lg:table-cell')}><CaseStatusText item={item} /></td>
      <td className={clsx(cell, 'num hidden whitespace-nowrap text-right text-xs 2xl:table-cell')}>{formatBytes(item.storage_bytes)}</td>
      <td className={clsx(cell, 'hidden whitespace-nowrap text-dim xl:table-cell')} title={formatDateTime(item.created_at)}>{formatDate(item.created_at)}</td>
      <td className={clsx(cell, 'hidden whitespace-nowrap text-dim sm:table-cell')}>
        <span className="block" title={formatDateTime(item.updated_at)}>{formatRelative(item.updated_at)}</span>
        <span className="block text-xs text-faint xl:hidden" title={formatDateTime(item.created_at)}>Created {formatDate(item.created_at)}</span>
      </td>
      <td className="py-2 pl-1 pr-0">
        <div className="flex items-center justify-end">
          {hasContent(item) && (
            <Tooltip title="Open workstation">
              <Link href={workstationPath(item.id)} aria-label={`Open ${item.name} in the workstation`} className="inline-flex size-8 items-center justify-center rounded-md text-accent hover:bg-raised"><ArrowRight size={16} aria-hidden /></Link>
            </Tooltip>
          )}
          <Menu align="end" trigger={<IconButton label={`Actions for ${item.name}`}><MoreVertical size={16} aria-hidden /></IconButton>} items={items} />
        </div>
        {dialogs}
      </td>
    </tr>
  );
}
