'use client';
import { Check, X } from 'lucide-react';
import { useState } from 'react';
import { trackJob } from '@/components/cases/jobs';
import { DialogActions } from '@/components/shell/dialog-actions';
import { Badge, Banner, Button, Dialog, SelectField, toast, type Tone } from '@/components/ui';
import { api } from '@/lib/api/client';
import type { Registration, Series } from '@/lib/api/types';
import { formatMm, formatPercent, formatRelative } from '@/lib/format';
import { humanize, registrationModes } from '@/lib/labels';
import { queries } from '@/lib/queries';
import { refreshResources, setResource } from '@/lib/resource';
import { describeSeries } from '@/lib/series';
import { useSubmit } from '@/lib/use-submit';
import { Fact } from './parts';

const quality: Record<Registration['quality'], { label: string; tone: Tone }> = {
  good: { label: 'Checks passed', tone: 'ok' },
  review: { label: 'Needs a close look', tone: 'warn' },
  failed: { label: 'Checks failed', tone: 'danger' },
};
const decision: Record<Registration['status'], { label: string; tone: Tone }> = {
  unreviewed: { label: 'Waiting for your decision', tone: 'warn' },
  accepted: { label: 'Accepted', tone: 'ok' },
  rejected: { label: 'Rejected', tone: 'neutral' },
};

export function RegisterDialog({ moving, series, referenceId, onClose }: { moving: Series | null; series: Series[]; referenceId: string | null; onClose: () => void }) {
  return (
    <Dialog
      open={moving !== null}
      onOpenChange={(open) => !open && onClose()}
      title="Register two series"
      description="Aligns one series with another, so that both can be overlaid and share one coordinate system."
    >
      {moving && <RegisterForm moving={moving} series={series} referenceId={referenceId} onClose={onClose} />}
    </Dialog>
  );
}

function RegisterForm({ moving, series, referenceId, onClose }: { moving: Series; series: Series[]; referenceId: string | null; onClose: () => void }) {
  const [mode, setMode] = useState<Registration['mode']>('rigid');
  // The reference series defines the coordinates of the case, so it can be warped into a copy but never moved.
  const movable = mode === 'deformable' ? series : series.filter((entry) => entry.id !== referenceId);
  const [wanted, setWanted] = useState(moving.id);
  const movingId = movable.some((entry) => entry.id === wanted) ? wanted : movable[0]?.id ?? wanted;
  const others = series.filter((entry) => entry.id !== movingId);
  const [chosen, setChosen] = useState(referenceId);
  const fixedId = others.some((entry) => entry.id === chosen) ? chosen : (others.find((entry) => entry.id === referenceId) ?? others[0])?.id ?? null;
  const { pending, message, submit } = useSubmit();
  const options = (list: Series[]) => list.map((entry) => ({ value: entry.id, label: `${describeSeries(entry)}${entry.id === referenceId ? ' (reference)' : ''}` }));
  return (
    <form
      className="space-y-4"
      onSubmit={(event) => {
        event.preventDefault();
        if (!fixedId) return;
        void submit(async () => {
          trackJob(await api.series.register(movingId, fixedId, mode));
          onClose();
          toast.info('Registration started', { description: 'The result is listed under Registrations when it is ready.' });
        });
      }}
    >
      {message && <Banner tone="danger">{message}</Banner>}
      <SelectField label="Move this series" value={movingId} onChange={setWanted} options={options(movable)} />
      <SelectField label="Onto this series" hint="It stays where it is. Usually the reference series." value={fixedId} onChange={setChosen} options={options(others)} />
      <SelectField label="Transformation" value={mode} onChange={(value) => setMode(value as Registration['mode'])} options={registrationModes} />
      <DialogActions>
        <Button onClick={onClose}>Cancel</Button>
        <Button type="submit" variant="primary" loading={pending} disabled={!fixedId}>Start registration</Button>
      </DialogActions>
    </form>
  );
}

export function RegistrationList({ registrations, series, mayEdit }: { registrations: Registration[]; series: Series[]; mayEdit: boolean }) {
  return (
    <ul className="border-t border-line">
      {registrations.map((entry) => <RegistrationRow key={entry.id} registration={entry} series={series} mayEdit={mayEdit} />)}
    </ul>
  );
}

function RegistrationRow({ registration, series, mayEdit }: { registration: Registration; series: Series[]; mayEdit: boolean }) {
  const [saving, setSaving] = useState<Registration['status'] | null>(null);
  const name = (id: string) => {
    const found = series.find((entry) => entry.id === id);
    return found ? describeSeries(found) : 'a deleted series';
  };
  const decide = async (status: 'accepted' | 'rejected') => {
    setSaving(status);
    try {
      const saved = await api.series.reviewRegistration(registration.id, status);
      setResource<Registration[]>(queries.registrations(registration.case_id).key, (list) => list.map((entry) => (entry.id === saved.id ? saved : entry)));
      toast.success(status === 'accepted' ? 'Registration accepted' : 'Registration rejected', {
        description: status === 'accepted' ? 'The series is now shown in the coordinates of the case.' : 'The series keeps its own position.',
      });
      void refreshResources(`/cases/${registration.case_id}/`);
    } catch (cause) {
      toast.error('The decision was not saved', cause);
    } finally {
      setSaving(null);
    }
  };
  const { metric } = registration;
  return (
    <li className="grid grid-cols-1 gap-x-10 gap-y-3 border-b border-line py-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.3fr)]">
      <div className="min-w-0">
        <p><span className="font-medium">{name(registration.moving_series_id)}</span> <span className="text-dim">onto</span> <span className="font-medium">{name(registration.fixed_series_id)}</span></p>
        <p className="mt-0.5 text-[13px] text-dim">{registrationModes.find((mode) => mode.value === registration.mode)?.label} registration, {formatRelative(registration.created_at)}</p>
        <div className="mt-2 flex flex-wrap gap-1.5">
          <Badge tone={quality[registration.quality].tone}>{quality[registration.quality].label}</Badge>
          <Badge tone={decision[registration.status].tone}>{decision[registration.status].label}</Badge>
        </div>
        {mayEdit && (
          <div className="mt-3 flex flex-wrap gap-2">
            {registration.status !== 'accepted' && registration.quality !== 'failed' && <Button size="sm" variant="primary" loading={saving === 'accepted'} disabled={saving !== null} onClick={() => void decide('accepted')}>Accept</Button>}
            {registration.status !== 'rejected' && <Button size="sm" loading={saving === 'rejected'} disabled={saving !== null} onClick={() => void decide('rejected')}>Reject</Button>}
          </div>
        )}
        {mayEdit && registration.status !== 'accepted' && registration.quality !== 'failed' && (
          <p className="mt-2 text-[13px] text-dim">Make sure that both examinations are of the same person: the checks cannot tell. After accepting, look at both images together in the workstation, and reject the registration if they do not fit.</p>
        )}
        {registration.quality === 'failed' && (
          <p className="mt-2 text-[13px] text-dim">A registration with failed checks cannot be accepted. Try another series of the same examination, because the others move along with it. Otherwise the series may show different regions or different persons. An MRI may not fit a CT that lacks the upper part of the head.</p>
        )}
      </div>
      <div className="min-w-0">
        <ul className="space-y-1 text-[13px]">
          {registration.checks.map((check) => (
            <li key={check.name} className="flex gap-2">
              {check.passed ? <Check size={14} aria-label="Passed" className="mt-[3px] shrink-0 text-ok" /> : <X size={14} aria-label="Not passed" className="mt-[3px] shrink-0 text-danger" />}
              <span><span className="font-medium">{humanize(check.name)}.</span> <span className="text-dim">{check.detail}</span></span>
            </li>
          ))}
        </ul>
        <dl className="mt-3 flex flex-wrap gap-x-8 gap-y-2">
          <Fact label={humanize(metric.name)}><span className="num text-xs">{metric.before.toFixed(3)} → {metric.after.toFixed(3)}</span></Fact>
          <Fact label="Overlap"><span className="num text-xs">{formatPercent(registration.overlap_fraction)}</span></Fact>
          {registration.inverse_consistency_mm !== null && <Fact label="Round-trip error"><span className="num text-xs">{formatMm(registration.inverse_consistency_mm)}</span></Fact>}
        </dl>
      </div>
    </li>
  );
}
