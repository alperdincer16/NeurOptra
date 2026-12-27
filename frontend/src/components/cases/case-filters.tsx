'use client';
import clsx from 'clsx';
import Link from 'next/link';
import { useState } from 'react';
import { Progress } from '@/components/ui';
import type { CaseFacets, Facet } from '@/lib/api/types';
import { formatBytes } from '@/lib/format';
import { nameModality, regionLabel } from '@/lib/labels';
import { queries } from '@/lib/queries';
import { useResource } from '@/lib/resource';

export type FilterName = 'shared' | 'region' | 'modality' | 'pathology' | 'procedure';
export type Filters = Record<FilterName, string>;

const nameRegion = (value: string) => (regionLabel as Record<string, string>)[value] ?? value;

export function describeFilter(name: FilterName, value: string): string {
  if (name === 'region') return nameRegion(value);
  if (name === 'modality') return nameModality(value);
  if (name === 'shared') return value === 'mine' ? 'My cases' : 'Shared with me';
  return value;
}

/** Facets with counts. One value per group; choosing it again removes it. */
export function CaseFilters({ filters, onChange, facets }: { filters: Filters; onChange: (name: FilterName, value: string) => void; facets: CaseFacets | undefined }) {
  return (
    <div className="space-y-6">
      <FilterGroup title="Ownership" name="shared" filters={filters} onChange={onChange} items={[{ value: '', label: 'All cases' }, { value: 'mine', label: 'My cases' }, { value: 'shared', label: 'Shared with me' }]} />
      <FacetGroup title="Region" name="region" facets={facets?.regions} describe={nameRegion} filters={filters} onChange={onChange} />
      <FacetGroup title="Modality" name="modality" facets={facets?.modalities} describe={nameModality} filters={filters} onChange={onChange} />
      <FacetGroup title="Pathology" name="pathology" facets={facets?.pathologies} filters={filters} onChange={onChange} />
      <FacetGroup title="Procedure" name="procedure" facets={facets?.procedures} filters={filters} onChange={onChange} />
      <StorageMeter />
    </div>
  );
}

const FEW = 7;
function FacetGroup({ title, name, facets, describe = (value) => value, filters, onChange }: { title: string; name: FilterName; facets: Facet[] | undefined; describe?: (value: string) => string; filters: Filters; onChange: (name: FilterName, value: string) => void }) {
  const [all, setAll] = useState(false);
  const known = facets ?? [];
  // A filter from a link may name a value that no case has any more. It must stay removable.
  const items = filters[name] && !known.some((item) => item.value === filters[name]) ? [{ value: filters[name], count: 0 }, ...known] : known;
  if (!items.length) return null;
  const shown = all ? items : items.filter((item, index) => index < FEW || item.value === filters[name]);
  return (
    <FilterGroup title={title} name={name} filters={filters} onChange={onChange} items={shown.map((item) => ({ value: item.value, label: describe(item.value), count: item.count }))}>
      {items.length > FEW && (
        <button type="button" className="mt-1 px-2 text-[13px] text-accent hover:underline" onClick={() => setAll(!all)}>{all ? 'Show fewer' : `Show all ${items.length}`}</button>
      )}
    </FilterGroup>
  );
}

function FilterGroup({ title, name, items, filters, onChange, children }: { title: string; name: FilterName; items: { value: string; label: string; count?: number }[]; filters: Filters; onChange: (name: FilterName, value: string) => void; children?: React.ReactNode }) {
  return (
    <div role="group" aria-label={title}>
      <p className="mb-1 px-2 text-[13px] font-medium">{title}</p>
      <ul>
        {items.map((item) => {
          const active = filters[name] === item.value;
          return (
            <li key={item.value}>
              <button
                type="button"
                aria-pressed={active}
                onClick={() => onChange(name, active ? '' : item.value)}
                className={clsx('flex w-full items-baseline gap-2 rounded-md px-2 py-1 text-left text-[13px] transition-colors', active ? 'bg-accent-soft font-medium text-accent' : 'text-dim hover:bg-raised hover:text-text')}
              >
                <span className="min-w-0 flex-1 truncate" title={item.label}>{item.label}</span>
                {item.count !== undefined && <span className={clsx('num text-xs', active ? 'text-accent' : 'text-faint')}>{item.count}</span>}
              </button>
            </li>
          );
        })}
      </ul>
      {children}
    </div>
  );
}

function StorageMeter() {
  const { data } = useResource(queries.storage());
  if (!data) return null;
  const share = data.quota_bytes ? data.used_bytes / data.quota_bytes : 0;
  return (
    <div className="border-t border-line px-2 pt-4 text-[13px]">
      <p className="mb-2 flex items-baseline justify-between gap-2"><span className="font-medium">Storage</span><Link href="/settings?section=storage" className="text-accent hover:underline">Details</Link></p>
      <Progress value={share} label="Storage used" tone={share > 0.95 ? 'danger' : share > 0.8 ? 'warn' : 'accent'} />
      <p className="mt-1.5 text-dim"><span className="num text-xs">{formatBytes(data.used_bytes)}</span> of <span className="num text-xs">{formatBytes(data.quota_bytes)}</span> used</p>
    </div>
  );
}
