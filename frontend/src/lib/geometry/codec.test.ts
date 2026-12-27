import { describe, expect, it } from 'vitest';
import { decodeMesh, encodeMesh } from './codec';
import { GeometryError } from './contract';
import { emptyMesh } from './mesh';
import { brainlike } from './testing/shapes';

/** Writes the format from its description, one byte at a time and with big integers */
function encodeByHand(positions: number[], indices: number[]): Uint8Array {
  const bytes: number[] = [...'NPMG'].map((c) => c.charCodeAt(0));
  const u32 = (value: number): void => void bytes.push(value & 255, (value >> 8) & 255, (value >> 16) & 255, (value >>> 24) & 255);
  u32(1);
  u32(positions.length / 3);
  u32(indices.length / 3);
  const wrap = (value: bigint): bigint => ((value % 2n ** 32n) + 2n ** 32n) % 2n ** 32n;
  const shuffle = (values: bigint[]): void => {
    for (let plane = 0n; plane < 4n; plane++) for (const v of values) bytes.push(Number((v >> (8n * plane)) & 255n));
  };
  const view = new DataView(new ArrayBuffer(4));
  for (let component = 0; component < 3; component++) {
    const bits = positions.filter((_, i) => i % 3 === component).map((x) => {
      view.setFloat32(0, x);
      return BigInt(view.getUint32(0));
    });
    shuffle(bits.map((b, i) => wrap(b - (i > 0 ? bits[i - 1] : 0n))));
  }
  shuffle(
    indices.map((index, i) => {
      let delta = wrap(BigInt(index) - BigInt(i > 0 ? indices[i - 1] : 0));
      if (delta >= 2n ** 31n) delta -= 2n ** 32n;
      return delta >= 0n ? 2n * delta : -2n * delta - 1n;
    }),
  );
  return Uint8Array.from(bytes);
}

const buffer = (bytes: Uint8Array): ArrayBuffer => bytes.slice().buffer as ArrayBuffer;

describe('NPMG codec', () => {
  const positions = [0, 1.5, -2.25, 100.125, -0.001, 3e7, -5, 1e-20, 0.1, 7, 8, 9];
  const indices = [0, 1, 2, 3, 2, 1, 0, 2, 3];

  it('writes exactly the documented bytes', () => {
    const encoded = encodeMesh({ positions: Float32Array.from(positions), indices: Uint32Array.from(indices) });
    expect([...encoded]).toEqual([...encodeByHand(positions, indices)]);
  });

  it('reads the documented bytes', () => {
    const mesh = decodeMesh(buffer(encodeByHand(positions, indices)));
    expect(mesh.positions).toEqual(Float32Array.from(positions));
    expect(mesh.indices).toEqual(Uint32Array.from(indices));
  });

  it('round-trips a real mesh and the empty mesh bit by bit', () => {
    for (const mesh of [brainlike(70, 30), emptyMesh()]) {
      const decoded = decodeMesh(buffer(encodeMesh(mesh)));
      expect(decoded.positions).toEqual(mesh.positions);
      expect(decoded.indices).toEqual(mesh.indices);
    }
  });

  it('keeps meshes whose arrays are views into a larger buffer', () => {
    const pool = new Float32Array(20).fill(NaN);
    pool.set(positions, 5);
    const mesh = { positions: pool.subarray(5, 17), indices: Uint32Array.from(indices) };
    expect(decodeMesh(buffer(encodeMesh(mesh))).positions).toEqual(Float32Array.from(positions));
  });

  it('rejects damaged data with a readable message', () => {
    const good = encodeByHand(positions, indices);
    const broken: [string, Uint8Array][] = [
      ['truncated', good.slice(0, -1)],
      ['too short', good.slice(0, 7)],
      ['magic', good.with(0, 0x47)],
      ['version', good.with(4, 2)],
      ['index out of range', encodeByHand(positions, [0, 1, 4])],
      ['not finite', encodeByHand([0, 0, 0, NaN, 0, 0, 0, 1, 0], [0, 1, 2])],
    ];
    for (const [name, bytes] of broken) {
      expect(() => decodeMesh(buffer(bytes)), name).toThrow(GeometryError);
      expect(() => decodeMesh(buffer(bytes)), name).toThrow(/could not be read/);
    }
  });
});
