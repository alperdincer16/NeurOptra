/** The geometry engine and the surgical operations, running in a worker. */
import type { SurgeryApi } from '../surgery/worker-ops';
import type { GeometryApi } from './contract';
import { connect, type Remote } from './rpc';

export type GeometryClient = GeometryApi & Remote<SurgeryApi> & { dispose(): void };

/**
 * Starts lazily with the first call. Calls run one after the other in the order they were made;
 * use a second client when a long operation must not delay an interactive one.
 */
export function createGeometryClient(): GeometryClient {
  return connect<GeometryApi & SurgeryApi>(
    () => new Worker(new URL('./geometry.worker.ts', import.meta.url), { type: 'module' }),
  );
}
