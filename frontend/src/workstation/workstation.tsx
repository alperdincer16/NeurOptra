'use client';
import { useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';
import { Group, Panel, Separator, useDefaultLayout } from 'react-resizable-panels';
import { useShallow } from 'zustand/react/shallow';
import { Button, EmptyState, Spinner } from '@/components/ui';
import { useAuth } from '@/lib/auth';
import { useGraphicsLost } from './hooks';
import { session } from './session';
import { useCase } from './state/case';
import { useBusy } from './state/operations';
import { useUi } from './state/ui';
import { useView } from './state/view';
import { openWorkspace } from './state/workspace';
import { AnatomyPanel } from './panels/anatomy';
import { Dialogs } from './panels/dialogs';
import { Inspector } from './panels/inspector';
import { ToolBar, TopBar } from './panels/top-bar';
import { useShortcuts } from './shortcuts';
import { BottomPanel } from './timeline/bottom-panel';
import { Viewport } from './views/viewport';
import './tools/acpc';
import './tools/basic';
import './tools/edit';
import './tools/outline';
import './tools/remove';
import './tools/segment';
import './tools/trajectory';

export function Workstation({ caseId, planId }: { caseId: string; planId: string | null }) {
  const status = useCase((s) => s.status);
  const error = useCase((s) => s.error);
  const role = useAuth((s) => s.auth?.user?.role ?? 'viewer');
  const [attempt, setAttempt] = useState(0);
  const router = useRouter();
  // The plan in the address only decides what is opened first; switching plans happens inside.
  const [firstPlan] = useState(planId);

  useEffect(() => {
    if (!('WebGL2RenderingContext' in window)) {
      useCase.setState({ status: 'error', error: 'This browser has no WebGL 2. Use a current version of Chrome, Edge, Firefox or Safari and allow hardware acceleration.' });
      return;
    }
    const controller = new AbortController();
    const opened = openWorkspace(caseId, firstPlan, role, controller.signal);
    return () => {
      controller.abort();
      void opened.then((close) => close());
    };
  }, [caseId, firstPlan, role, attempt]);

  if (status === 'error') {
    return (
      <div className="flex h-dvh items-center justify-center bg-bg">
        <EmptyState title="The workstation could not open this case" action={<div className="flex gap-2"><Button variant="primary" onClick={() => { useCase.setState({ status: 'loading', error: null }); setAttempt((n) => n + 1); }}>Try again</Button><Button onClick={() => router.push('/cases')}>All cases</Button></div>}>
          {error}
        </EmptyState>
      </div>
    );
  }
  if (status === 'loading') {
    return (
      <div className="flex h-dvh items-center justify-center gap-3 bg-bg text-dim">
        <Spinner size={18} /> Opening the case
      </div>
    );
  }
  return <Desk />;
}

const separator = 'bg-line transition-colors hover:bg-accent data-[separator=active]:bg-accent focus-visible:bg-accent focus-visible:outline-none';

function Desk() {
  useShortcuts();
  const panels = useUi((s) => s.panels);
  const columns = [...(panels.left ? ['left'] : []), 'middle', ...(panels.right ? ['right'] : [])];
  const rows = ['views', ...(panels.bottom ? ['bottom'] : [])];
  const horizontal = useDefaultLayout({ id: 'np-desk', panelIds: columns });
  const vertical = useDefaultLayout({ id: 'np-desk-rows', panelIds: rows });
  return (
    <div className="flex h-dvh flex-col overflow-hidden bg-bg text-text">
      <TopBar />
      <ToolBar />
      <Group id="np-desk" orientation="horizontal" defaultLayout={horizontal.defaultLayout} onLayoutChanged={horizontal.onLayoutChanged} className="min-h-0 flex-1">
        {panels.left && <Panel id="left" defaultSize="272px" minSize="210px" maxSize="420px" groupResizeBehavior="preserve-pixel-size"><AnatomyPanel /></Panel>}
        {panels.left && <Separator className={`w-[3px] ${separator}`} />}
        <Panel id="middle" minSize="30%">
          <Group id="np-desk-rows" orientation="vertical" defaultLayout={vertical.defaultLayout} onLayoutChanged={vertical.onLayoutChanged}>
            <Panel id="views" minSize="30%" className="relative"><Viewport /><BusyOverlay /></Panel>
            {panels.bottom && <Separator className={`h-[3px] ${separator}`} />}
            {panels.bottom && <Panel id="bottom" defaultSize="176px" minSize="110px" maxSize="60%" groupResizeBehavior="preserve-pixel-size"><BottomPanel /></Panel>}
          </Group>
        </Panel>
        {panels.right && <Separator className={`w-[3px] ${separator}`} />}
        {panels.right && <Panel id="right" defaultSize="304px" minSize="260px" maxSize="460px" groupResizeBehavior="preserve-pixel-size"><Inspector /></Panel>}
      </Group>
      <StatusBar />
      <Dialogs />
    </div>
  );
}

/** Long computations run in a worker; this says which one, without covering the view, and lets the user stop it. */
export function BusyOverlay() {
  const { label, stop } = useBusy(useShallow((s) => ({ label: s.label, stop: s.stop })));
  const lost = useGraphicsLost();
  if (lost) {
    return (
      <div className="absolute inset-0 z-10 flex items-center justify-center bg-overlay">
        <p className="rounded-lg border border-line-strong bg-raised px-4 py-3 text-sm">The graphics card was reset. The view returns in a moment; nothing is lost.</p>
      </div>
    );
  }
  if (!label) return null;
  return (
    <div className="absolute left-1/2 top-3 z-10 flex -translate-x-1/2 items-center gap-2 rounded-lg border border-line-strong bg-raised px-3 py-1.5 text-[13px] shadow-popover">
      <span role="status" className="flex items-center gap-2"><Spinner size={14} /> {label}</span>
      {stop && <Button size="sm" className="-my-1 -mr-1.5" title="Stops the calculation. Nothing is changed." onClick={stop}>Stop</Button>}
    </div>
  );
}

function StatusBar() {
  const hint = useView((s) => s.hint);
  const { jobs, readOnly } = useCase(useShallow((s) => ({ jobs: s.jobs, readOnly: s.readOnly })));
  const running = jobs.find((j) => j.status === 'running' || j.status === 'queued');
  return (
    <footer className="flex h-6 shrink-0 items-center gap-4 border-t border-line bg-surface px-3 text-xs text-dim">
      <span className="min-w-0 flex-1 truncate">{hint ?? (readOnly ? 'You can view this case. Changes you make here are not stored.' : '')}</span>
      {running && <span className="num shrink-0 text-accent">{running.stage || 'Waiting'} {Math.round(running.progress * 100)}%</span>}
      {session().gpu.software && <span className="shrink-0 text-warn" title="The browser draws without a graphics card. Allow hardware acceleration for smooth 3D.">Software rendering</span>}
      <span className="shrink-0">Research and education only. Not for clinical decisions.</span>
    </footer>
  );
}
