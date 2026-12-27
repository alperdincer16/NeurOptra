'use client';
import type { StructureInfo } from './api/types';
import { humanize } from './labels';
import { queries } from './queries';
import { useResource } from './resource';

/** The structure catalogue as a lookup. Unknown keys are shown readable instead of failing. */
export function useStructures(): { list: StructureInfo[]; label: (key: string) => string } {
  const { data } = useResource(queries.structures());
  const list = data ?? [];
  return { list, label: (key) => list.find((entry) => entry.key === key)?.label ?? humanize(key) };
}
