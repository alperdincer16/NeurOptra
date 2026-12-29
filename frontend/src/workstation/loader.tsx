'use client';
import dynamic from 'next/dynamic';
import { Spinner } from '@/components/ui';

/** The workstation needs WebGL, workers and a large script: it is loaded only when it is opened. */
const Workstation = dynamic(() => import('./workstation').then((m) => m.Workstation), {
  ssr: false,
  loading: () => (
    <div className="flex h-dvh items-center justify-center bg-bg text-faint">
      <Spinner size={20} label="Loading the workstation" />
    </div>
  ),
});

export const WorkstationLoader = (props: { caseId: string; planId: string | null; commentId: string | null }) => <Workstation {...props} />;
