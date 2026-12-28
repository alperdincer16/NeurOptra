/** Worker entry: serves the geometry engine and the surgical operations. Started by client.ts. */
import { surgeryOps } from '../surgery/worker-ops';
import { analysisOps } from './analysis';
import { createGeometryEngine } from './engine';
import { serve, type WorkerScopeLike } from './rpc';

serve(self as unknown as WorkerScopeLike, { ...createGeometryEngine(), ...surgeryOps, ...analysisOps });
