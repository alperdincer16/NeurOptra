/** Sets AC, PC and a midline point with one click each, then gives the tool used before back. */
import { toast } from '@/components/ui';
import { markAcPc, markedAcPc, useAcPc, type AcPc } from '../state/stereotaxy';
import { setView, view } from '../state/view';
import { redrawOverlays } from '../views/panes';
import { chooseTool } from './choose';
import { registerTool } from './types';

export const ACPC_POINTS: { key: keyof AcPc; label: string; full: string }[] = [
  { key: 'ac', label: 'AC', full: 'the anterior commissure' },
  { key: 'pc', label: 'PC', full: 'the posterior commissure' },
  { key: 'midline', label: 'Midline', full: 'any other point in the midsagittal plane, for example in the falx' },
];
let before = 'navigate';

function ask(which: keyof AcPc): void {
  useAcPc.setState({ next: which });
  setView({ hint: `Click ${ACPC_POINTS.find((p) => p.key === which)!.full} on a slice. Escape stops.` });
}
/** Asking again for the same point puts the tool down. */
export function startAcPc(which: keyof AcPc): void {
  if (view().tool === 'acpc') {
    if (useAcPc.getState().next === which) stop();
    else ask(which);
    return;
  }
  before = view().tool;
  chooseTool('acpc');
  ask(which);
}
const stop = (): void => chooseTool(before === 'acpc' ? 'navigate' : before);

registerTool({
  id: 'acpc',
  works: 'slice',
  cursor: () => 'crosshair',
  deactivate: () => useAcPc.setState({ next: null }),
  down(p) {
    const { next } = useAcPc.getState();
    if (p.on !== 'slice' || !next) return false;
    setView({ cursor: p.world });
    if (!markAcPc(next, p.world)) return void toast.info('That point is too close to the others', { description: 'AC, PC and the midline point have to span the midsagittal plane.' });
    redrawOverlays();
    const missing = ACPC_POINTS.find(({ key }) => !markedAcPc()[key]);
    if (missing) ask(missing.key);
    else stop();
  },
  key(event) {
    if (event.key !== 'Escape') return false;
    stop();
    return true;
  },
});
