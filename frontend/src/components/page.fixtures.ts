/**
 * Pages without a browser, for their tests. A component is rendered to text. Effects do not run then,
 * so what the page would load is put into the store before, and what is drawn only when somebody
 * opens it is missing, so the tests collect what the menus offer. A test replaces both before
 * anything else is loaded:
 *
 *     const menus = vi.hoisted((): MenuItem[][] => []);
 *     vi.mock('@/lib/resource', async (original) => (await import('../page.fixtures')).storeOnly(await original()));
 *     vi.mock('@/components/ui', async (original) => ({ ...(await original<object>()), Menu: ({ items }: { items: MenuItem[] }) => void menus.push(items) }));
 */
import { createElement, isValidElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { MenuItem } from '@/components/ui';
import { TooltipProvider } from '@/components/ui/tooltip';
import type { AuthState, Case, Mesh, MeshVersion, User } from '@/lib/api/types';
import { useAuth } from '@/lib/auth';

type Store = typeof import('@/lib/resource');
/** The store of the pages, whose components show what is in it and load nothing. */
export const storeOnly = (real: Store): Store => ({
  ...real,
  useResource: (query) => ({ data: query ? real.peekResource(query.key) : undefined, error: null, loading: false, reload: async () => undefined }),
});

/** Who is signed in while a page is rendered, if anybody, and what else the server said about it. */
export function signIn(user: Partial<User> | null, more: Partial<AuthState> = {}): void {
  const auth: AuthState = {
    status: user ? 'authenticated' : 'anonymous', user: user && ({ id: 'me', full_name: 'Petra Lang', role: 'surgeon', institution: null, ...user } as User), csrf_token: 'token', idle_timeout_seconds: 1800, expires_at: null, ...more,
  };
  // Rendering to text reads what the store started with.
  Object.assign(useAuth.getInitialState(), { auth });
  useAuth.setState({ auth });
}

// ------------------------------------------------------------- what a page shows

const entities: Record<string, string> = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#x27;': '’' };
const plain = (html: string): string => html.replace(/<[^>]*>/g, ' ').replace(/&[^;]+;/g, (entity) => entities[entity] ?? entity).replace(/\s+/g, ' ').replace(/ ([.,;])/g, '$1').trim();

/** What a person reads in it. */
export const textOf = (node: ReactNode): string => plain(renderToStaticMarkup(createElement(TooltipProvider, null, node)));

type Entry = Extract<MenuItem, { onSelect: () => void }>;
/** The entries of a menu by their labels. */
export const entriesOf = (items: MenuItem[] | undefined): Record<string, Entry | undefined> =>
  Object.fromEntries((items ?? []).flatMap((item) => ('onSelect' in item ? [[textOf(item.label), item] as const] : [])));

/** A plain button in part of a page, for what happens when it is pressed. */
export function buttonIn(node: ReactNode, text: string): { onClick: () => void } | null {
  if (Array.isArray(node)) return node.reduce<{ onClick: () => void } | null>((found, child) => found ?? buttonIn(child as ReactNode, text), null);
  if (!isValidElement<{ children?: ReactNode; onClick: () => void }>(node)) return null;
  return node.type === 'button' && textOf(node.props.children) === text ? node.props : buttonIn(node.props.children, text);
}

// ------------------------------------------------------------- what a page is about

export const caseOf = (more: Partial<Case> = {}): Case => ({
  id: 'c1', case_identifier: 'STUDY-1', name: 'Left parietal lesion', contains_phi: false, pathology: null, region: 'cranial', procedure: null, notes: null, tags: [], status: 'active', processing_status: 'ready',
  modalities: ['CT'], reference_series_id: null, is_sample: false, owner: { id: 'me', full_name: 'Petra Lang' }, permission: 'owner', has_thumbnail: false,
  counts: { series: 1, segmentations: 1, meshes: 1, plans: 0, comments: 0 }, storage_bytes: 1000, created_at: '2026-01-05T08:00:00Z', updated_at: '2026-01-05T08:00:00Z', last_opened_at: null, ...more,
});

/** A model that was made from the images and not changed since. */
export function modelOf(name: string, more: Partial<Mesh> = {}): Mesh {
  const id = name.toLowerCase();
  const version: MeshVersion = {
    id: `${id}-v1`, mesh_id: id, number: 1, kind: 'original', label: 'Reconstruction', plan_id: null, parent_version_id: null, sha256: '', vertex_count: 60_000, triangle_count: 120_000, volume_ml: 531.2, area_cm2: 900,
    watertight: true, manifold: true, bounds: [[0, 0, 0], [100, 120, 90]], quality: {}, deviation: null, created_at: '2026-01-05T08:00:00Z', created_by: null,
  };
  return {
    id, case_id: 'c1', plan_id: null, parent_mesh_id: null, segmentation_id: `${id}-mask`, name, structure: id, group: 'Anatomy', color: '#ffffff', opacity: 1, origin: 'imaging', source_method: 'automated', source_edited_fraction: null,
    review_status: 'unreviewed', changed_since_review: false, reviewed_by: null, reviewed_at: null, owner_only: false,
    original_version: version, current_version: version, left_behind_ids: [], reconstruction_ids: [version.id], version_count: 1, outdated: false, left_behind: false, created_at: '2026-01-05T08:00:00Z', updated_at: '2026-01-05T08:00:00Z', ...more,
  };
}
