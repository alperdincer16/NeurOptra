'use client';
import { Check, TriangleAlert } from 'lucide-react';
import { Fact, Loaded } from '@/components/case/parts';
import { SettingsBlock } from '@/components/shell/section-page';
import { Badge, Banner } from '@/components/ui';
import type { Sequence, SystemCapabilities } from '@/lib/api/types';
import { humanize, sequenceLabel } from '@/lib/labels';
import { queries } from '@/lib/queries';
import { useResource } from '@/lib/resource';
import { useStructures } from '@/lib/structures';

const environmentLabel: Record<SystemCapabilities['environment'], string> = { production: 'Production', development: 'Development', test: 'Test' };
const jobsLabel: Record<string, string> = { celery: 'On separate workers', thread: 'On this server', inline: 'Within each request, for tests only' };
const functionLabel: Record<string, string> = {
  import: 'Import of images and surfaces',
  registration: 'Registration of series',
  segmentation: 'Automatic segmentation',
  meshing: 'Models from segmentations',
  model_export: 'Export of models',
  segmentation_export: 'Export of segmentations',
  sample_cases: 'Sample cases',
  reports: 'Reports (PDF)',
  presentations: 'Presentations (PPTX)',
  email: 'Email',
};

/** What this installation can do. It is set up on the server, so everything here is only shown. */
export function System() {
  const system = useResource(queries.capabilitiesOfSystem());
  return (
    <Loaded resource={system} what="state of the server">
      {(data) => (
        <>
          <SettingsBlock title="This server">
            <dl className="grid grid-cols-2 gap-x-8 gap-y-3 sm:grid-cols-3">
              <Fact label="Version"><span className="num text-xs">{data.version}</span></Fact>
              <Fact label="Mode">{environmentLabel[data.environment]}</Fact>
              <Fact label="Background work">{jobsLabel[data.job_backend] ?? data.job_backend}</Fact>
            </dl>
            {data.environment !== 'production' && (
              <Banner tone="warn" className="mt-4" title="Do not store patient data here">
                This server does not run in production mode. Without a mail server, everybody who can reach it can read the emails it writes, including links that set a new password.
              </Banner>
            )}
          </SettingsBlock>
          <SettingsBlock title="Functions">
            <ul className="grid grid-cols-1 gap-x-8 text-[13px] sm:grid-cols-2">
              {Object.entries(data.features).map(([name, { available, reason }]) => (
                <li key={name} className="flex gap-2.5 border-t border-line py-2">
                  {available ? <Check size={15} aria-label="Available" className="mt-0.5 shrink-0 text-ok" /> : <TriangleAlert size={15} aria-label="Not available" className="mt-0.5 shrink-0 text-warn" />}
                  <span className="min-w-0">{functionLabel[name] ?? humanize(name)}{!available && <span className="block text-dim">{reason}</span>}</span>
                </li>
              ))}
            </ul>
          </SettingsBlock>
          <Models models={data.models} />
        </>
      )}
    </Loaded>
  );
}

const nameSequences = (sequences: string) => sequences.split(' or ').map((key) => sequenceLabel[key as Sequence] ?? key).join(' or ');

function Models({ models }: { models: SystemCapabilities['models'] }) {
  const { label } = useStructures();
  return (
    <SettingsBlock title="AI models" description="NeurOptra comes without trained models. One that is installed on the server is offered for the images it was made for, and each result names the model and its version. How well it works has to be tested by your institution.">
      {models.length ? (
        <ul className="border-t border-line">
          {models.map((model) => (
            <li key={model.id} className="border-b border-line py-3.5">
              <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
                <h3 className="font-medium">{model.name}</h3>
                {model.version && <span className="num text-xs text-dim">{model.version}</span>}
                <Badge tone={model.available ? 'ok' : 'warn'}>{model.available ? 'Available' : 'Cannot be used'}</Badge>
              </div>
              {model.reason && <p className="mt-0.5 text-[13px] text-dim">{model.reason}</p>}
              {model.structures.length > 0 && (
                <dl className="mt-2.5 grid grid-cols-1 gap-x-8 gap-y-2.5 sm:grid-cols-2">
                  <Fact label="Finds">{model.structures.map(label).join(', ')}</Fact>
                  <Fact label={model.required_sequences.length > 1 ? 'Needs all of these images' : 'Needs images of the kind'}>{model.required_sequences.map(nameSequences).join(' + ')}</Fact>
                  <Fact label="Intended use">{model.intended_use}</Fact>
                  <Fact label="License">{model.license}</Fact>
                </dl>
              )}
            </li>
          ))}
        </ul>
      ) : <p className="text-[13px] text-dim">No model is installed. Automatic segmentation uses image processing and a brain atlas. The file docs/AI_MODELS.md of the software describes how to add a model.</p>}
    </SettingsBlock>
  );
}
