'use client';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { Button, toast, type ButtonProps } from '@/components/ui';
import { api } from '@/lib/api/client';
import { casePath, refreshCaseLists } from './case-parts';

export type Sample = 'cranial' | 'spine';
export const sampleInfo: Record<Sample, { action: string; description: string }> = {
  cranial: { action: 'Open the cranial sample case', description: 'Head MRI with segmented brain structures, for planning a craniotomy.' },
  spine: { action: 'Open the spine sample case', description: 'Spine imaging with segmented vertebrae, for planning screws.' },
};

/** Adds a ready-made case and goes to it. Its page shows how the preparation advances. */
export function useSampleCase() {
  const router = useRouter();
  const [pending, setPending] = useState<Sample | null>(null);
  const open = async (sample: Sample) => {
    setPending(sample);
    try {
      const { case: created } = await api.cases.createSample(sample);
      refreshCaseLists();
      router.push(casePath(created.id));
    } catch (cause) {
      toast.error('The sample case could not be opened', cause);
      setPending(null);
    }
  };
  return { pending, open };
}

export function SampleButton({ sample, state, ...button }: { sample: Sample; state: ReturnType<typeof useSampleCase> } & Omit<ButtonProps, 'onClick'>) {
  return (
    <Button {...button} loading={state.pending === sample} disabled={state.pending !== null} onClick={() => void state.open(sample)}>
      {sampleInfo[sample].action}
    </Button>
  );
}
