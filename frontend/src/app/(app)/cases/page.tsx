import type { Metadata } from 'next';
import { Dashboard } from '@/components/cases/dashboard';

export const metadata: Metadata = { title: 'Cases' };

export default function CasesPage() {
  return <Dashboard />;
}
