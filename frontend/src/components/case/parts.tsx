'use client';
import clsx from 'clsx';
import { AlertTriangle, Info, XCircle } from 'lucide-react';
import { Fragment, type ReactNode } from 'react';
import { Banner, Button, Spinner, type MenuItem } from '@/components/ui';
import type { Case, Severity, Warning } from '@/lib/api/types';
import type { Resource } from '@/lib/resource';

/** What every tab of a case gets. */
export interface CaseTabProps {
  item: Case;
  /** May change content: imaging, segmentations, models, plans */
  mayEdit: boolean;
  isOwner: boolean;
}

/** A titled part of a tab. Hairlines and space separate parts, not boxes. */
export function Block({ title, description, actions, children, className }: { title: string; description?: ReactNode; actions?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section aria-label={title} className={clsx('mt-8 first:mt-5', className)}>
      <div className="mb-3 flex flex-wrap items-end justify-between gap-x-6 gap-y-2">
        <div className="min-w-[min(100%,18rem)] max-w-3xl flex-1">
          <h2 className="text-base font-semibold">{title}</h2>
          {description && <p className="mt-0.5 text-[13px] text-dim">{description}</p>}
        </div>
        {actions && <div className="flex flex-wrap gap-2">{actions}</div>}
      </div>
      {children}
    </section>
  );
}

/** Loading and error states of a list; renders the list itself as soon as something is known. */
export function Loaded<T>({ resource, what, children }: { resource: Resource<T>; what: string; children: (data: T) => ReactNode }) {
  const { data, error, reload } = resource;
  return (
    <>
      {error && (
        <Banner tone="danger" className="mb-4" title={data ? `The ${what} may be out of date` : `The ${what} could not be loaded`} action={<Button size="sm" onClick={() => void reload()}>Try again</Button>}>
          {error.message}
        </Banner>
      )}
      {data ? children(data) : !error && <div className="flex justify-center py-14 text-faint"><Spinner size={18} label={`Loading ${what}`} /></div>}
    </>
  );
}

/** Rows under a heading that tells where they come from. It goes without saying if that is the same for all. */
export function GroupedList<T>({ entries, titleOf, children }: { entries: T[]; titleOf: (entry: T) => string; children: (entry: T) => ReactNode }) {
  const groups = new Map<string, T[]>();
  for (const entry of entries) groups.set(titleOf(entry), [...(groups.get(titleOf(entry)) ?? []), entry]);
  return [...groups].map(([title, members], index) => (
    <Fragment key={title}>
      {groups.size > 1 && <h3 className={clsx('pb-2 text-[13px] font-medium', index > 0 ? 'pt-6' : 'pt-2')}>{title}</h3>}
      <ul className="border-t border-line">{members.map(children)}</ul>
    </Fragment>
  ));
}

const severityIcon: Record<Severity, ReactNode> = {
  info: <Info size={14} aria-label="Note" className="mt-[3px] shrink-0 text-accent" />,
  warning: <AlertTriangle size={14} aria-label="Warning" className="mt-[3px] shrink-0 text-warn" />,
  error: <XCircle size={14} aria-label="Problem" className="mt-[3px] shrink-0 text-danger" />,
};
const severityOrder: Severity[] = ['error', 'warning', 'info'];

/** What somebody has to know about a result, the most serious first. */
export function WarningList({ warnings, className }: { warnings: Warning[]; className?: string }) {
  const sorted = [...warnings].sort((a, b) => severityOrder.indexOf(a.severity) - severityOrder.indexOf(b.severity));
  return (
    <ul className={clsx('space-y-1 text-[13px]', className)}>
      {sorted.map((warning, index) => (
        <li key={`${warning.code}-${index}`} className="flex gap-2">{severityIcon[warning.severity]}<span className="min-w-0">{warning.message}</span></li>
      ))}
    </ul>
  );
}

/** Label above value, for a row or grid of facts. */
export function Fact({ label, children, className }: { label: string; children: ReactNode; className?: string }) {
  return (
    <div className={clsx('min-w-0', className)}>
      <dt className="text-xs text-faint">{label}</dt>
      <dd className="mt-px break-words text-[13px]">{children}</dd>
    </div>
  );
}

export const Swatch = ({ color, className }: { color: string; className?: string }) => (
  <span aria-hidden className={clsx('inline-block size-3 shrink-0 rounded-sm', className)} style={{ background: color }} />
);

const REMINDER = 'export-reminder';
/**
 * Downloads that start from a menu, without a dialog, below the same reminder. Each of them refers to it, for those who
 * go from entry to entry and have the menu read out.
 */
export const downloads = (item: Case, entries: Extract<MenuItem, { onSelect: () => void }>[]): MenuItem[] => [
  { kind: 'label', label: 'Download' },
  ...(item.contains_phi ? [{ kind: 'label' as const, label: <span id={REMINDER} className="block max-w-56 text-[13px] leading-snug text-warn">This case contains identifying data. Check that you are allowed to export it.</span> }] : []),
  ...entries.map((entry) => (item.contains_phi ? { ...entry, describedBy: REMINDER } : entry)),
];

/** Reminder in front of everything that takes data out of the case. */
export function PhiReminder({ item, action }: { item: Case; action: string }) {
  if (!item.contains_phi) return null;
  return <Banner tone="warn" title="This case contains identifying patient data">Check that you are allowed to {action} before you continue.</Banner>;
}
