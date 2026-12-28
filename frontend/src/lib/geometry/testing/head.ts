/** The surfaces of the demonstration head, for tests on real anatomy. */
import { readFileSync } from 'node:fs';
import type { MeshData } from '../mesh';

interface Block { at: number; count: number }
interface Head { low: number[]; high: number[]; steps: number; structures: { key: string; corners: Block; triangles: Block }[] }

export function demonstrationHead(): Map<string, MeshData> {
  const file = (name: string): Buffer<ArrayBuffer> => readFileSync(new URL(`../../../../public/demo/${name}`, import.meta.url));
  const { low, high, steps, structures } = JSON.parse(file('head.json').toString()) as Head;
  const { buffer, byteOffset } = file('head.bin');
  const read = ({ at, count }: Block): Uint16Array => new Uint16Array(buffer.slice(byteOffset + at, byteOffset + at + 6 * count));
  return new Map(structures.map(({ key, corners, triangles }) => [key, {
    positions: Float32Array.from(read(corners), (v, i) => low[i % 3] + (v / steps) * (high[i % 3] - low[i % 3])),
    indices: Uint32Array.from(read(triangles)),
  }]));
}
