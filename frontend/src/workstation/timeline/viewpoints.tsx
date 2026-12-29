'use client';
/** Saved cameras. They belong to the plan and show whichever step is active. */
import { Plus } from 'lucide-react';
import { useState } from 'react';
import { ContextMenu, type MenuItem } from '@/components/ui';
import type { Viewpoint } from '@/lib/api/types';
import { EditableName } from '../panels/anatomy';
import { useCase } from '../state/case';
import { changeData, usePlan, useStage } from '../state/plan';
import { newId } from '../state/plan-data';
import { shownScene } from '../views/panes';
import { fly } from '../views/look';
import { activeCamera } from './player';
import { CardMenu } from './steps';
import { Thumbnail } from './thumbnail';

export function Viewpoints() {
  const viewpoints = usePlan((s) => s.document.data.viewpoints);
  const readOnly = useCase((s) => s.readOnly);
  const add = () => {
    const camera = activeCamera();
    if (camera) changeData('Save view', (d) => ({ ...d, viewpoints: [...d.viewpoints, { id: newId(), name: `View ${d.viewpoints.length + 1}`, camera }] }));
  };
  return (
    <ul className="scroll-slim flex h-full items-start gap-2 overflow-x-auto p-2.5" aria-label="Saved views">
      {viewpoints.map((v) => <Card key={v.id} viewpoint={v} readOnly={readOnly} />)}
      {readOnly ? !viewpoints.length && <li className="p-2 text-[13px] text-dim">No views have been saved in this plan.</li> : (
        <li className="shrink-0">
          <button type="button" disabled={!shownScene()} onClick={add} className="flex h-[108px] w-28 flex-col items-center justify-center gap-1.5 rounded-lg border border-dashed border-line-strong text-[13px] text-dim hover:border-accent hover:text-accent"><Plus size={16} />Save this view</button>
        </li>
      )}
    </ul>
  );
}

function Card({ viewpoint: v, readOnly }: { viewpoint: Viewpoint; readOnly: boolean }) {
  const stage = useStage();
  const [editing, setEditing] = useState(false);
  const change = (label: string, patch: Partial<Viewpoint>) => changeData(label, (d) => ({ ...d, viewpoints: d.viewpoints.map((other) => (other.id === v.id ? { ...other, ...patch } : other)) }));
  const items: MenuItem[] = [
    { label: 'Go to this view', onSelect: () => fly(v.camera) },
    ...(readOnly ? [] : [
      { label: 'Rename', onSelect: () => setTimeout(() => setEditing(true)) },
      { label: 'Replace by current view', onSelect: () => { const camera = activeCamera(); if (camera) change('Change view', { camera }); } },
      { kind: 'separator' } as const,
      { label: 'Delete', danger: true, onSelect: () => changeData('Delete view', (d) => ({ ...d, viewpoints: d.viewpoints.filter((other) => other.id !== v.id) })) },
    ]),
  ];
  return (
    <ContextMenu items={items}>
      <li className="group/row relative w-[148px] shrink-0 overflow-hidden rounded-lg border border-line bg-raised hover:border-line-strong">
        <button type="button" aria-label={`Go to ${v.name}`} onClick={() => fly(v.camera)} className="block h-20 w-full"><Thumbnail stage={stage} camera={v.camera} /></button>
        <div className="flex h-7 items-center gap-1.5 px-2 text-[13px]">
          <EditableName value={v.name} editing={editing} onEditing={(on) => !readOnly && setEditing(on)} onChange={(name) => change('Rename view', { name })} />
        </div>
        <div className="absolute right-1 top-1"><CardMenu label={`Actions for ${v.name}`} items={items} /></div>
      </li>
    </ContextMenu>
  );
}
