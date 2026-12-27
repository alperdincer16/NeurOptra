import type { Metadata } from 'next';
import { AdminPage } from '@/components/admin/admin-page';
import { RequireAuth } from '@/components/shell/require-auth';

export const metadata: Metadata = { title: 'Administration' };

export default function AdminRoute() {
  return <RequireAuth role="admin"><AdminPage /></RequireAuth>;
}
