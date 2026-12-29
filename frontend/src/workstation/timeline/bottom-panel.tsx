'use client';
/** Bottom panel: the steps of the plan and playback, history, saved views, alternative plans and comments. */
import clsx from 'clsx';
import { Pause, Play, SkipBack, SkipForward } from 'lucide-react';
import { Tabs as RadixTabs } from 'radix-ui';
import { useState } from 'react';
import { IconButton, SelectField } from '@/components/ui';
import { Kept } from '../panels/kept';
import { useCase } from '../state/case';
import { usePlan } from '../state/plan';
import { stageIndex } from '../state/plan-data';
import { useUi } from '../state/ui';
import { stepStage } from '../shortcuts';
import { Comments } from './comments';
import { History } from './history';
import { Plans } from './plans';
import { player, showPosition, usePlayer } from './player';
import { Steps } from './steps';
import { Viewpoints } from './viewpoints';

export function BottomPanel() {
  const tab = useUi((s) => s.bottomTab);
  const plans = useCase((s) => s.plans.length);
  const steps = usePlan((s) => s.document.data.stages.length);
  const views = usePlan((s) => s.document.data.viewpoints.length);
  const tabs: { value: typeof tab; label: string; count?: number; content: React.ReactNode }[] = [
    { value: 'timeline', label: 'Timeline', count: steps, content: <Steps /> },
    { value: 'plans', label: 'Plans', count: Math.max(1, plans), content: <Plans /> },
    { value: 'viewpoints', label: 'Views', count: views, content: <Viewpoints /> },
    { value: 'history', label: 'History', content: <History /> },
    { value: 'comments', label: 'Comments', content: <Comments /> },
  ];
  return (
    <RadixTabs.Root value={tab} onValueChange={(next) => useUi.setState({ bottomTab: next as typeof tab })} className="flex h-full flex-col bg-surface">
      <div className="flex h-9 shrink-0 items-center gap-3 border-b border-line pl-3 pr-2">
        <RadixTabs.List className="scroll-slim flex h-full min-w-0 gap-4 overflow-x-auto" aria-label="Plan">
          {tabs.map((t) => (
            <RadixTabs.Trigger key={t.value} value={t.value} className="-mb-px whitespace-nowrap border-b-2 border-transparent text-[13px] font-medium text-dim hover:text-text data-[state=active]:border-accent data-[state=active]:text-text">
              {t.label}{t.count ? <span className="num ml-1.5 text-xs text-faint">{t.count}</span> : null}
            </RadixTabs.Trigger>
          ))}
        </RadixTabs.List>
        <Playback />
      </div>
      {tabs.map((t) => <RadixTabs.Content key={t.value} value={t.value} forceMount className="min-h-0 flex-1 outline-none data-[state=inactive]:hidden"><Kept open={t.value === tab}>{t.content}</Kept></RadixTabs.Content>)}
    </RadixTabs.Root>
  );
}

const SPEEDS = [0.5, 1, 2, 4];
function Playback() {
  const { playing, position, speed } = usePlayer();
  const data = usePlan((s) => s.document.data);
  const [scrub, setScrub] = useState<number | null>(null);
  const last = data.stages.length - 1;
  const active = Math.max(0, stageIndex(data, data.active_stage_id ?? ''));
  const shown = playing ? position : (scrub ?? active);
  const only = last < 1;
  const release = () => {
    if (scrub === null) return;
    setScrub(null);
    player.stop();
  };
  return (
    <div className={clsx('ml-auto flex shrink-0 items-center gap-1', only && 'opacity-60')}>
      <IconButton size="sm" label="Previous step" shortcut="←" disabled={active === 0} onClick={() => stepStage(-1)}><SkipBack size={14} /></IconButton>
      <IconButton size="sm" label={playing ? 'Pause' : 'Play all steps'} shortcut="Space" disabled={only} onClick={() => void player.toggle()}>{playing ? <Pause size={15} /> : <Play size={15} />}</IconButton>
      <IconButton size="sm" label="Next step" shortcut="→" disabled={active >= last} onClick={() => stepStage(1)}><SkipForward size={14} /></IconButton>
      <input
        type="range"
        aria-label="Position in the plan"
        aria-valuetext={data.stages[Math.round(shown)]?.name}
        min={0}
        max={Math.max(1, last)}
        step={0.01}
        value={shown}
        disabled={only}
        onChange={(e) => {
          const next = Number(e.target.value);
          if (playing) player.cancel();
          setScrub(next);
          showPosition(next);
        }}
        onPointerUp={release}
        onKeyUp={release}
        onBlur={release}
        className="mx-1 w-32 accent-[var(--accent)] max-lg:hidden"
      />
      <SelectField small className="w-[70px]" ariaLabel="Speed" value={String(speed)} onChange={(v) => usePlayer.setState({ speed: Number(v) })} options={SPEEDS.map((s) => ({ value: String(s), label: `${s}×` }))} />
    </div>
  );
}
